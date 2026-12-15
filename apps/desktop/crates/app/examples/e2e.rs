//! Live end-to-end check (plan E1): the app's own worker, without a window,
//! against the real DiscVault server and Discord. Every step is the code a
//! button runs; only the drawing is left out (the screen tests cover that).
//!
//! Run it with its own sign-in and data folder, so it never touches the real
//! ones, and a browser program that receives the sign-in and channel links:
//!
//! ```text
//! DISCVAULT_PROFILE=e2e DISCVAULT_DATA_DIR=<dir> DISCVAULT_BROWSER=<program>
//! e2e <file to upload> <download folder> [--keep-signed-in]
//! ```
//!
//! Prints one line per step, `STEP <name> ok <detail>` or `STEP <name> FAIL
//! <detail>`, and exits 1 at the first failure.

use std::{
    io::Read,
    path::{Path, PathBuf},
    process::ExitCode,
    time::{Duration, Instant},
};

use discvault::{
    model::{FileRow, Gate, Step, TransferRow, TransferState},
    platform, store,
    worker::{Cmd, Event, Worker},
};
use eframe::egui;

struct Seen {
    gate: Option<Gate>,
    files: Vec<FileRow>,
    transfers: Vec<TransferRow>,
    status: String,
}

struct Run {
    worker: Worker,
    seen: Seen,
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
            Event::Account(a) => println!("  account: {:?}", a.map(|a| a.vault)),
            Event::Files(f) => s.files = f,
            Event::Transfer(t) => match s.transfers.iter_mut().find(|x| x.id == t.id) {
                Some(x) => *x = t,
                None => {
                    println!("  transfer: {} {}", t.id, t.name);
                    s.transfers.push(t);
                }
            },
            Event::TransferGone(id) => s.transfers.retain(|t| t.id != id),
            Event::Update(_) => {}
            Event::Status(st) => {
                let text = format!("{st:?}");
                if text != s.status {
                    println!("  status: {text}");
                }
                s.status = text;
            }
            // servers, members, invites: not part of this run
            _ => {}
        }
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
    let mut f = std::fs::File::open(path).map_err(|e| e.to_string())?;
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

