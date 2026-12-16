//! Live check of whole-folder upload and download (T3): the app's own worker,
//! without a window, against the real DiscVault server and Discord.
//!
//! It makes a small series on disk (Book 1-2 / Session 1-2 / Act 1-2, plus a
//! 10 MB `Book 1/Trailer.bin` that takes two pieces), uploads it into a drive
//! with every folder kept, uploads it again (everything is skipped), downloads
//! it into a new folder, compares the SHA-256 of every file, then deletes the
//! files (their pieces leave Discord) and the folders again.
//!
//! Run it like the e2e driver, with its own sign-in and data folder:
//!
//! ```text
//! DISCVAULT_PROFILE=e2e DISCVAULT_DATA_DIR=<dir> DISCVAULT_BROWSER=<program>
//! e2e_folders <work folder> [--drive <server id>] [--keep-signed-in]
//! ```
//!
//! Without `--drive` it uses the first drive this account can upload into.
//! The tree is made in `<work folder>/up/`, the download lands in
//! `<work folder>/down-<stamp>/`. Prints one line per step, `STEP <name> ok
//! <detail>` or `STEP <name> FAIL <detail>`, and exits 1 at the first failure.

// `cargo test` builds it as a test (its own checks below), where `main` and
// what only it calls aren't used
#![cfg_attr(test, allow(unused))]

use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use discvault_engine::{
    model::{
        BatchState, BatchSummary, FileRow, FolderDownload, FolderEvent, FolderUpload, Gate, ServerTile, Step,
        TransferRow, TransferState,
    },
    platform, store,
    worker::{Cmd, Event, Worker},
};

struct Seen {
    gate: Option<Gate>,
    files: Vec<FileRow>,
    servers: Vec<ServerTile>,
    transfers: Vec<TransferRow>,
    summaries: HashMap<String, BatchSummary>,
    status: String,
}

struct Run {
    worker: Worker,
    seen: Seen,
    /// The last batch row printed, so progress shows every few seconds.
    printed: Instant,
}

impl Run {
    /// Applies events until `done` says so or `limit` passes.
    fn until<T>(&mut self, limit: Duration, mut done: impl FnMut(&Seen) -> Option<T>) -> Result<T, String> {
        let end = Instant::now() + limit;
        loop {
            if let Some(v) = done(&self.seen) {
                return Ok(v);
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!("timed out; last status: {}", self.seen.status));
            }
            match self.worker.events.recv_timeout(left.min(Duration::from_millis(500))) {
                Ok(e) => self.apply(e),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(e) => return Err(format!("worker stopped: {e}")),
            }
        }
    }

    fn apply(&mut self, e: Event) {
        let s = &mut self.seen;
        match e {
            Event::Gate(g) => {
                println!("  gate: {g:?}");
                s.gate = Some(g);
            }
            Event::Files(f) => s.files = f,
            Event::Servers(list) => s.servers = list,
            Event::Transfer(t) => match s.transfers.iter_mut().find(|x| x.id == t.id) {
                Some(x) => *x = t,
                None => s.transfers.push(t),
            },
            Event::TransferGone(id) => s.transfers.retain(|t| t.id != id),
            Event::Status(st) => {
                let text = format!("{st:?}");
                if text != s.status {
                    println!("  status: {text}");
                }
                s.status = text;
            }
            Event::Folder(FolderEvent::Batch(row)) => {
                let over = row.state.is_over();
                if over || self.printed.elapsed() >= Duration::from_secs(5) {
                    self.printed = Instant::now();
                    println!(
                        "  batch {}: {:?}, file {} of {}, {} of {} bytes, {} B/s, eta {:?} s",
                        row.label,
                        row.state,
                        (row.files_done + row.files_skipped + row.files_failed + 1).min(row.files_total),
                        row.files_total,
                        row.bytes_done,
                        row.bytes_total,
                        row.bytes_per_sec,
                        row.eta_secs
                    );
                }
            }
            Event::Folder(FolderEvent::Item(_)) => {}
            Event::Folder(FolderEvent::Summary(sum)) => {
                s.summaries.insert(sum.batch.clone(), sum);
            }
            _ => {}
        }
    }

    fn summary(&mut self, batch: &str, limit: Duration) -> Result<BatchSummary, String> {
        self.until(limit, |s| s.summaries.get(batch).cloned())
    }
}

