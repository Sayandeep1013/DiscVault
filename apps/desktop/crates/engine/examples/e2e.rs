//! Live end-to-end check (plan E1): the app's own worker, without a window,
//! against the real DiscVault server and Discord. Every step is the code a
//! button runs; only the drawing is left out (the screen tests cover that).
//!
//! Run it with its own sign-in and data folder, so it never touches the real
//! ones, and a browser program that receives the sign-in and channel links:
//!
//! ```text
//! DISCVAULT_PROFILE=e2e DISCVAULT_DATA_DIR=<dir> DISCVAULT_BROWSER=<program>
//! e2e <file to upload> <download folder> [--keep-signed-in] [--accounts]
//! ```
//!
//! `--accounts` runs the two-account check instead (plan T4): the accounts
//! engine with two Discord accounts signed in at once, for example rein1013
//! and saiyaan1013. Sign in to each in the browser when asked (the second one
//! with "Not you?" on Discord's screen, or a second browser profile as the
//! `DISCVAULT_BROWSER` program). They must share a drive one of them can
//! upload to. One uploads the file there; the other opens that drive through
//! a `discvault://open` link, downloads the file while the window switches to
//! the first (the download must stay its own), and checks the bytes; the
//! first deletes it; then the second signs out and the first must still work.
//!
//! Prints one line per step, `STEP <name> ok <detail>` or `STEP <name> FAIL
//! <detail>`, and exits 1 at the first failure.

use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
    time::{Duration, Instant},
};