/// A transfer row that ended in trouble.
fn trouble(t: &TransferRow) -> Option<String> {
    match &t.state {
        TransferState::Failed { message, .. } | TransferState::Stopped { message, .. } => Some(message.clone()),
        TransferState::RemoveFailed { left } => Some(format!("{left} pieces not removed")),
        _ => None,
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 || std::env::var("DISCVAULT_PROFILE").is_err() || std::env::var("DISCVAULT_DATA_DIR").is_err() {
        eprintln!("usage: set DISCVAULT_PROFILE, DISCVAULT_DATA_DIR, DISCVAULT_BROWSER; e2e <file> <download folder>");
        return ExitCode::from(2);
    }
    match run(
        PathBuf::from(&args[1]),
        PathBuf::from(&args[2]),
        args.iter().any(|a| a == "--keep-signed-in"),
    ) {
        Ok(()) => {
            println!("ALL ok");
            ExitCode::SUCCESS
        }
        Err(()) => ExitCode::FAILURE,
    }
}

fn run(source: PathBuf, downloads: PathBuf, keep_signed_in: bool) -> Result<(), ()> {
    let name = source
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let worker = Worker::start(egui::Context::default(), store::data_dir(), 2).map_err(|e| {
        println!("STEP start FAIL {e}");
    })?;
    worker.send(Cmd::Start);
    let mut run = Run {
        worker,
        seen: Seen {
            gate: None,
            files: Vec::new(),
            transfers: Vec::new(),
            status: String::new(),
        },
    };
    let mins = |n: u64| Duration::from_secs(n * 60);

    // ---- sign in and choose the channel (plan 4.1)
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
        step(
            "session saved",
            platform::read_session()
                .map(|_| "in Credential Manager".to_owned())
                .ok_or_else(|| "no saved session".to_owned()),
        )?;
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
    // the refresh after sign-in fills the library; let it land
    let _ = run.until(Duration::from_secs(60), |s| (s.status == "Quiet").then_some(()));

    // ---- upload (plan 4.4)
    let before: Vec<String> = run.seen.files.iter().map(|f| f.id.clone()).collect();
    let started = Instant::now();
    run.seen.status.clear();
    run.worker.send(Cmd::Upload(vec![source.clone()]));
    let uploaded = run.until(mins(15), |s| {
        if s.status.starts_with("Problem") {
            return Some(Err(s.status.clone()));
        }
        if let Some(t) = s.transfers.iter().find(|t| t.id.starts_with("up:")) {
            if let Some(m) = trouble(t) {
                return Some(Err(m));
            }
        }
        let new = s.files.iter().find(|f| f.name == name && !before.contains(&f.id))?;
        s.transfers
            .iter()
            .all(|t| !t.id.starts_with("up:"))
            .then(|| Ok(new.clone()))
    });
    let file = match uploaded.and_then(|r| r) {
        Ok(f) => f,
        Err(e) => return step("upload", Err(e)),
    };
    step(
        "upload",
        Ok(format!(
            "{} ({} pieces) in {:.0} s",
            file.id,
            file.pieces,
            started.elapsed().as_secs_f64()
        )),
    )?;

    // ---- download (plan 4.5)
    let dest = downloads.join(&name);
    let _ = std::fs::remove_file(&dest);
    let started = Instant::now();
    run.seen.status.clear();
    run.worker.send(Cmd::Download {
        id: file.id.clone(),
        dest: dest.clone(),
    });
    let row = format!("down:{}", file.id);
    let mut seen_row = false;
    let downloaded = run.until(mins(15), |s| match s.transfers.iter().find(|t| t.id == row) {
        _ if s.status.starts_with("Problem") => Some(Err(s.status.clone())),
        Some(t) => {
            seen_row = true;
            trouble(t).map(Err)
        }
        None if seen_row && dest.exists() => Some(Ok(())),
        None => None,
    });
    step(
        "download",
        downloaded
            .and_then(|r| r)
            .map(|()| format!("in {:.0} s", started.elapsed().as_secs_f64())),
    )?;
    let same = match (sha256_of(&source), sha256_of(&dest)) {
        (Ok(a), Ok(b)) if a == b => Ok(format!("sha256 {a}")),
        (Ok(a), Ok(b)) => Err(format!("{a} vs {b}")),
        (Err(e), _) | (_, Err(e)) => Err(e),
    };
    step("same bytes", same)?;

    // ---- delete (plan 4.6)
    run.seen.status.clear();
    run.worker.send(Cmd::Delete(file.id.clone()));
    let row = format!("del:{}", file.id);
    let mut seen_row = false;
    let deleted = run.until(mins(10), |s| {
        if s.status.starts_with("Problem") {
            return Some(Err(s.status.clone()));
        }
        if let Some(t) = s.transfers.iter().find(|t| t.id == row) {
            seen_row = true;
            return trouble(t).map(Err);
        }
        let gone = !s.files.iter().any(|f| f.id == file.id);
        if gone && s.status.contains("Deleted") {
            Some(Ok("the server removes the pieces".to_owned()))
        } else if gone && seen_row {
            Some(Ok("the app removed every piece from Discord".to_owned()))
        } else {
            None
        }
    });
    step("delete", deleted.and_then(|r| r))?;
    let left = std::fs::read_to_string(store::deletes_file(&store::data_dir())).unwrap_or_default();
    step(
        "queue file",
        if left.contains(&file.id) {
            Err("deletes.json still lists the file".to_owned())
        } else {
            Ok("clear".to_owned())
        },
    )?;

    // ---- cancel part way (plan 4.4): the row goes, nothing lands in the
    // library, and the pieces already sent are removed from Discord
    let before: Vec<String> = run.seen.files.iter().map(|f| f.id.clone()).collect();
    run.seen.status.clear();
    run.worker.send(Cmd::Upload(vec![source.clone()]));
    let running = run.until(mins(5), |s| {
        s.transfers.iter().find_map(|t| match t.state {
            TransferState::Running { done, .. } if t.id.starts_with("up:") && done > 0 => Some(t.id.clone()),
            _ => None,
        })
    });
    let row = match running {
        Ok(r) => r,
        Err(e) => return step("cancel", Err(e)),
    };
    run.worker.send(Cmd::Cancel(row.clone()));
    let del_row = row.replacen("up:", "del:", 1);
    let mut cleaning = false;
    let cancelled = run.until(mins(10), |s| {
        if let Some(t) = s.transfers.iter().find(|t| t.id == del_row) {
            cleaning = true;
            return trouble(t).map(Err);
        }
        let up_gone = s.transfers.iter().all(|t| t.id != row);
        let added = s.files.iter().any(|f| f.name == name && !before.contains(&f.id));
        if added {
            return Some(Err("the cancelled file is in the library".to_owned()));
        }
        (up_gone && (cleaning || s.status == "Quiet")).then_some(Ok(()))
    });
    step(
        "cancel",
        cancelled
            .and_then(|r| r)
            .map(|()| "row gone, not in the library".to_owned()),
    )?;
    let cleaned = run.until(mins(10), |s| {
        if let Some(t) = s.transfers.iter().find(|t| t.id == del_row) {
            return trouble(t).map(Err);
        }
        s.transfers.iter().all(|t| t.id != del_row).then_some(Ok(()))
    });
    step(
        "cancel cleanup",
        cleaned.and_then(|r| r).map(|()| "sent pieces removed".to_owned()),
    )?;

    // ---- sign out (plan 4.8)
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
