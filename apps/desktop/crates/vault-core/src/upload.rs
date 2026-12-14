//! Uploads a file as pieces through the vault's webhook (plan C5).
//!
//! - Pieces stream from disk; at most "Pieces at once" are held in memory.
//! - Progress is saved after every piece, so a closed app or a crash resumes.
//! - Resume checks the file is unchanged: size, modified time and the hash of
//!   every piece already sent (earlier pieces are re-read, which also rebuilds
//!   the whole-file hash).
//! - When all pieces are up, the manifest is posted to the channel too.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::UNIX_EPOCH,
};

use serde::{Deserialize, Serialize};
use tokio::{io::AsyncReadExt, sync::Semaphore, task::JoinSet};

use crate::{
    hash::{sha256_hex, FileHasher},
    manifest::{chunk_attachment_name, manifest_filename, new_file_id, piece_count, ChunkMeta, Manifest, PIECE_SIZE},
    time::now_rfc3339,
    webhook::{PostedPiece, WebhookClient, WebhookError, WebhookUrl},
};

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum UploadError {
    #[error("{0}")]
    Webhook(#[from] WebhookError),
    #[error("couldn't read the file: {0}")]
    Io(String),
    #[error("the file changed since the upload started")]
    FileChanged,
    #[error("the vault channel changed since the upload started")]
    VaultChanged,
    #[error("paused")]
    Paused,
}

/// What a resumable upload remembers. Saved as `transfers/<fileId>.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadJob {
    pub file_id: String,
    pub path: PathBuf,
    pub title: String,
    pub size: u64,
    pub modified_secs: u64,
    pub mime_type: String,
    pub piece_size: u64,
    pub total: u32,
    pub webhook_id: String,
    pub guild_id: String,
    pub channel_id: String,
    pub created_at: String,
    /// Pieces already in Discord, by index.
    pub done: BTreeMap<u32, DonePiece>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DonePiece {
    pub message_id: String,
    pub attachment_id: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub pieces_done: u32,
    pub total: u32,
    pub bytes_done: u64,
    pub size: u64,
}

/// A finished upload, ready to be saved to the library.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Uploaded {
    pub manifest: Manifest,
    pub manifest_message_id: String,
}

/// Counts piece buffers alive at once (for the memory budget and its test).
#[derive(Debug, Default)]
pub struct BufferStats {
    live: AtomicUsize,
    peak: AtomicUsize,
}

impl BufferStats {
    pub fn peak(&self) -> usize {
        self.peak.load(Ordering::SeqCst)
    }
    fn track(self: &Arc<Self>) -> BufferGuard {
        let now = self.live.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak.fetch_max(now, Ordering::SeqCst);
        BufferGuard(self.clone())
    }
}

struct BufferGuard(Arc<BufferStats>);
impl Drop for BufferGuard {
    fn drop(&mut self) {
        self.0.live.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A piece's index and what Discord kept of it (with the piece's hash).
type Sent = (u32, Result<(PostedPiece, String), WebhookError>);

pub struct UploadEngine {
    client: Arc<WebhookClient>,
    hook: WebhookUrl,
    guild_id: String,
    channel_id: String,
    state_dir: PathBuf,
    pieces_at_once: usize,
    piece_size: u64,
    pub buffers: Arc<BufferStats>,
}

impl UploadEngine {
    pub fn new(
        client: Arc<WebhookClient>,
        hook: WebhookUrl,
        guild_id: &str,
        channel_id: &str,
        state_dir: &Path,
        pieces_at_once: usize,
    ) -> Self {
        Self {
            client,
            hook,
            guild_id: guild_id.to_owned(),
            channel_id: channel_id.to_owned(),
            state_dir: state_dir.to_owned(),
            pieces_at_once: pieces_at_once.clamp(1, 3),
            piece_size: PIECE_SIZE,
            buffers: Default::default(),
        }
    }

    /// For tests: small pieces.
    pub fn with_piece_size(mut self, bytes: u64) -> Self {
        self.piece_size = bytes;
        self
    }