use discvault_engine::{
    accounts::{AccountStore, Engine, Out},
    model::{AccountAsk, AccountRow, AccountsEvent, FileRow, Gate, ServerTile, Step, TransferRow, TransferState},
    platform, store,
    worker::{Cmd, Event, Worker},
};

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
    // an empty or blank value counts as unset: the run would use the real sign-in and data folder
    if args.len() < 3 || platform::profile().is_none() || store::own_data_dir().is_none() {
        eprintln!("usage: set DISCVAULT_PROFILE, DISCVAULT_DATA_DIR, DISCVAULT_BROWSER; e2e <file> <download folder>");
        return ExitCode::from(2);
    }
    let keep_signed_in = args.iter().any(|a| a == "--keep-signed-in");
    let (source, downloads) = (PathBuf::from(&args[1]), PathBuf::from(&args[2]));
    let result = if args.iter().any(|a| a == "--accounts") {
        run_two_accounts(source, downloads, keep_signed_in)
    } else {
        run(source, downloads, keep_signed_in)
    };
    match result {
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
    let worker = Worker::start(Arc::new(|| {}), store::data_dir(), 2).map_err(|e| {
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

// ------------------------------------------------------------ two accounts (plan T4)

/// What the accounts engine said, per account.
#[derive(Default)]
struct Book {
    /// The first `accounts` event came.
    listed: bool,
    accounts: Vec<AccountRow>,
    gates: HashMap<String, Gate>,
    files: HashMap<String, Vec<FileRow>>,
    drives: HashMap<String, Vec<ServerTile>>,
    transfers: HashMap<String, Vec<TransferRow>>,
    status: HashMap<String, String>,
    /// Every transfer event as (account, row): a row must never change account.
    rows_seen: Vec<(String, String)>,
    added: Vec<String>,
    adding_failed: Option<String>,
    opened: Option<(String, String)>,
    signed_out: Vec<String>,
    members: Vec<(String, String)>,
    problems: Vec<String>,
}

impl Book {
    fn signed_in(&self) -> Vec<(String, String)> {
        self.accounts
            .iter()
            .filter(|a| a.signed_in)
            .map(|a| (a.tag.id.clone(), a.tag.name.clone()))
            .collect()
    }

    /// The account's status line, when it says Problem.
    fn problem_of(&self, account: &str) -> Option<String> {
        self.status.get(account).filter(|s| s.starts_with("Problem")).cloned()
    }

    fn rows(&self, account: &str) -> &[TransferRow] {
        self.transfers.get(account).map(Vec::as_slice).unwrap_or_default()
    }

    /// The 0.1.x account's stand-in id became its real one.
    fn rekey(&mut self, from: &str, to: &str) {
        fn moved<T>(m: &mut HashMap<String, T>, from: &str, to: &str) {
            if let Some(v) = m.remove(from) {
                m.insert(to.to_owned(), v);
            }
        }
        moved(&mut self.gates, from, to);
        moved(&mut self.files, from, to);
        moved(&mut self.drives, from, to);
        moved(&mut self.transfers, from, to);
        moved(&mut self.status, from, to);
    }
}

struct Two {
    engine: Engine,
    book: Book,
}

impl Two {
    fn until<T>(&mut self, limit: Duration, mut done: impl FnMut(&Book) -> Option<T>) -> Result<T, String> {
        let end = Instant::now() + limit;
        loop {
            if let Some(v) = done(&self.book) {
                return Ok(v);
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!("timed out; problems: {:?}", self.book.problems));
            }
            match self.engine.events.recv_timeout(left.min(Duration::from_millis(500))) {
                Ok(o) => self.apply(o),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(e) => return Err(format!("engine stopped: {e}")),
            }
        }
    }

    fn apply(&mut self, o: Out) {
        let b = &mut self.book;
        match o {
            Out::Account { account, event } => match event {
                Event::Gate(g) => {
                    println!("  {account} gate: {g:?}");
                    b.gates.insert(account, g);
                }
                Event::Files(f) => {
                    b.files.insert(account, f);
                }
                Event::Servers(d) => {
                    b.drives.insert(account, d);
                }
                Event::Transfer(t) => {
                    b.rows_seen.push((account.clone(), t.id.clone()));
                    let list = b.transfers.entry(account.clone()).or_default();
                    match list.iter_mut().find(|x| x.id == t.id) {
                        Some(x) => *x = t,
                        None => {
                            println!("  {account} transfer: {} {}", t.id, t.name);
                            list.push(t);
                        }
                    }
                }
                Event::TransferGone(id) => {
                    b.rows_seen.push((account.clone(), id.clone()));
                    if let Some(list) = b.transfers.get_mut(&account) {
                        list.retain(|t| t.id != id);
                    }
                }
                Event::Members { server, .. } => b.members.push((account, server)),
                Event::Status(st) => {
                    let text = format!("{st:?}");
                    if b.status.get(&account) != Some(&text) {
                        println!("  {account} status: {text}");
                    }
                    b.status.insert(account, text);
                }
                _ => {}
            },
            Out::App(_) => {}
            Out::Accounts(e) => match e {
                AccountsEvent::Accounts(rows) => {
                    b.listed = true;
                    b.accounts = rows;
                }
                AccountsEvent::Adding(step) => {
                    println!("  adding: {step:?}");
                    if let Step::Failed(m) = step {
                        b.adding_failed = Some(m);
                    }
                }
                AccountsEvent::AccountAdded(tag) => {
                    println!("  added {} ({})", tag.name, tag.id);
                    b.added.push(tag.id);
                }
                AccountsEvent::AccountConfirmed { from, to } => {
                    println!("  {from} is {to}");
                    b.rekey(&from, &to);
                }
                AccountsEvent::AccountSignedOut(id) => b.signed_out.push(id),
                AccountsEvent::OpenDrive { account, drive } => b.opened = Some((account.id, drive)),
                AccountsEvent::Problem(p) => {
                    println!("  problem: {p}");
                    b.problems.push(p);
                }
                AccountsEvent::AllAccounts(_) => {}
            },
        }
    }
}

fn run_two_accounts(source: PathBuf, downloads: PathBuf, keep_signed_in: bool) -> Result<(), ()> {
    let name = source
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let engine = Engine::start(Arc::new(|| {}), 2).map_err(|e| {
        println!("STEP start FAIL {e}");
    })?;
    engine.send(Cmd::Start);
    let mut two = Two {
        engine,
        book: Book::default(),
    };
    let mins = |n: u64| Duration::from_secs(n * 60);

    // ---- two accounts signed in at once
    let listed = two.until(Duration::from_secs(60), |b| b.listed.then(|| b.signed_in().len()));
    step("open", listed.map(|n| format!("{n} accounts signed in on this PC")))?;
    for _ in 0..2 {
        let had = two.book.signed_in().len();
        if had >= 2 {
            break;
        }
        println!(
            "  sign in to Discord in the browser as the {} account",
            if had == 0 {
                "first"
            } else {
                "second (\u{201c}Not you?\u{201d} on Discord's screen)"
            }
        );
        two.book.added.clear();
        two.book.adding_failed = None;
        two.engine.ask(AccountAsk::AddAccount);
        let added = two.until(mins(7), |b| {
            if let Some(m) = &b.adding_failed {
                return Some(Err(m.clone()));
            }
            b.added.last().cloned().map(Ok)
        });
        step("add account", added.and_then(|r| r))?;
        let listed = two.until(Duration::from_secs(30), |b| (b.signed_in().len() > had).then_some(()));
        step("listed", listed.map(|()| "in the switcher".to_owned()))?;
    }
    let ready = two.until(mins(3), |b| {
        let both: Vec<(String, String)> = b.signed_in().into_iter().take(2).collect();
        let read = |id: &str| {
            matches!(b.gates.get(id), Some(Gate::Ready)) && b.drives.contains_key(id) && b.files.contains_key(id)
        };
        (both.len() == 2 && both.iter().all(|(id, _)| id != "0.1.x" && read(id))).then_some(both)
    });
    let both = match ready {
        Ok(both) => both,
        Err(e) => return step("both ready", Err(e)),
    };
    let name_of = |id: &str| {
        both.iter()
            .find(|(i, _)| i == id)
            .map(|(_, n)| n.clone())
            .unwrap_or_default()
    };
    step("both ready", Ok(format!("{} and {}", both[0].1, both[1].1)))?;

    // ---- a drive both see, which one of them can upload to
    let pick = both.iter().find_map(|(uploader, _)| {
        let (other, _) = both.iter().find(|(id, _)| id != uploader)?;
        let mine = two.book.drives.get(uploader)?;
        let theirs = two.book.drives.get(other)?;
        mine.iter()
            .find(|d| !d.implicit && d.can_upload && theirs.iter().any(|t| t.id == d.id))
            .map(|d| (uploader.clone(), other.clone(), d.id.clone(), d.name.clone()))
    });
    let Some((up, other, drive, drive_name)) = pick else {
        return step(
            "shared drive",
            Err("the two accounts share no drive one of them can upload to: invite one into the other's first".into()),
        );
    };
    step(
        "shared drive",
        Ok(format!(
            "{drive_name}: {} uploads, {} downloads",
            name_of(&up),
            name_of(&other)
        )),
    )?;
    let all = two.engine.all();
    step(
        "all accounts",
        match all.drives.iter().find(|d| d.drive.id == drive) {
            Some(d) if d.via_accounts.len() >= 2 => Ok(format!("{drive_name} listed once, under {}", d.account.name)),
            Some(_) => Err("the shared drive is listed for one account only".to_owned()),
            None => Err("the shared drive isn't listed".to_owned()),
        },
    )?;

    // ---- upload as the first account
    let before: Vec<String> = two
        .book
        .files
        .get(&up)
        .map(|f| f.iter().map(|f| f.id.clone()).collect())
        .unwrap_or_default();
    two.book.status.remove(&up);
    let started = Instant::now();
    two.engine.send_to(
        &up,
        Cmd::UploadTo {
            paths: vec![source.clone()],
            server: drive.clone(),
            folder: String::new(),
        },
    );
    let uploaded = two.until(mins(15), |b| {
        if let Some(p) = b.problem_of(&up) {
            return Some(Err(p));
        }
        if let Some(m) = b.rows(&up).iter().filter(|t| t.id.starts_with("up:")).find_map(trouble) {
            return Some(Err(m));
        }
        let new = b
            .files
            .get(&up)?
            .iter()
            .find(|f| f.name == name && f.server == drive && !before.contains(&f.id))?;
        b.rows(&up)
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
            "{} as {} in {:.0} s",
            file.id,
            name_of(&up),
            started.elapsed().as_secs_f64()
        )),
    )?;

    // ---- the second account opens the drive from a link, and sees the file
    let p0 = two.book.problems.len();
    two.book.opened = None;
    two.engine.ask(AccountAsk::OpenLink {
        url: format!("discvault://open?account={other}&drive={drive}"),
    });
    let opened = two.until(Duration::from_secs(30), |b| {
        if let Some(p) = b.problems.get(p0) {
            return Some(Err(p.clone()));
        }
        b.opened.clone().map(Ok)
    });
    step(
        "open as",
        opened.and_then(|r| r).and_then(|(account, d)| {
            if account == other && d == drive {
                Ok(format!("{drive_name} as {}", name_of(&other)))
            } else {
                Err(format!("opened {d} as {account}"))
            }
        }),
    )?;
    two.engine.send_to(&other, Cmd::Refresh);
    let seen = two.until(mins(2), |b| {
        b.files.get(&other)?.iter().any(|f| f.id == file.id).then_some(())
    });
    step(
        "seen by the other account",
        seen.map(|()| format!("{} in {}'s library", file.name, name_of(&other))),
    )?;

    // ---- the second account downloads it while the window switches away
    let dest = downloads.join(&name);
    let _ = std::fs::remove_file(&dest);
    two.book.status.remove(&other);
    let row = format!("down:{}", file.id);
    two.engine.send_to(
        &other,
        Cmd::Download {
            id: file.id.clone(),
            dest: dest.clone(),
        },
    );
    let begun = two.until(mins(2), |b| {
        b.rows_seen.iter().any(|(a, r)| a == &other && r == &row).then_some(())
    });
    step("download started", begun.map(|()| format!("as {}", name_of(&other))))?;
    two.engine.ask(AccountAsk::SwitchAccount { account: up.clone() });
    let downloaded = two.until(mins(15), |b| {
        if let Some(p) = b.problem_of(&other) {
            return Some(Err(p));
        }
        match b.rows(&other).iter().find(|t| t.id == row) {
            Some(t) => trouble(t).map(Err),
            None if dest.exists() => Some(Ok(())),
            None => None,
        }
    });
    step("download", downloaded.and_then(|r| r).map(|()| "done".to_owned()))?;
    let active = two.engine.accounts().into_iter().find(|a| a.active).map(|a| a.tag.id);
    let moved: Vec<&String> = two
        .book
        .rows_seen
        .iter()
        .filter(|(a, r)| r == &row && a != &other)
        .map(|(a, _)| a)
        .collect();
    step(
        "kept its account",
        if active.as_deref() != Some(up.as_str()) {
            Err(format!("the window shows {active:?}, not {up}"))
        } else if !moved.is_empty() {
            Err(format!("the download's events came for {moved:?}"))
        } else {
            Ok(format!(
                "shown: {}; the download stayed {}'s",
                name_of(&up),
                name_of(&other)
            ))
        },
    )?;
    let same = match (sha256_of(&source), sha256_of(&dest)) {
        (Ok(a), Ok(b)) if a == b => Ok(format!("sha256 {a}")),
        (Ok(a), Ok(b)) => Err(format!("{a} vs {b}")),
        (Err(e), _) | (_, Err(e)) => Err(e),
    };
    step("same bytes", same)?;

    // ---- the uploader deletes it
    two.book.status.remove(&up);
    two.engine.send_to(&up, Cmd::Delete(file.id.clone()));
    let del_row = format!("del:{}", file.id);
    let deleted = two.until(mins(10), |b| {
        if let Some(p) = b.problem_of(&up) {
            return Some(Err(p));
        }
        if let Some(t) = b.rows(&up).iter().find(|t| t.id == del_row) {
            return trouble(t).map(Err);
        }
        let gone = !b.files.get(&up)?.iter().any(|f| f.id == file.id);
        gone.then_some(Ok(()))
    });
    step(
        "delete",
        deleted.and_then(|r| r).map(|()| "gone from the library".to_owned()),
    )?;

    // ---- sign out of one; the other carries on
    if !keep_signed_in {
        two.engine.ask(AccountAsk::SignOutAccount { account: other.clone() });
        let out = two.until(mins(2), |b| b.signed_out.contains(&other).then_some(()));
        step("sign out one", out.map(|()| name_of(&other)))?;
        two.book.members.clear();
        two.engine.send_to(&up, Cmd::Members(drive.clone()));
        let works = two.until(mins(1), |b| {
            b.members.iter().any(|(a, s)| a == &up && s == &drive).then_some(())
        });
        step(
            "the other still works",
            works.map(|()| format!("{} read {drive_name}'s members", name_of(&up))),
        )?;
        step(
            "one sign-in removed",
            match AccountStore::system().load() {
                Err(e) => Err(e),
                Ok(saved) if saved.get(&other).is_some() => Err("the signed-out account is still listed".to_owned()),
                Ok(saved) if saved.get(&up).is_none() => Err("the other account went too".to_owned()),
                Ok(_) => Ok("only the signed-out account's entry and credential went".to_owned()),
            },
        )?;
        two.engine.ask(AccountAsk::SignOutAccount { account: up.clone() });
        let out = two.until(mins(2), |b| b.signed_out.contains(&up).then_some(()));
        step("sign out the other", out.map(|()| name_of(&up)))?;
        step(
            "no sign-ins left",
            match AccountStore::system().load() {
                Ok(left) if left.accounts.is_empty() => Ok("accounts.json is empty".to_owned()),
                Ok(_) => Err("an account is still listed".to_owned()),
                Err(e) => Err(e),
            },
        )?;
    }
    Ok(())
}
