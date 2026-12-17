//! Live check of the drive actions (desktop 0.2): the app's own worker and
//! its `Actions`, without a window, against the real DiscVault server and
//! Discord. Each step is the request a button in the window sends.
//!
//! In one drive it makes a folder (and is refused a second one of the same
//! name in another case), a folder inside it, uploads a small file and
//! renames it, moves it into the folder, renames the folder, stars and
//! unstars both, downloads the file so Recent lists it, sends the folder to
//! Trash and back, makes, lists and revokes an invite, reads the members,
//! deletes the folder for good, and signs out.
//!
//! Run it like the e2e driver, with its own sign-in and data folder:
//!
//! ```text
//! DISCVAULT_PROFILE=e2e DISCVAULT_DATA_DIR=<dir> DISCVAULT_BROWSER=<program>
//! e2e_actions <work folder> --drive <server id> [--keep-signed-in]
//! ```
//!
//! Every name it makes starts `DV Actions Check <stamp>`. Whatever happens,
//! it then removes what it made (best effort) and says what it left. Prints
//! one line per step, `STEP <name> ok <detail>` or `STEP <name> FAIL
//! <detail>`, `ALL ok` at the end, and exits 1 when a step failed.

// `cargo test` builds it as a test (its own checks below), where `main` and
// what only it calls aren't used
#![cfg_attr(test, allow(unused))]