fn step(name: &str, r: Result<String, String>) -> Result<(), ()> {
    match r {
        Ok(detail) => {
            println!("STEP {name} ok {detail}");
            Ok(())
        }
        Err(detail) => {
            println!("STEP {name} FAIL {detail}");
            Err(())
        }
    }
}

fn sha256_of(path: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut h = vault_core::hash::FileHasher::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finish_hex())
}

/// Bytes that don't compress, the same for the same seed.
fn noise(len: usize, seed: u64) -> Vec<u8> {
    let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 24) as u8
        })
        .collect()
}

/// The series on disk: (path from the top folder, size).
fn make_series(top: &Path) -> Result<Vec<(String, u64)>, String> {
    let mut made = Vec::new();
    let mut seed = 1;
    let mut put = |rel: String, len: usize| -> Result<(), String> {
        let path = top.join(&rel);
        std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        std::fs::write(&path, noise(len, seed)).map_err(|e| e.to_string())?;
        seed += 1;
        made.push((rel, len as u64));
        Ok(())
    };
    for book in 1..=2 {
        for session in 1..=2 {
            for act in 1..=2 {
                put(
                    format!("Book {book}/Session {session}/Act {act}.bin"),
                    64 * 1024 + book * 1000 + session * 100 + act,
                )?;
            }
        }
    }
    // over one 9 MiB piece
    put("Book 1/Trailer.bin".to_owned(), 10 * 1024 * 1024)?;
    Ok(made)
}

/// The batch ended with every file moved.
fn all_done(s: BatchSummary, files: usize) -> Result<BatchSummary, String> {
    if let Some(f) = s.failed.first() {
        return Err(format!("{}: {}", f.path, f.message));
    }
    if s.state == BatchState::Done && s.files_done as usize == files {
        Ok(s)
    } else {
        Err(format!("{s:?}"))
    }
}

fn trouble(t: &TransferRow) -> Option<String> {
    match &t.state {
        TransferState::Failed { message, .. } | TransferState::Stopped { message, .. } => Some(message.clone()),
        TransferState::RemoveFailed { left } => Some(format!("{left} pieces not removed")),
        _ => None,
    }
}

/// A setting that is there and not blank. A blank `DISCVAULT_DATA_DIR=` or
/// `DISCVAULT_PROFILE=` counts as unset by the app, which would then use the
/// real account's data: the driver refuses it.
fn given(value: Option<std::ffi::OsString>) -> bool {
    value.is_some_and(|v| !v.to_string_lossy().trim().is_empty())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 || !given(std::env::var_os("DISCVAULT_PROFILE")) || !given(std::env::var_os("DISCVAULT_DATA_DIR"))
    {
        eprintln!("usage: set DISCVAULT_PROFILE, DISCVAULT_DATA_DIR, DISCVAULT_BROWSER; e2e_folders <work folder> [--drive <id>] [--keep-signed-in]");
        return ExitCode::from(2);
    }
    let drive = args
        .iter()
        .position(|a| a == "--drive")
        .and_then(|i| args.get(i + 1).cloned());
    match run(
        PathBuf::from(&args[1]),
        drive,
        args.iter().any(|a| a == "--keep-signed-in"),
    ) {
        Ok(()) => {
            println!("ALL ok");
            ExitCode::SUCCESS
        }
        Err(()) => ExitCode::FAILURE,
    }
}

