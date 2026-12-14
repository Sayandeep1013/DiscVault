//! Downloads a file piece by piece (plan C6).
//!
//! - A fresh link is fetched right before each piece (links expire).
//! - Every piece is checked against its hash; a bad piece is fetched again.
//! - Pieces download several at once but are written in order, so `name.part`
//!   always holds whole, checked pieces: resuming keeps them and carries on.
//! - The whole-file hash is checked when the manifest has one (website uploads
//!   don't), then `name.part` becomes `name`.

use std::{
    collections::BTreeMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use tokio::{
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::{OwnedSemaphorePermit, Semaphore},
    task::JoinSet,
};

use crate::{
    hash::{sha256_hex, FileHasher},
    manifest::Manifest,
    redact::redact,
    webhook::{WebhookClient, WebhookError, WebhookUrl},
};

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum DownloadError {
    #[error("{0}")]
    Webhook(#[from] WebhookError),
    #[error("couldn't get a link for piece {index}: {reason}")]
    NoLink { index: u32, reason: String },
    #[error("piece {0} kept arriving damaged")]
    CorruptPiece(u32),
    #[error("the finished file doesn't match its fingerprint")]
    FileHashMismatch,
    #[error("download problem: {0}")]
    Http(String),
    #[error("not enough disk space")]
    DiskFull,
    #[error("couldn't write the file: {0}")]
    Io(String),
    #[error("paused")]
    Paused,
}

pub type LinkFuture<'a> = Pin<Box<dyn Future<Output = Result<String, DownloadError>> + Send + 'a>>;

/// Where fresh links come from: this vault's webhook, or the server for files
/// posted by a bot or an older vault.
pub trait Links: Send + Sync {
    fn link(&self, file_id: String, index: u32, message_id: String) -> LinkFuture<'_>;
}

/// Links for pieces this vault's webhook posted.
pub struct WebhookLinks {
    pub client: Arc<WebhookClient>,
    pub hook: WebhookUrl,
}

impl Links for WebhookLinks {
    fn link(&self, _file_id: String, index: u32, message_id: String) -> LinkFuture<'_> {
        Box::pin(async move {
            match self.client.fresh_link(&self.hook, &message_id).await {
                Ok(p) => Ok(p.url),
                Err(WebhookError::Gone) => Err(WebhookError::Gone.into()),
                Err(e) => Err(DownloadError::NoLink {
                    index,
                    reason: e.to_string(),
                }),
            }
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub pieces_done: u32,
    pub total: u32,
    pub bytes_done: u64,
    pub size: u64,
}

/// A piece's index, its bytes (or why not) and the slot it holds.
type Fetched = (u32, Result<Vec<u8>, DownloadError>, OwnedSemaphorePermit);

pub struct DownloadEngine {
    http: reqwest::Client,
    pieces_at_once: usize,
}

impl DownloadEngine {
    pub fn new(pieces_at_once: usize) -> Self {
        let http = reqwest::Client::builder()
            .user_agent(concat!("DiscVault-desktop/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(300))
            .build()
            .expect("HTTP client builds");
        Self {
            http,
            pieces_at_once: pieces_at_once.clamp(1, 3),
        }
    }

    /// The partly downloaded file for `dest`.
    pub fn part_path(dest: &Path) -> PathBuf {
        let mut name = dest.file_name().map(|n| n.to_os_string()).unwrap_or_default();
        name.push(".part");
        dest.with_file_name(name)
    }

    pub async fn run(
        &self,
        m: &Manifest,
        links: Arc<dyn Links>,
        dest: &Path,
        pause: &AtomicBool,
        progress: &(dyn Fn(Progress) + Sync),
    ) -> Result<PathBuf, DownloadError> {
        let part = Self::part_path(dest);
        let mut file = tokio::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&part)
            .await
            .map_err(write_err)?;

        // keep whole pieces already written; re-hash them for the file check
        let have = file.metadata().await.map_err(write_err)?.len();
        let mut start = if m.chunk_size == 0 {
            0
        } else {
            (have / m.chunk_size) as u32
        };
        start = start.min(m.total_chunks);
        let kept = (u64::from(start) * m.chunk_size).min(m.size);
        file.set_len(kept).await.map_err(write_err)?;
        let mut whole = FileHasher::new();
        file.seek(std::io::SeekFrom::Start(0)).await.map_err(write_err)?;
        let mut left = kept;
        let mut buf = vec![0u8; 1 << 20];
        while left > 0 {
            let n = left.min(buf.len() as u64) as usize;
            file.read_exact(&mut buf[..n]).await.map_err(write_err)?;
            whole.update(&buf[..n]);
            left -= n as u64;
        }
        drop(buf);
        file.seek(std::io::SeekFrom::Start(kept)).await.map_err(write_err)?;

        let mut bytes_done = kept;
        let report = |done: u32, bytes: u64| {
            progress(Progress {
                pieces_done: done,
                total: m.total_chunks,
                bytes_done: bytes,
                size: m.size,
            })
        };
        report(start, bytes_done);

        let slots = Arc::new(Semaphore::new(self.pieces_at_once));
        let mut fetching: JoinSet<Fetched> = JoinSet::new();
        let mut ready: BTreeMap<u32, (Vec<u8>, OwnedSemaphorePermit)> = BTreeMap::new();
        let mut next_to_start = start;
        let mut next_to_write = start;

        while next_to_write < m.total_chunks {
            // start more fetches while there are free slots (never past a pause)
            while next_to_start < m.total_chunks && !pause.load(Ordering::SeqCst) {
                let Ok(permit) = slots.clone().try_acquire_owned() else {
                    break;
                };
                let index = next_to_start;
                next_to_start += 1;
                let chunk = &m.chunks[index as usize];
                let (file_id, message_id, sha) = (
                    m.file_id.clone(),
                    chunk.discord_message_id.clone(),
                    chunk.chunk_sha256.clone(),
                );
                let expected_len = piece_len(m, index);
                let http = self.http.clone();
                let links = links.clone();
                fetching.spawn(async move {
                    let r = fetch_piece(&http, links.as_ref(), file_id, index, message_id, &sha, expected_len).await;
                    (index, r, permit)
                });
            }
            if fetching.is_empty() && !ready.contains_key(&next_to_write) {
                // nothing running and nothing to write: paused
                break;
            }
            if let Some((bytes, _permit)) = ready.remove(&next_to_write) {
                file.write_all(&bytes).await.map_err(write_err)?;
                whole.update(&bytes);
                bytes_done += bytes.len() as u64;
                next_to_write += 1;
                report(next_to_write, bytes_done);
                continue;
            }
            match fetching.join_next().await {
                Some(Ok((index, Ok(bytes), permit))) => {
                    ready.insert(index, (bytes, permit));
                }
                Some(Ok((_, Err(e), _))) => {
                    file.flush().await.map_err(write_err)?;
                    return Err(e);
                }
                Some(Err(e)) => return Err(DownloadError::Io(e.to_string())),
                None => {}
            }
        }
        file.flush().await.map_err(write_err)?;
        file.sync_all().await.map_err(write_err)?;
        if next_to_write < m.total_chunks {
            return Err(DownloadError::Paused);
        }
        drop(file);

        if m.has_file_hash() && whole.finish_hex() != m.file_sha256 {
            return Err(DownloadError::FileHashMismatch);
        }
        if tokio::fs::try_exists(dest).await.unwrap_or(false) {
            tokio::fs::remove_file(dest).await.map_err(write_err)?;
        }
        tokio::fs::rename(&part, dest).await.map_err(write_err)?;
        Ok(dest.to_owned())
    }
}

/// One piece: fresh link, fetch, check; a damaged piece is fetched again.
async fn fetch_piece(
    http: &reqwest::Client,
    links: &dyn Links,
    file_id: String,
    index: u32,
    message_id: String,
    sha: &str,
    expected_len: u64,
) -> Result<Vec<u8>, DownloadError> {
    let mut last = DownloadError::CorruptPiece(index);
    for attempt in 0..3u32 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(500 * u64::from(attempt))).await;
        }
        let url = links.link(file_id.clone(), index, message_id.clone()).await?;
        let res = match http.get(&url).send().await {
            Ok(r) => r,
            Err(e) => {
                last = DownloadError::Http(redact(&e.without_url().to_string(), &[]));
                continue;
            }
        };
        if !res.status().is_success() {
            last = DownloadError::Http(format!("piece {index}: HTTP {}", res.status()));
            continue;
        }
        let bytes = match res.bytes().await {
            Ok(b) => b,
            Err(e) => {
                last = DownloadError::Http(redact(&e.without_url().to_string(), &[]));
                continue;
            }
        };
        if bytes.len() as u64 == expected_len && sha256_hex(&bytes) == sha {
            return Ok(bytes.to_vec());
        }
        tracing::warn!("piece {index} arrived damaged (attempt {})", attempt + 1);
        last = DownloadError::CorruptPiece(index);
    }
    Err(last)
}

fn piece_len(m: &Manifest, index: u32) -> u64 {
    let start = u64::from(index) * m.chunk_size;
    m.chunk_size.min(m.size.saturating_sub(start))
}

fn write_err(e: std::io::Error) -> DownloadError {
    if e.kind() == std::io::ErrorKind::StorageFull {
        DownloadError::DiskFull
    } else {
        DownloadError::Io(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn part_names() {
        assert_eq!(
            DownloadEngine::part_path(Path::new("C:/Downloads/Holiday.mp4")),
            Path::new("C:/Downloads/Holiday.mp4.part")
        );
    }
}