    /// Starts a new upload: picks a file id and saves the job.
    pub async fn prepare(&self, path: &Path) -> Result<UploadJob, UploadError> {
        let (size, modified_secs) = file_facts(path).await?;
        let title = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "file".into());
        let job = UploadJob {
            file_id: new_file_id(),
            path: path.to_owned(),
            mime_type: mime_for(&title).to_owned(),
            title,
            size,
            modified_secs,
            piece_size: self.piece_size,
            total: piece_count(size, self.piece_size),
            webhook_id: self.hook.id().to_owned(),
            guild_id: self.guild_id.clone(),
            channel_id: self.channel_id.clone(),
            created_at: now_rfc3339(),
            done: BTreeMap::new(),
        };
        save_job(&self.state_dir, &job).await?;
        Ok(job)
    }

    /// Sends every piece not yet in Discord, then the manifest. Stops between
    /// pieces when `pause` is set (pieces already sending finish first).
    pub async fn run(
        &self,
        job: &mut UploadJob,
        pause: &AtomicBool,
        progress: &(dyn Fn(Progress) + Sync),
    ) -> Result<Uploaded, UploadError> {
        if job.webhook_id != self.hook.id() {
            return Err(UploadError::VaultChanged);
        }
        let (size, modified) = file_facts(&job.path).await?;
        if size != job.size || modified != job.modified_secs {
            return Err(UploadError::FileChanged);
        }

        let mut file = tokio::fs::File::open(&job.path).await.map_err(io)?;
        let mut whole = FileHasher::new();
        let slots = Arc::new(Semaphore::new(self.pieces_at_once));
        let mut sending: JoinSet<Sent> = JoinSet::new();
        let mut first_error: Option<UploadError> = None;
        let report = |job: &UploadJob| {
            let bytes_done = job.done.keys().map(|&i| piece_len(job, i)).sum();
            progress(Progress {
                pieces_done: job.done.len() as u32,
                total: job.total,
                bytes_done,
                size: job.size,
            });
        };
        report(job);

        for index in 0..job.total {
            // wait for a free slot before reading, so at most N pieces are in memory
            let permit = loop {
                tokio::select! {
                    p = slots.clone().acquire_owned() => break p.expect("semaphore is never closed"),
                    Some(done) = sending.join_next() => {
                        self.record(job, done, &mut first_error).await;
                        report(job);
                    }
                }
            };
            if first_error.is_some() || pause.load(Ordering::SeqCst) {
                break;
            }
            let len = piece_len(job, index) as usize;
            let guard = self.buffers.track();
            let mut buf = vec![0u8; len];
            file.read_exact(&mut buf).await.map_err(io)?;
            whole.update(&buf);
            let sha = sha256_hex(&buf);

            if let Some(done) = job.done.get(&index) {
                drop(permit);
                if done.sha256 != sha {
                    return Err(UploadError::FileChanged);
                }
                continue;
            }
            let client = self.client.clone();
            let hook = self.hook.clone();
            let name = chunk_attachment_name(&job.file_id, index);
            sending.spawn(async move {
                let _guard = guard;
                let _permit = permit;
                let r = client.post_file(&hook, &name, buf, "application/octet-stream").await;
                (index, r.map(|p| (p, sha)))
            });
        }
        while let Some(done) = sending.join_next().await {
            self.record(job, done, &mut first_error).await;
            report(job);
        }
        if let Some(e) = first_error {
            return Err(e);
        }
        if job.done.len() as u32 != job.total {
            return Err(UploadError::Paused);
        }

        let manifest = build_manifest(job, whole.finish_hex());
        let posted = self
            .client
            .post_file(
                &self.hook,
                &manifest_filename(&job.file_id),
                manifest.to_json().into_bytes(),
                "application/json",
            )
            .await?;
        Ok(Uploaded {
            manifest,
            manifest_message_id: posted.message_id,
        })
    }

    async fn record(
        &self,
        job: &mut UploadJob,
        joined: Result<Sent, tokio::task::JoinError>,
        first_error: &mut Option<UploadError>,
    ) {
        match joined {
            Ok((index, Ok((posted, sha)))) => {
                job.done.insert(
                    index,
                    DonePiece {
                        message_id: posted.message_id,
                        attachment_id: posted.attachment_id,
                        sha256: sha,
                    },
                );
                if let Err(e) = save_job(&self.state_dir, job).await {
                    first_error.get_or_insert(e);
                }
            }
            Ok((_, Err(e))) => {
                first_error.get_or_insert(e.into());
            }
            Err(e) => {
                first_error.get_or_insert(UploadError::Io(e.to_string()));
            }
        }
    }
}