fn run(work: PathBuf, drive: Option<String>, keep_signed_in: bool) -> Result<(), ()> {
    let worker = Worker::start(Arc::new(|| {}), store::data_dir(), 2).map_err(|e| {
        println!("STEP start FAIL {e}");
    })?;
    worker.send(Cmd::Start);
    let mut run = Run {
        worker,
        seen: Seen {
            gate: None,
            files: Vec::new(),
            servers: Vec::new(),
            transfers: Vec::new(),
            summaries: HashMap::new(),
            status: String::new(),
        },
        printed: Instant::now(),
    };
    let mins = |n: u64| Duration::from_secs(n * 60);

    // ---- signed in, with a vault channel
    let first = run.until(mins(2), |s| s.gate.clone());
    step("open", first.clone().map(|g| format!("{g:?}")))?;
    if matches!(first, Ok(Gate::Welcome(_))) {
        run.worker.send(Cmd::SignIn);
        let signed = run.until(mins(7), |s| match &s.gate {
            Some(Gate::Ready) => Some(Ok("library".to_owned())),
            Some(Gate::ChooseChannel(Step::Idle)) => Some(Ok("choose channel".to_owned())),
            Some(Gate::Welcome(Step::Failed(m))) => Some(Err(m.clone())),
            _ => None,
        });
        step("sign-in", signed.and_then(|r| r))?;
    }
    if matches!(run.seen.gate, Some(Gate::ChooseChannel(_))) {
        run.worker.send(Cmd::PickChannel { from_settings: false });
        let picked = run.until(mins(7), |s| match &s.gate {
            Some(Gate::Ready) => Some(Ok("connected".to_owned())),
            Some(Gate::ChooseChannel(Step::Failed(m))) => Some(Err(m.clone())),
            _ => None,
        });
        step("pick channel", picked.and_then(|r| r))?;
    }
    // the refresh after sign-in reads the drives; let it land
    let _ = run.until(Duration::from_secs(60), |s| {
        (s.status == "Quiet" && !s.servers.is_empty()).then_some(())
    });
    let tile = run.seen.servers.iter().find(|t| match &drive {
        Some(id) => &t.id == id,
        None => t.can_upload && !t.implicit,
    });
    let tile = match tile {
        Some(t) if t.can_upload => t.clone(),
        Some(t) => return step("drive", Err(format!("{} has no vault channel of this account", t.name))),
        None => return step("drive", Err("no drive this account can upload into".to_owned())),
    };
    step("drive", Ok(format!("{} ({})", tile.name, tile.id)))?;

    // ---- the series on disk
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let root = format!("DV Folder Check {stamp}");
    let top = work.join("up").join(&root);
    let made = make_series(&top).map_err(|e| {
        println!("STEP make tree FAIL {e}");
    })?;
    let total: u64 = made.iter().map(|m| m.1).sum();
    step(
        "make tree",
        Ok(format!("{} files, {total} bytes in {}", made.len(), top.display())),
    )?;
    let folders = run.worker.folders();

    // ---- upload, every folder kept
    let started = Instant::now();
    let id = folders.upload(FolderUpload {
        paths: vec![top.clone()],
        drive: tile.id.clone(),
        parent_id: None,
        folder: String::new(),
        skip_existing: true,
        files_at_once: None,
    });
    let up = run.summary(&id, mins(20)).and_then(|s| all_done(s, made.len()));
    let up = match up {
        Ok(s) => s,
        Err(e) => return step("upload folder", Err(e)),
    };
    step(
        "upload folder",
        Ok(format!(
            "{} files, {} bytes in {:.0} s",
            up.files_done,
            up.bytes_done,
            started.elapsed().as_secs_f64()
        )),
    )?;

    // ---- the same upload again: everything is there already
    let id = folders.upload(FolderUpload {
        paths: vec![top.clone()],
        drive: tile.id.clone(),
        parent_id: None,
        folder: String::new(),
        skip_existing: true,
        files_at_once: None,
    });
    let again = run.summary(&id, mins(5)).and_then(|s| {
        if s.files_done == 0 && s.files_skipped as usize == made.len() {
            Ok(format!("{} skipped, none sent", s.files_skipped))
        } else {
            Err(format!("{s:?}"))
        }
    });
    step("upload again skips", again)?;

    // ---- download into a new folder
    let down_dir = work.join(format!("down-{stamp}"));
    let started = Instant::now();
    let id = folders.download(FolderDownload {
        drive: tile.id.clone(),
        folder_id: None,
        folder: root.clone(),
        dest: down_dir.clone(),
        files_at_once: None,
    });
    let down = run.summary(&id, mins(20)).and_then(|s| all_done(s, made.len()));
    let down = match down {
        Ok(s) => s,
        Err(e) => return step("download folder", Err(e)),
    };
    let local_root = PathBuf::from(down.local_root.clone().unwrap_or_default());
    step(
        "download folder",
        Ok(format!(
            "{} files in {:.0} s to {}",
            down.files_done,
            started.elapsed().as_secs_f64(),
            local_root.display()
        )),
    )?;

    // ---- the same bytes, file by file
    let mut same = Ok(());
    for (rel, _) in &made {
        match (sha256_of(&top.join(rel)), sha256_of(&local_root.join(rel))) {
            (Ok(a), Ok(b)) if a == b => println!("  same {rel} {a}"),
            (Ok(a), Ok(b)) => {
                same = Err(format!("{rel}: {a} vs {b}"));
                break;
            }
            (Err(e), _) | (_, Err(e)) => {
                same = Err(e);
                break;
            }
        }
    }
    step(
        "same sha256",
        same.map(|()| format!("{} of {} files", made.len(), made.len())),
    )?;

    // ---- delete the files (their pieces leave Discord), then the folders
    let under = |f: &FileRow| f.server == tile.id && (f.folder == root || f.folder.starts_with(&format!("{root}/")));
    let ours = run.until(mins(2), |s| {
        let ours: Vec<String> = s.files.iter().filter(|f| under(f)).map(|f| f.id.clone()).collect();
        (ours.len() == made.len()).then_some(ours)
    });
    let ours = match ours {
        Ok(ids) => ids,
        Err(e) => return step("library", Err(format!("the uploaded files never showed: {e}"))),
    };
    step("library", Ok(format!("{} files in {root}", ours.len())))?;
    run.seen.status.clear();
    for id in &ours {
        run.worker.send(Cmd::Delete(id.clone()));
    }
    let deleted = run.until(mins(15), |s| {
        if s.status.starts_with("Problem") {
            return Some(Err(s.status.clone()));
        }
        if let Some(m) = s
            .transfers
            .iter()
            .filter(|t| t.id.starts_with("del:"))
            .find_map(trouble)
        {
            return Some(Err(m));
        }
        let left = s.files.iter().any(|f| ours.contains(&f.id));
        let removing = s
            .transfers
            .iter()
            .any(|t| t.id.starts_with("del:") && ours.iter().any(|id| t.id.ends_with(id.as_str())));
        (!left && !removing).then_some(Ok(()))
    });
    step(
        "delete files",
        deleted
            .and_then(|r| r)
            .map(|()| format!("{} files and their pieces", ours.len())),
    )?;
    let removed = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())
        .and_then(|rt| rt.block_on(folders.remove_empty_folder(&tile.id, &root)));
    step("delete folders", removed.map(|n| format!("{n} folders")))?;
    let _ = std::fs::remove_dir_all(&top);
    let _ = std::fs::remove_dir_all(&down_dir);

    // ---- sign out
    if !keep_signed_in {
        run.worker.send(Cmd::SignOut);
        let out = run.until(mins(2), |s| {
            matches!(s.gate, Some(Gate::Welcome(Step::Idle))).then_some(())
        });
        step("sign out", out.map(|()| "welcome screen".to_owned()))?;
        step(
            "sign-in removed",
            match platform::read_session() {
                None => Ok("Credential Manager has no session".to_owned()),
                Some(_) => Err("session still saved".to_owned()),
            },
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::given;

    #[test]
    fn a_blank_setting_counts_as_not_given() {
        assert!(!given(None));
        assert!(!given(Some("".into())));
        assert!(!given(Some("  ".into())));
        assert!(given(Some("e2e".into())));
    }
}