use std::{
    future::Future,
    io::Read,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use discvault_engine::{
    actions::{Actions, Item, ListedFolder, FOLDER_EXISTS},
    model::{FileRow, Gate, ServerTile, Step, TransferRow, TransferState},
    platform, store,
    worker::{Cmd, Event, Worker},
};

struct Seen {
    gate: Option<Gate>,
    username: Option<String>,
    files: Vec<FileRow>,
    servers: Vec<ServerTile>,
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

    /// Takes in what came so far, without waiting.
    fn drain(&mut self) {
        while let Ok(e) = self.worker.events.try_recv() {
            self.apply(e);
        }
    }

    fn apply(&mut self, e: Event) {
        let s = &mut self.seen;
        match e {
            Event::Gate(g) => {
                println!("  gate: {g:?}");
                s.gate = Some(g);
            }
            Event::Account(Some(a)) => s.username = Some(a.username),
            Event::Files(f) => s.files = f,
            Event::Servers(list) => s.servers = list,
            Event::Transfer(t) => match s.transfers.iter_mut().find(|x| x.id == t.id) {
                Some(x) => *x = t,
                None => {
                    println!("  transfer: {} {}", t.id, t.name);
                    s.transfers.push(t);
                }
            },
            Event::TransferGone(id) => s.transfers.retain(|t| t.id != id),
            Event::Status(st) => {
                let text = format!("{st:?}");
                if text != s.status {
                    println!("  status: {text}");
                }
                s.status = text;
            }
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

/// A name this run made: it starts with the run's prefix, whatever its case.
fn ours(prefix: &str, name: &str) -> bool {
    name.to_lowercase().starts_with(&prefix.to_lowercase())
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

fn by_id(id: &str) -> Item {
    Item::Folder {
        id: Some(id.to_owned()),
        drive: String::new(),
        path: String::new(),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let drive = args
        .iter()
        .position(|a| a == "--drive")
        .and_then(|i| args.get(i + 1).cloned());
    let (Some(drive), true, true) = (
        drive,
        given(std::env::var_os("DISCVAULT_PROFILE")),
        given(std::env::var_os("DISCVAULT_DATA_DIR")),
    ) else {
        eprintln!(
            "usage: set DISCVAULT_PROFILE, DISCVAULT_DATA_DIR, DISCVAULT_BROWSER; e2e_actions <work folder> --drive <id> [--keep-signed-in]"
        );
        return ExitCode::from(2);
    };
    if args.len() < 2 || args[1].starts_with("--") {
        eprintln!("usage: e2e_actions <work folder> --drive <id> [--keep-signed-in]");
        return ExitCode::from(2);
    }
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

/// One run in one drive, and what it made so far.
struct Check {
    run: Run,
    handle: tokio::runtime::Handle,
    actions: Actions,
    drive: String,
    owner: bool,
    work: PathBuf,
    stamp: u64,
    prefix: String,
    /// Folder A's id, and its path now (it is renamed on the way).
    a_id: Option<String>,
    a_path: String,
    inner_id: Option<String>,
    file_id: Option<String>,
    file_name: String,
    /// An invite made and not yet revoked: its hint.
    invite: Option<String>,
}

fn mins(n: u64) -> Duration {
    Duration::from_secs(n * 60)
}

impl Check {
    fn block<T>(&self, f: impl Future<Output = T>) -> T {
        self.handle.block_on(f)
    }

    fn folders(&self) -> Result<Vec<ListedFolder>, String> {
        self.block(self.actions.folders(&self.drive))
    }

    fn a(&self) -> Result<String, String> {
        self.a_id.clone().ok_or_else(|| "folder A wasn't made".to_owned())
    }

    fn file(&self) -> Result<String, String> {
        self.file_id
            .clone()
            .ok_or_else(|| "the file wasn't uploaded".to_owned())
    }

    fn folder_a(&self) -> Item {
        Item::Folder {
            id: None,
            drive: self.drive.clone(),
            path: self.a_path.clone(),
        }
    }

    fn file_item(&self) -> Result<Item, String> {
        Ok(Item::File {
            id: self.file()?,
            name: self.file_name.clone(),
        })
    }

    /// The library's row of the file shows `want` (the worker reads the
    /// library again after a change).
    fn row_shows(&mut self, what: &str, want: impl Fn(Option<&FileRow>) -> bool) -> Result<(), String> {
        let id = self.file()?;
        self.run
            .until(mins(1), |s| want(s.files.iter().find(|f| f.id == id)).then_some(()))
            .map_err(|e| format!("the library never showed {what}: {e}"))
    }

    /* ---------------------------------------------------------- the steps */

    /// 1. A new folder; one already named the same, in another case, is refused.
    fn new_folder(&mut self) -> Result<String, String> {
        let name = format!("{} A", self.prefix);
        let made = self.block(self.actions.create_folder(&self.drive, "", &name))?;
        self.a_id = Some(made.id.clone());
        self.a_path = made.path.clone();
        if made.path != name {
            return Err(format!("made at {:?}, not {name:?}", made.path));
        }
        if !self.folders()?.iter().any(|f| f.id == made.id) {
            return Err(format!("{name} isn't in the drive's folders"));
        }
        let twin = name.to_uppercase();
        match self.block(self.actions.create_folder(&self.drive, "", &twin)) {
            Err(e) if e == FOLDER_EXISTS => Ok(format!("{name} ({}); {twin:?} refused: {e}", made.id)),
            Err(e) => Err(format!("{twin:?} refused, but not as taken: {e}")),
            Ok(f) => Err(format!("{twin:?} was made too ({}), next to {name}", f.id)),
        }
    }

    /// 2. A folder inside A.
    fn folder_inside(&mut self) -> Result<String, String> {
        let a = self.a()?;
        let name = format!("{} Inner", self.prefix);
        let made = self.block(self.actions.create_folder(&self.drive, &self.a_path, &name))?;
        self.inner_id = Some(made.id.clone());
        let want = format!("{}/{name}", self.a_path);
        if made.path != want || made.parent_id.as_deref() != Some(a.as_str()) {
            return Err(format!(
                "made at {:?} under {:?}, not {want:?}",
                made.path, made.parent_id
            ));
        }
        if !self.folders()?.iter().any(|f| f.id == made.id && f.path == want) {
            return Err(format!("{want} isn't in the drive's folders"));
        }
        Ok(format!("{want} ({})", made.id))
    }

    /// 3. A small file uploaded to the top (the worker's upload), then renamed.
    fn upload_and_rename(&mut self) -> Result<String, String> {
        let name = format!("{} file.bin", self.prefix);
        let dir = self.work.join(format!("up-{}", self.stamp));
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let local = dir.join(&name);
        std::fs::write(&local, noise(48 * 1024 + 7, self.stamp)).map_err(|e| format!("{}: {e}", local.display()))?;
        let before: Vec<String> = self.run.seen.files.iter().map(|f| f.id.clone()).collect();
        let started = Instant::now();
        self.run.seen.status.clear();
        self.run.worker.send(Cmd::UploadTo {
            paths: vec![local],
            server: self.drive.clone(),
            folder: String::new(),
        });
        let drive = self.drive.clone();
        let up = self.run.until(mins(10), |s| {
            if s.status.starts_with("Problem") {
                return Some(Err(s.status.clone()));
            }
            if let Some(m) = s.transfers.iter().filter(|t| t.id.starts_with("up:")).find_map(trouble) {
                return Some(Err(m));
            }
            let new = s
                .files
                .iter()
                .find(|f| f.name == name && f.server == drive && !before.contains(&f.id))?;
            s.transfers
                .iter()
                .all(|t| !t.id.starts_with("up:"))
                .then(|| Ok(new.clone()))
        });
        let row = up.and_then(|r| r).map_err(|e| format!("upload: {e}"))?;
        self.file_id = Some(row.id.clone());
        self.file_name = row.name.clone();
        if !row.folder.is_empty() {
            return Err(format!("uploaded into {:?}, not the top", row.folder));
        }
        let uploaded = format!("{} in {:.0} s", row.id, started.elapsed().as_secs_f64());
        let renamed = format!("{} renamed.bin", self.prefix);
        self.block(self.actions.rename(&self.file_item()?, &renamed))?;
        self.file_name = renamed.clone();
        self.row_shows("the new name", |r| r.is_some_and(|f| f.name == renamed))?;
        Ok(format!("{uploaded}, renamed to {renamed:?}"))
    }

    /// 4. The file into A.
    fn move_into_a(&mut self) -> Result<String, String> {
        let file = self.file_item()?;
        let out = self.block(self.actions.move_to(&[file], &self.drive, &self.a_path))?;
        if out.done != 1 || !out.refused.is_empty() {
            return Err(format!("{out:?}"));
        }
        let at = self.a_path.clone();
        self.row_shows("it in A", |r| r.is_some_and(|f| f.folder == at))?;
        Ok(format!("in {at}"))
    }

    /// 5. A renamed; what is in it goes along.
    fn rename_folder(&mut self) -> Result<String, String> {
        let a = self.a()?;
        let old = self.a_path.clone();
        let name = format!("{} A renamed", self.prefix);
        self.block(self.actions.rename(&self.folder_a(), &name))?;
        let all = self.folders()?;
        let now = all.iter().find(|f| f.id == a).map(|f| f.path.clone());
        if now.as_deref() != Some(name.as_str()) {
            return Err(format!("folder A is at {now:?}, not {name:?}"));
        }
        if all.iter().any(|f| f.path == old) {
            return Err(format!("{old} is still there"));
        }
        let inner = format!("{name}/{} Inner", self.prefix);
        if !all
            .iter()
            .any(|f| Some(&f.id) == self.inner_id.as_ref() && f.path == inner)
        {
            return Err(format!("the folder inside isn't at {inner}"));
        }
        self.a_path = name.clone();
        self.row_shows("the file in the renamed folder", |r| {
            r.is_some_and(|f| f.folder == name)
        })?;
        Ok(format!("{old:?} is {name:?}, its folder and file with it"))
    }

    /// 6. The file and A starred, both in Starred, then unstarred.
    fn stars(&mut self) -> Result<String, String> {
        let (a, file) = (self.a()?, self.file()?);
        let both = [self.file_item()?, self.folder_a()];
        let on = self.block(self.actions.star(&both, true))?;
        if on.done != 2 || !on.refused.is_empty() {
            return Err(format!("starring: {on:?}"));
        }
        let listed = self.block(self.actions.starred())?;
        let (has_file, has_a) = (
            listed.files.iter().any(|f| f.id == file && f.starred),
            listed.folders.iter().any(|f| f.id == a),
        );
        if !has_file || !has_a {
            return Err(format!("Starred lists the file: {has_file}, folder A: {has_a}"));
        }
        let off = self.block(self.actions.star(&both, false))?;
        if off.done != 2 || !off.refused.is_empty() {
            return Err(format!("unstarring: {off:?}"));
        }
        let listed = self.block(self.actions.starred())?;
        if listed.files.iter().any(|f| f.id == file) || listed.folders.iter().any(|f| f.id == a) {
            return Err("still in Starred after unstarring".to_owned());
        }
        Ok("both listed in Starred, then gone from it".to_owned())
    }

    /// 7. The file downloaded (the worker's download), and Recent lists it.
    fn recent(&mut self) -> Result<String, String> {
        let id = self.file()?;
        let dir = self.work.join(format!("down-{}", self.stamp));
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let dest = dir.join(&self.file_name);
        self.run.seen.status.clear();
        self.run.worker.send(Cmd::Download {
            id: id.clone(),
            dest: dest.clone(),
        });
        let row = format!("down:{id}");
        let mut seen_row = false;
        let down = self
            .run
            .until(mins(5), |s| match s.transfers.iter().find(|t| t.id == row) {
                _ if s.status.starts_with("Problem") => Some(Err(s.status.clone())),
                Some(t) => {
                    seen_row = true;
                    trouble(t).map(Err)
                }
                None if seen_row && dest.exists() => Some(Ok(())),
                None => None,
            });
        down.and_then(|r| r).map_err(|e| format!("download: {e}"))?;
        let local = self
            .work
            .join(format!("up-{}", self.stamp))
            .join(format!("{} file.bin", self.prefix));
        match (sha256_of(&local), sha256_of(&dest)) {
            (Ok(x), Ok(y)) if x == y => {}
            (Ok(x), Ok(y)) => return Err(format!("downloaded other bytes: {x} vs {y}")),
            (Err(e), _) | (_, Err(e)) => return Err(e),
        }
        let end = Instant::now() + Duration::from_secs(60);
        loop {
            let recent = self.block(self.actions.recent())?;
            if recent.iter().any(|f| f.id == id) {
                return Ok(format!(
                    "downloaded (same bytes), and Recent lists it of {}",
                    recent.len()
                ));
            }
            if Instant::now() >= end {
                return Err(format!(
                    "Recent ({} files) doesn't list it after its download",
                    recent.len()
                ));
            }
            std::thread::sleep(Duration::from_secs(3));
            self.run.drain();
        }
    }

    /// 8. A to Trash (its file goes with it), listed there, restored, back.
    fn trash_and_restore(&mut self) -> Result<String, String> {
        let (a, file) = (self.a()?, self.file()?);
        let out = self.block(self.actions.trash(&[self.folder_a()]))?;
        if out.done != 1 || !out.refused.is_empty() {
            return Err(format!("trashing: {out:?}"));
        }
        if self.folders()?.iter().any(|f| f.id == a) {
            return Err("folder A is still in the drive".to_owned());
        }
        let t = self.block(self.actions.trash_list(Some(&self.drive)))?;
        if !t.folders.iter().any(|f| f.id == a) {
            return Err("Trash doesn't list folder A".to_owned());
        }
        match t.files.iter().find(|f| f.id == file) {
            Some(f) if f.trashed_with.as_deref() == Some(a.as_str()) => {}
            Some(f) => return Err(format!("the file is in Trash with {:?}, not folder A", f.trashed_with)),
            None => return Err("Trash doesn't list the file that went with folder A".to_owned()),
        }
        self.row_shows("the file gone", |r| r.is_none())?;
        let back = self.block(self.actions.restore(&[by_id(&a)]))?;
        if back.done != 1 || !back.refused.is_empty() {
            return Err(format!("restoring: {back:?}"));
        }
        let all = self.folders()?;
        if !all.iter().any(|f| f.id == a && f.path == self.a_path) {
            return Err(format!("folder A isn't back at {}", self.a_path));
        }
        if !all.iter().any(|f| Some(&f.id) == self.inner_id.as_ref()) {
            return Err("the folder inside A isn't back".to_owned());
        }
        let t = self.block(self.actions.trash_list(Some(&self.drive)))?;
        if t.folders.iter().any(|f| f.id == a) || t.files.iter().any(|f| f.id == file) {
            return Err("still listed in Trash after restoring".to_owned());
        }
        let at = self.a_path.clone();
        self.row_shows("the file back in A", |r| r.is_some_and(|f| f.folder == at))?;
        Ok("in Trash with its file, then back with both".to_owned())
    }

    /// 9. An invite made, listed, revoked.
    fn invite(&mut self) -> Result<String, String> {
        if !self.owner {
            return Err("this account doesn't own the drive: only its owner invites".to_owned());
        }
        let made = self.block(self.actions.make_invite(&self.drive, Some(1), Some(1)))?;
        let hint = made.invite.hint.clone();
        self.invite = Some(hint.clone());
        if made.code.is_empty() || made.url.is_empty() {
            return Err(format!("invite {hint}.. came without its code or link"));
        }
        let live = self.block(self.actions.invites(&self.drive))?;
        if !live.iter().any(|i| i.hint == hint) {
            return Err(format!("invite {hint}.. isn't listed"));
        }
        self.block(self.actions.revoke_invite(&self.drive, &hint))?;
        let live = self.block(self.actions.invites(&self.drive))?;
        if live.iter().any(|i| i.hint == hint) {
            return Err(format!("invite {hint}.. is still listed after revoking"));
        }
        self.invite = None;
        Ok(format!("{hint}.. (1 day, 1 use) listed, then revoked"))
    }

    /// 10. The members include this account.
    fn members(&mut self) -> Result<String, String> {
        self.run.drain();
        let me = self
            .run
            .seen
            .username
            .clone()
            .ok_or("the worker never said who is signed in")?;
        let all = self.block(self.actions.members(&self.drive))?;
        match all.iter().find(|m| m.name.eq_ignore_ascii_case(&me)) {
            Some(m) => Ok(format!("{} members; {me} is {:?}", all.len(), m.role)),
            None => Err(format!(
                "{me} isn't among {:?}",
                all.iter().map(|m| m.name.as_str()).collect::<Vec<_>>()
            )),
        }
    }

    /// 11. A to Trash again and deleted for good: gone from Trash and the drive.
    fn delete_forever(&mut self) -> Result<String, String> {
        let (a, file) = (self.a()?, self.file()?);
        let out = self.block(self.actions.trash(&[self.folder_a()]))?;
        if out.done != 1 || !out.refused.is_empty() {
            return Err(format!("trashing: {out:?}"));
        }
        let gone = self.block(self.actions.delete_forever(&[by_id(&a)]))?;
        if gone.done != 1 || !gone.refused.is_empty() {
            return Err(format!("deleting: {gone:?}"));
        }
        let t = self.block(self.actions.trash_list(Some(&self.drive)))?;
        let inner = self.inner_id.clone().unwrap_or_default();
        if t.folders.iter().any(|f| f.id == a || f.id == inner) || t.files.iter().any(|f| f.id == file) {
            return Err("still listed in Trash".to_owned());
        }
        if self.folders()?.iter().any(|f| f.id == a || f.id == inner) {
            return Err("still in the drive's folders".to_owned());
        }
        self.row_shows("the file gone", |r| r.is_none())?;
        let pieces = self.pieces_removed(&file)?;
        Ok(format!("folder A, its folder and its file; {pieces}"))
    }

    /// Waits for this app's removal of a deleted file's pieces, when the
    /// server left them to it.
    fn pieces_removed(&mut self, file: &str) -> Result<String, String> {
        let row = format!("del:{file}");
        let started = Instant::now();
        let mut seen_row = false;
        let done = self.run.until(mins(5), |s| {
            if let Some(t) = s.transfers.iter().find(|t| t.id == row) {
                seen_row = true;
                return trouble(t).map(Err);
            }
            if seen_row {
                Some(Ok("this app removed its pieces from Discord".to_owned()))
            } else if started.elapsed() >= Duration::from_secs(20) {
                Some(Ok("no pieces were left to this app".to_owned()))
            } else {
                None
            }
        });
        done.and_then(|r| r)
    }

    /* ------------------------------------------------------------ cleanup */

    /// Removes whatever this run made that is still there, then says what is
    /// left.
    fn cleanup(&mut self) -> Result<String, String> {
        let mut did = Vec::new();
        let mut trouble_seen = Vec::new();
        if let Some(hint) = self.invite.clone() {
            match self.block(self.actions.revoke_invite(&self.drive, &hint)) {
                Ok(()) => {
                    did.push(format!("revoked invite {hint}.."));
                    self.invite = None;
                }
                Err(e) => trouble_seen.push(format!("invite {hint}..: {e}")),
            }
        }
        // live folders and files to Trash
        let mut to_trash: Vec<Item> = Vec::new();
        match self.folders() {
            Ok(all) => to_trash.extend(
                all.iter()
                    .filter(|f| f.parent_id.is_none() && ours(&self.prefix, &f.name))
                    .map(|f| by_id(&f.id)),
            ),
            Err(e) => trouble_seen.push(format!("reading the folders: {e}")),
        }
        self.run.drain();
        to_trash.extend(
            self.run
                .seen
                .files
                .iter()
                .filter(|f| f.server == self.drive && f.folder.is_empty() && ours(&self.prefix, &f.name))
                .map(|f| Item::File {
                    id: f.id.clone(),
                    name: f.name.clone(),
                }),
        );
        if !to_trash.is_empty() {
            match self.block(self.actions.trash(&to_trash)) {
                Ok(out) => did.push(format!("{} to Trash", out.done)),
                Err(e) => trouble_seen.push(format!("to Trash: {e}")),
            }
        }
        // what is in Trash, for good
        let file = self.file_id.clone().unwrap_or_default();
        match self.block(self.actions.trash_list(Some(&self.drive))) {
            Ok(t) => {
                let mut items: Vec<Item> = t
                    .folders
                    .iter()
                    .filter(|f| ours(&self.prefix, &f.name) && f.trashed_with.as_deref().is_none_or(|w| w == f.id))
                    .map(|f| by_id(&f.id))
                    .collect();
                let ours_folders: Vec<&str> = t
                    .folders
                    .iter()
                    .filter(|f| ours(&self.prefix, &f.name))
                    .map(|f| f.id.as_str())
                    .collect();
                items.extend(
                    t.files
                        .iter()
                        .filter(|f| {
                            ours(&self.prefix, &f.name)
                                && !f.trashed_with.as_deref().is_some_and(|w| ours_folders.contains(&w))
                        })
                        .map(|f| Item::File {
                            id: f.id.clone(),
                            name: f.name.clone(),
                        }),
                );
                if !items.is_empty() {
                    match self.block(self.actions.delete_forever(&items)) {
                        Ok(out) => did.push(format!("{} deleted for good", out.done)),
                        Err(e) => trouble_seen.push(format!("deleting for good: {e}")),
                    }
                    if !file.is_empty() {
                        if let Err(e) = self.pieces_removed(&file) {
                            trouble_seen.push(format!("the file's pieces: {e}"));
                        }
                    }
                }
            }
            Err(e) => trouble_seen.push(format!("reading Trash: {e}")),
        }
        // what is left
        let mut left = Vec::new();
        match self.folders() {
            Ok(all) => left.extend(
                all.iter()
                    .filter(|f| ours(&self.prefix, &f.name))
                    .map(|f| format!("folder {} ({})", f.path, f.id)),
            ),
            Err(e) => trouble_seen.push(format!("reading the folders again: {e}")),
        }
        match self.block(self.actions.trash_list(Some(&self.drive))) {
            Ok(t) => {
                left.extend(
                    t.folders
                        .iter()
                        .filter(|f| ours(&self.prefix, &f.name))
                        .map(|f| format!("folder {} ({}) in Trash", f.path, f.id)),
                );
                left.extend(
                    t.files
                        .iter()
                        .filter(|f| ours(&self.prefix, &f.name))
                        .map(|f| format!("file {} ({}) in Trash", f.name, f.id)),
                );
            }
            Err(e) => trouble_seen.push(format!("reading Trash again: {e}")),
        }
        self.run.drain();
        left.extend(
            self.run
                .seen
                .files
                .iter()
                .filter(|f| f.server == self.drive && ours(&self.prefix, &f.name))
                .map(|f| format!("file {} ({}) in {:?}", f.name, f.id, f.folder)),
        );
        if let Some(hint) = &self.invite {
            left.push(format!("invite {hint}.."));
        }
        let _ = std::fs::remove_dir_all(self.work.join(format!("up-{}", self.stamp)));
        let _ = std::fs::remove_dir_all(self.work.join(format!("down-{}", self.stamp)));
        let did = if did.is_empty() {
            "nothing to remove".to_owned()
        } else {
            did.join(", ")
        };
        if left.is_empty() && trouble_seen.is_empty() {
            Ok(format!("{did}; nothing of {:?} left", self.prefix))
        } else {
            left.extend(trouble_seen);
            Err(format!("{did}; left: {}", left.join("; ")))
        }
    }
}

type StepFn = fn(&mut Check) -> Result<String, String>;

fn run(work: PathBuf, drive: String, keep_signed_in: bool) -> Result<(), ()> {
    let worker = Worker::start(Arc::new(|| {}), store::data_dir(), 2).map_err(|e| {
        println!("STEP start FAIL {e}");
    })?;
    worker.send(Cmd::Start);
    let mut run = Run {
        worker,
        seen: Seen {
            gate: None,
            username: None,
            files: Vec::new(),
            servers: Vec::new(),
            transfers: Vec::new(),
            status: String::new(),
        },
    };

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
    let tile = match run.seen.servers.iter().find(|t| t.id == drive) {
        Some(t) if t.can_upload => t.clone(),
        Some(t) => return step("drive", Err(format!("{} has no vault channel of this account", t.name))),
        None => return step("drive", Err(format!("this account has no drive {drive}"))),
    };
    step(
        "drive",
        Ok(format!(
            "{} ({}){}",
            tile.name,
            tile.id,
            if tile.owner { ", its owner" } else { "" }
        )),
    )?;

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let handle = run.worker.handle();
    let actions = run.worker.folders().actions();
    let mut check = Check {
        run,
        handle,
        actions,
        drive: tile.id.clone(),
        owner: tile.owner,
        work,
        stamp,
        prefix: format!("DV Actions Check {stamp}"),
        a_id: None,
        a_path: String::new(),
        inner_id: None,
        file_id: None,
        file_name: String::new(),
        invite: None,
    };
    println!("  names start {:?}", check.prefix);

    let steps: [(&str, StepFn); 11] = [
        ("new folder", Check::new_folder),
        ("folder inside", Check::folder_inside),
        ("upload and rename", Check::upload_and_rename),
        ("move", Check::move_into_a),
        ("rename folder", Check::rename_folder),
        ("star", Check::stars),
        ("recent", Check::recent),
        ("trash and restore", Check::trash_and_restore),
        ("invite", Check::invite),
        ("members", Check::members),
        ("delete forever", Check::delete_forever),
    ];
    let mut all_ok = true;
    for (name, f) in steps {
        if step(name, f(&mut check)).is_err() {
            all_ok = false;
            break;
        }
    }
    // always, so a failed step leaves nothing behind
    all_ok &= step("cleanup", check.cleanup()).is_ok();

    // ---- sign out
    if !keep_signed_in {
        let mut run = check.run;
        run.worker.send(Cmd::SignOut);
        let out = run.until(mins(2), |s| {
            matches!(s.gate, Some(Gate::Welcome(Step::Idle))).then_some(())
        });
        all_ok &= step("sign out", out.map(|()| "welcome screen".to_owned())).is_ok();
        all_ok &= step(
            "sign-in removed",
            match platform::read_session() {
                None => Ok("Credential Manager has no session".to_owned()),
                Some(_) => Err("session still saved".to_owned()),
            },
        )
        .is_ok();
    }
    if all_ok {
        Ok(())
    } else {
        Err(())
    }
}

#[cfg(test)]
mod tests {
    use super::{given, ours};

    #[test]
    fn a_blank_setting_counts_as_not_given() {
        assert!(!given(None));
        assert!(!given(Some("".into())));
        assert!(!given(Some("  ".into())));
        assert!(given(Some("e2e".into())));
    }

    #[test]
    fn only_this_runs_names_are_its_own() {
        let p = "DV Actions Check 1765900000";
        assert!(ours(p, "DV Actions Check 1765900000 A"));
        assert!(ours(p, "DV ACTIONS CHECK 1765900000 A"));
        assert!(ours(p, "dv actions check 1765900000 renamed.bin"));
        assert!(!ours(p, "DV Actions Check 1765800000 A"));
        assert!(!ours(p, "My Films"));
    }
}