/// Every unfinished upload saved in `state_dir`.
pub async fn saved_jobs(state_dir: &Path) -> Vec<UploadJob> {
    let mut jobs = Vec::new();
    let Ok(mut dir) = tokio::fs::read_dir(state_dir).await else {
        return jobs;
    };
    while let Ok(Some(entry)) = dir.next_entry().await {
        let path = entry.path();
        if path.extension().is_some_and(|e| e == "json") {
            if let Ok(text) = tokio::fs::read_to_string(&path).await {
                if let Ok(job) = serde_json::from_str::<UploadJob>(&text) {
                    jobs.push(job);
                }
            }
        }
    }
    jobs.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    jobs
}

/// Forget an upload (finished, or the user chose Start over).
pub async fn forget_job(state_dir: &Path, file_id: &str) {
    let _ = tokio::fs::remove_file(state_dir.join(format!("{file_id}.json"))).await;
}

async fn save_job(state_dir: &Path, job: &UploadJob) -> Result<(), UploadError> {
    tokio::fs::create_dir_all(state_dir).await.map_err(io)?;
    let path = state_dir.join(format!("{}.json", job.file_id));
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_vec_pretty(job).map_err(|e| UploadError::Io(e.to_string()))?;
    tokio::fs::write(&tmp, text).await.map_err(io)?;
    tokio::fs::rename(&tmp, &path).await.map_err(io)
}

fn build_manifest(job: &UploadJob, file_sha256: String) -> Manifest {
    let chunks = job
        .done
        .iter()
        .map(|(&index, p)| ChunkMeta {
            index,
            discord_guild_id: job.guild_id.clone(),
            discord_channel_id: job.channel_id.clone(),
            discord_message_id: p.message_id.clone(),
            attachment_name: chunk_attachment_name(&job.file_id, index),
            chunk_sha256: p.sha256.clone(),
            attachment_id: Some(p.attachment_id.clone()),
        })
        .collect();
    Manifest {
        version: 1,
        file_id: job.file_id.clone(),
        title: job.title.clone(),
        original_filename: job.title.clone(),
        size: job.size,
        mime_type: job.mime_type.clone(),
        chunk_size: job.piece_size,
        total_chunks: job.total,
        file_sha256,
        created_at: job.created_at.clone(),
        chunks,
    }
}

fn piece_len(job: &UploadJob, index: u32) -> u64 {
    let start = u64::from(index) * job.piece_size;
    job.piece_size.min(job.size.saturating_sub(start))
}

async fn file_facts(path: &Path) -> Result<(u64, u64), UploadError> {
    let meta = tokio::fs::metadata(path).await.map_err(io)?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Ok((meta.len(), modified))
}

fn io(e: std::io::Error) -> UploadError {
    UploadError::Io(e.to_string())
}

/// A content type from the file name, for the website's previews.
pub fn mime_for(name: &str) -> &'static str {
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mp4" => "video/mp4",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "7z" => "application/x-7z-compressed",
        "rar" => "application/vnd.rar",
        "txt" => "text/plain",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn piece_lengths() {
        let job = UploadJob {
            file_id: "vv_x".into(),
            path: "x".into(),
            title: "x".into(),
            size: 25,
            modified_secs: 0,
            mime_type: "x".into(),
            piece_size: 10,
            total: 3,
            webhook_id: "1".into(),
            guild_id: "2".into(),
            channel_id: "3".into(),
            created_at: "t".into(),
            done: BTreeMap::new(),
        };
        assert_eq!(
            [piece_len(&job, 0), piece_len(&job, 1), piece_len(&job, 2)],
            [10, 10, 5]
        );
    }

    #[test]
    fn mime_types() {
        assert_eq!(mime_for("Holiday.MP4"), "video/mp4");
        assert_eq!(mime_for("noext"), "application/octet-stream");
    }
}
