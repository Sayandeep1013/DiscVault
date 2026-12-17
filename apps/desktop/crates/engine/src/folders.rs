//! Whole folders up and down (T3): a local folder tree into a drive, keeping
//! every folder, and a drive's folder back as the same tree on this PC.
//!
//! **Upload.** The folder is read (`tree::walk_into`), the server is told what
//! comes (`POST /api/v2/uploads/batch`, in parts of 1000 files) and makes
//! every folder, then each file goes up as a single upload does, through
//! `UploadEngine` and `POST /api/v2/files` with the folder the plan gave it.
//! A few files go side by side; each sends at most "Pieces at once" pieces,
//! and the webhook client caps the posts in flight for all of them together.
//! Files already in their folder with the same name and size are skipped, as
//! the website does: running the same upload again after a stop, a failure or
//! a restart sends only what is missing. A file stopped half way keeps its
//! progress in `folder-transfers/` and carries on from its last piece. One
//! batch at a time has a half-sent file: a second upload of the same folder
//! into the same drive is refused while the first runs.
//!
//! **Download.** The drive's files and folders are read, the tree is laid out
//! with Windows-safe names (`tree::layout`) and made under the chosen folder,
//! and each file is fetched as a single download is, through `DownloadEngine`
//! (every piece checked against its SHA-256, the whole file too when the
//! manifest has its hash). No two files of a batch get the same local name
//! (or temp file), compared as NTFS compares names. A file already there with
//! the same content (every piece's SHA-256, and the whole file's when the
//! manifest has it) is skipped; a different file of that name stays, and the
//! download goes beside it as `name (2).ext`. A file being fetched is written
//! to `<name>.dvpart`, so a user's own `.part` file is never touched; one left
//! by a stopped run is carried on.
//!
//! **Errors.** A file that fails is listed with why, and the rest carry on.
//! Only what stops every file stops the batch, once: signed out, removed from
//! the drive. The batch ends with a summary.
//!
//! **Stop and cancel.** Stop keeps what was sent (the next run carries on);
//! cancel also removes what half-sent files put in Discord, and `.dvpart`
//! files, also after a stop or a failure.
//!
//! The work runs on the worker's runtime and sign-in (see `Host`); events go
//! out as `FolderEvent`s.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    io::ErrorKind,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tokio::task::JoinSet;
use vault_core::{
    api::{
        clean_folder, direct_webhook, vault_for_guild, ApiClient, ApiError, BatchFile, LibraryFile, PlannedFile,
        Server, Session, VaultInfo, BATCH_FILES_PER_REQUEST,
    },
    delete::PendingDelete,
    download::{DownloadEngine, DownloadError, LinkFuture, Links, WebhookLinks},
    hash::{sha256_hex, FileHasher},
    upload::{self, UploadEngine, UploadError, UploadJob},
    webhook::{WebhookClient, WebhookUrl},
    Manifest,
};

use crate::{
    model::{
        BatchItem, BatchState, BatchSummary, Direction, FailedFile, FolderDownload, FolderEvent, FolderUpload,
        ItemState, LeftOut, TransferBatch,
    },
    tree,
};

/// Where unfinished files of folder uploads keep their progress, in the data
/// folder. Apart from `transfers/`, so the single-upload list never shows them.
pub const JOBS_DIR: &str = "folder-transfers";

/// A folder download writes each file to `<name>.dvpart` until it is whole:
/// its own suffix, so a user's `.part` file is never taken for one.
pub const PART_SUFFIX: &str = ".dvpart";

/// At most this often a running batch reports its bytes.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);
/// Speed is measured over about this long.
const SPEED_WINDOW: Duration = Duration::from_secs(10);
/// `name (2).ext` up to `name (10000).ext`; past that the file fails.
const NAME_TRIES: u32 = 10_000;

const NOT_IN_DRIVE: &str = "You're not in that drive (anymore). Refresh and pick it again.";
const FOLDER_GONE: &str = "That folder isn't in the drive anymore.";
/// A batch asked for while the sign-in ends.
pub const SIGNING_OUT: &str = "Signing out: it didn't start.";
/// How long a cancel waits for the batch's own end to go out first.
const END_WAIT: Duration = Duration::from_secs(2);

/// What a batch needs from the sign-in, read when it starts.
#[derive(Clone)]
pub struct Access {
    pub api: Arc<ApiClient>,
    pub session: Session,
    pub user_id: Option<String>,
    /// This account's vault channels, one per Discord server.
    pub vaults: Vec<VaultInfo>,
    /// The drives this account is in.
    pub servers: Vec<Server>,
    /// The worker's webhook client: its in-flight cap holds for every file.
    pub hooks: Arc<WebhookClient>,
    /// Where half-sent files keep their progress (`<data>/folder-transfers`).
    pub jobs_dir: PathBuf,
    /// "Pieces at once" (1-3).
    pub pieces_at_once: usize,
    /// Smaller pieces (tests); `None`: 9 MiB.
    pub piece_size: Option<u64>,
}

/// What a `Host` method that waits gives back.
pub type HostFuture<'a, T = ()> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Who a batch runs for: the worker in the app, a fake in tests.
pub trait Host: Send + Sync + 'static {
    /// The sign-in as it is now; a message for the user when there is none.
    fn access(&self) -> Result<Access, String>;
    fn emit(&self, event: FolderEvent);
    fn batches(&self) -> &Batches;
    /// A thrown-away file's messages go on the saved delete list of the
    /// sign-in the batch ran on (`access`), never another account's, before
    /// its progress file goes: a crash in between never loses track of them.
    /// True: they are on the list (`deleted` then says which went). Without a
    /// list (the default), false.
    fn list_deletes<'a>(&'a self, access: &'a Access, pending: PendingDelete) -> HostFuture<'a, bool> {
        let _ = (access, pending);
        Box::pin(async { false })
    }
    /// These messages of a listed file left Discord.
    fn deleted<'a>(&'a self, access: &'a Access, file_id: &'a str, gone: Vec<String>) -> HostFuture<'a> {
        let _ = (access, file_id, gone);
        Box::pin(async {})
    }
    /// Files were added to a drive: show them.
    fn changed(&self, _drive: &str) {}
}

/// The batches of this sign-in, running or over (until forgotten).
#[derive(Default)]
pub struct Batches {
    list: Mutex<HashMap<String, Arc<Batch>>>,
    next: AtomicU64,
    /// Half-sent upload files (`folder-transfers/<fileId>.json`) by the batch
    /// that has each. A saved file is carried on by one batch at a time, and
    /// only the batch that has it throws it away.
    jobs: Mutex<HashMap<String, String>>,
    /// A download's `.dvpart` files (folded paths) by the batch that writes
    /// or last picked each: only that batch removes one.
    parts: Mutex<HashMap<String, String>>,
    /// Signing out: no batch starts, and none gets the sign-in.
    closed: AtomicBool,
}

impl Batches {
    /// The sign-in ended: every batch stops, and the running ones throw their
    /// half-sent files away.
    pub fn cancel_all(&self) {
        for b in lock(&self.list).values() {
            b.cancel();
        }
    }

    /// The sign-in is ending: no new batch starts (it says so), and every
    /// batch is cancelled. `open` after the sign-out.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.cancel_all();
    }

    pub fn open(&self) {
        self.closed.store(false, Ordering::SeqCst);
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Waits until every batch has ended and none is still throwing files
    /// away, at most `wait`. False: some were still busy.
    pub async fn settle(&self, wait: Duration) -> bool {
        let until = Instant::now() + wait;
        loop {
            let busy = lock(&self.list)
                .values()
                .any(|b| !b.is_over() || b.cleaning.load(Ordering::SeqCst));
            if !busy {
                return true;
            }
            if Instant::now() >= until {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    fn new_id(&self, direction: Direction) -> String {
        let n = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let kind = match direction {
            Direction::Up => "up",
            Direction::Down => "down",
        };
        format!("folder-{kind}-{ms:x}-{n}")
    }

    fn get(&self, id: &str) -> Option<Arc<Batch>> {
        lock(&self.list).get(id).cloned()
    }

    /// Batch `me` works on `places` (local folders and files, folded), unless
    /// another running batch going the same way (an upload: into the same
    /// drive) works on one of them or on what is inside or around it.
    fn take_places(&self, me: &str, places: Vec<String>) -> bool {
        let list = lock(&self.list);
        let Some(mine) = list.get(me) else { return false };
        let clash = list.iter().any(|(id, b)| {
            id != me
                && b.direction == mine.direction
                && (b.direction == Direction::Down || b.drive == mine.drive)
                && !b.is_over()
                && lock(&b.places).iter().any(|p| places.iter().any(|q| overlaps(p, q)))
        });
        if !clash {
            *lock(&mine.places) = places;
        }
        !clash
    }

    /// Batch `batch` takes the half-sent file `file_id`: false while another
    /// batch has it that is still running, or was cancelled (it is being
    /// thrown away).
    fn claim(&self, file_id: &str, batch: &str) -> bool {
        let mut jobs = lock(&self.jobs);
        if let Some(owner) = jobs.get(file_id) {
            if owner != batch {
                let free = match self.get(owner) {
                    Some(b) => b.is_over() && !b.cancelled(),
                    None => true,
                };
                if !free {
                    return false;
                }
            }
        }
        jobs.insert(file_id.to_owned(), batch.to_owned());
        true
    }

    /// The file is finished or thrown away: nobody has it anymore.
    fn release(&self, file_id: &str, batch: &str) {
        let mut jobs = lock(&self.jobs);
        if jobs.get(file_id).is_some_and(|b| b == batch) {
            jobs.remove(file_id);
        }
    }

    /// `batch` writes (or will carry on) this `.dvpart`.
    fn own_part(&self, part: &Path, batch: &str) {
        lock(&self.parts).insert(local_key(part), batch.to_owned());
    }

    /// `batch` is done with this `.dvpart`. True: it was still its own (no
    /// newer batch picked it to carry on), so it may remove it.
    fn let_go_of_part(&self, part: &Path, batch: &str) -> bool {
        let mut parts = lock(&self.parts);
        let key = local_key(part);
        if parts.get(&key).is_some_and(|b| b == batch) {
            parts.remove(&key);
            true
        } else {
            false
        }
    }

    /// The half-sent files `batch` has.
    fn held_by(&self, batch: &str) -> Vec<String> {
        lock(&self.jobs)
            .iter()
            .filter(|(_, b)| b.as_str() == batch)
            .map(|(id, _)| id.clone())
            .collect()
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// One batch's switches, rows and counters.
struct Batch {
    direction: Direction,
    drive: String,
    /// Engines stop between pieces when set (stop, cancel, or the batch can't go on).
    pause: AtomicBool,
    cancel: AtomicBool,
    /// Throwing half-sent files away (after a cancel); it isn't settled yet.
    cleaning: AtomicBool,
    /// Its summary went out (`Run::finish` is done).
    summed_up: AtomicBool,
    /// Why the batch can't go on, when something stops every file.
    halt: Mutex<Option<String>>,
    row: Mutex<TransferBatch>,
    items: Mutex<Vec<BatchItem>>,
    left_out: Mutex<Vec<LeftOut>>,
    local_root: Mutex<Option<String>>,
    /// The local folders and files it works on (folded), see `take_places`.
    places: Mutex<Vec<String>>,
    /// A download's `.dvpart` files of files not done yet (started or not):
    /// cancel removes those no newer batch has picked up.
    parts: Mutex<Vec<PathBuf>>,
    /// The sign-in it ran on: what it throws away goes through that one,
    /// never a later one's.
    access: Mutex<Option<Access>>,
    started: Instant,
    meter: Mutex<Meter>,
    last_report: Mutex<Option<Instant>>,
}

impl Batch {
    fn new(id: &str, direction: Direction, label: String, drive: &str) -> Self {
        Self {
            direction,
            drive: drive.to_owned(),
            pause: AtomicBool::new(false),
            cancel: AtomicBool::new(false),
            cleaning: AtomicBool::new(false),
            summed_up: AtomicBool::new(false),
            halt: Mutex::new(None),
            row: Mutex::new(TransferBatch {
                id: id.to_owned(),
                direction,
                label,
                drive: drive.to_owned(),
                files_total: 0,
                files_done: 0,
                files_skipped: 0,
                files_failed: 0,
                bytes_total: 0,
                bytes_done: 0,
                bytes_per_sec: 0,
                eta_secs: None,
                state: BatchState::Listing,
            }),
            items: Mutex::new(Vec::new()),
            left_out: Mutex::new(Vec::new()),
            local_root: Mutex::new(None),
            places: Mutex::new(Vec::new()),
            parts: Mutex::new(Vec::new()),
            access: Mutex::new(None),
            started: Instant::now(),
            meter: Mutex::new(Meter::default()),
            last_report: Mutex::new(None),
        }
    }

    fn stop(&self) {
        self.pause.store(true, Ordering::SeqCst);
    }

    fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        self.pause.store(true, Ordering::SeqCst);
    }

    /// After `cancel`: true when the batch had already ended (stopped, failed
    /// or done) and its half-sent files are now the caller's to throw away.
    /// A running batch does that itself as it ends (`Run::finish` reads the
    /// cancel under the same lock, so exactly one of them does).
    fn take_cleanup(&self) -> bool {
        let row = lock(&self.row);
        row.state.is_over()
            && !matches!(row.state, BatchState::Cancelled)
            && !self.cleaning.swap(true, Ordering::SeqCst)
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    /// Stopped, cancelled or halted: no new file starts.
    fn stopping(&self) -> bool {
        self.pause.load(Ordering::SeqCst)
    }

    fn halt(&self, why: String) {
        {
            let mut halt = lock(&self.halt);
            if halt.is_none() {
                *halt = Some(why);
            }
        }
        self.pause.store(true, Ordering::SeqCst);
    }

    fn halted(&self) -> bool {
        lock(&self.halt).is_some()
    }

    fn is_over(&self) -> bool {
        lock(&self.row).state.is_over()
    }
}

/// Bytes per second over the last few seconds.
#[derive(Default)]
struct Meter {
    samples: VecDeque<(Instant, u64)>,
}

impl Meter {
    fn rate(&mut self, now: Instant, done: u64) -> u64 {
        self.samples.push_back((now, done));
        while self.samples.len() > 2 && now.duration_since(self.samples[1].0) >= SPEED_WINDOW {
            self.samples.pop_front();
        }
        let (t0, d0) = self.samples[0];
        let secs = now.duration_since(t0).as_secs_f64();
        // the first second says nothing yet
        if secs < 1.0 {
            return 0;
        }
        (done.saturating_sub(d0) as f64 / secs) as u64
    }
}

/// Folder uploads and downloads on one sign-in. Cheap to clone.
#[derive(Clone)]
pub struct Folders {
    host: Arc<dyn Host>,
    rt: tokio::runtime::Handle,
}

impl Folders {
    pub fn new(host: Arc<dyn Host>, rt: tokio::runtime::Handle) -> Self {
        Self { host, rt }
    }

    /// New folders, renames, moves, stars, Trash and sharing on the same
    /// sign-in (`actions`).
    pub fn actions(&self) -> crate::actions::Actions {
        crate::actions::Actions::new(self.host.clone())
    }

    /// Starts uploading; the batch id comes back at once, the rest as events.
    pub fn upload(&self, req: FolderUpload) -> String {
        let label = match req.paths.as_slice() {
            [one] => tree::shown(Path::new(one.file_name().unwrap_or(one.as_os_str()))),
            many => format!("{} items", many.len()),
        };
        let run = self.start(Direction::Up, label, &req.drive);
        let id = run.id.clone();
        self.watch(run.clone(), self.rt.spawn(async move { run.upload(req).await }));
        id
    }

    /// Starts downloading a drive folder; the batch id comes back at once.
    pub fn download(&self, req: FolderDownload) -> String {
        let label = req
            .folder
            .rsplit('/')
            .find(|s| !s.trim().is_empty())
            .unwrap_or("Whole drive")
            .to_owned();
        let run = self.start(Direction::Down, label, &req.drive);
        let id = run.id.clone();
        self.watch(run.clone(), self.rt.spawn(async move { run.download(req).await }));
        id
    }

    /// A batch task that panics still ends its batch (see `Run::died`).
    fn watch(&self, run: Arc<Run>, task: tokio::task::JoinHandle<()>) {
        self.rt.spawn(async move {
            if task.await.is_err() {
                run.died().await;
            }
        });
    }

    fn start(&self, direction: Direction, label: String, drive: &str) -> Arc<Run> {
        let batches = self.host.batches();
        let id = batches.new_id(direction);
        let batch = Arc::new(Batch::new(&id, direction, label, drive));
        lock(&batches.list).insert(id.clone(), batch.clone());
        let run = Arc::new(Run {
            host: self.host.clone(),
            id,
            batch,
        });
        run.report(true);
        run
    }

    /// Stops a batch after the pieces in flight; what was sent stays, and the
    /// same upload or download again carries on. False: no such batch.
    pub fn stop(&self, id: &str) -> bool {
        match self.host.batches().get(id) {
            Some(b) => {
                b.stop();
                true
            }
            None => false,
        }
    }

    /// Stops a batch and removes what its half-sent files left (pieces in
    /// Discord, `.dvpart` files): of files it is sending, and of files it
    /// stopped or that failed, also after the batch ended. Finished files
    /// stay. False: no such batch.
    pub fn cancel(&self, id: &str) -> bool {
        let Some(batch) = self.host.batches().get(id) else {
            return false;
        };
        batch.cancel();
        if batch.take_cleanup() {
            let run = Arc::new(Run {
                host: self.host.clone(),
                id: id.to_owned(),
                batch,
            });
            self.watch(run.clone(), self.rt.spawn(async move { run.cancel_after_end().await }));
        }
        true
    }

    pub fn batch(&self, id: &str) -> Option<TransferBatch> {
        self.host.batches().get(id).map(|b| lock(&b.row).clone())
    }

    /// A batch's file rows, `count` from `from` (for a window that shows them
    /// when the batch is opened; they aren't all sent as events).
    pub fn items(&self, id: &str, from: usize, count: usize) -> Vec<BatchItem> {
        match self.host.batches().get(id) {
            Some(b) => lock(&b.items).iter().skip(from).take(count).cloned().collect(),
            None => Vec::new(),
        }
    }

    /// Drops a finished batch from the list. False while it runs, or while a
    /// cancel is still throwing its files away.
    pub fn forget(&self, id: &str) -> bool {
        let batches = self.host.batches();
        let mut list = lock(&batches.list);
        match list.get(id) {
            Some(b) if b.is_over() && !b.cleaning.load(Ordering::SeqCst) => {
                list.remove(id);
                // its temp files are nobody's now: a next batch picks them up
                lock(&batches.parts).retain(|_, owner| owner != id);
                true
            }
            _ => false,
        }
    }

    /// Deletes a drive folder with no files left in it, and the folders inside
    /// it, for good (Trash, then out of Trash). Returns how many folders went.
    /// When files arrived in it after the check (the server says what it moved
    /// to Trash), nothing is deleted for good and it comes back from Trash.
    pub async fn remove_empty_folder(&self, drive: &str, path: &str) -> Result<usize, String> {
        let a = self.host.access()?;
        let path = clean_folder(path)?;
        if path.is_empty() {
            return Err("Name a folder, not the whole drive.".into());
        }
        let (library, folders) = tokio::join!(a.api.library(&a.session), a.api.folders(&a.session, drive));
        let (library, folders) = (library.map_err(|e| e.to_string())?, folders.map_err(|e| e.to_string())?);
        if library
            .iter()
            .any(|f| f.server_id.as_deref() == Some(drive) && under(&f.folder, &path))
        {
            return Err("That folder still has files in it.".into());
        }
        let inside: Vec<_> = folders.iter().filter(|f| under(&f.path, &path)).collect();
        let Some(top) = inside.iter().find(|f| f.path.to_lowercase() == path.to_lowercase()) else {
            return Err(FOLDER_GONE.into());
        };
        let trashed = a
            .api
            .trash_folder(&a.session, &top.id)
            .await
            .map_err(|e| e.to_string())?;
        match trashed {
            Some(t) if t.files == 0 => {}
            Some(_) => {
                // files came in after the check: they go back with the folder
                let back = a.api.restore_folders(&a.session, std::slice::from_ref(&top.id)).await;
                return Err(match back {
                    Ok(ids) if ids.contains(&top.id) => "Files were added to that folder meanwhile, so it stays.".into(),
                    Ok(_) => "Files were added to that folder meanwhile. It is in Trash with them: restore it from there."
                        .into(),
                    Err(e) => format!(
                        "Files were added to that folder meanwhile. It is in Trash with them: restore it from there ({e})."
                    ),
                });
            }
            None => return Err(
                "The server didn't say what went to Trash with the folder, so it stays in Trash. Empty it from there."
                    .into(),
            ),
        }
        // the folders inside went to Trash with it, and go for good with it
        // (the server answers with the top folder's id only)
        let gone = a
            .api
            .purge_folders(&a.session, std::slice::from_ref(&top.id))
            .await
            .map_err(|e| format!("{e}. The folder is in Trash: empty it from there."))?;
        if !gone.contains(&top.id) {
            return Err("The folder went to Trash but couldn't be deleted for good. Empty it from there.".into());
        }
        Ok(inside.len())
    }
}

/// `path` is `root` or inside it, case ignored (`""`: the whole drive).
fn under(path: &str, root: &str) -> bool {
    if root.is_empty() {
        return true;
    }
    let (p, r) = (path.to_lowercase(), root.to_lowercase());
    p == r || p.starts_with(&format!("{r}/"))
}

fn files_at_once(asked: Option<u8>) -> usize {
    asked.unwrap_or(2).clamp(1, 4) as usize
}

/// A name as NTFS compares it: each character upper-cased on its own, one
/// for one, by its simple upper case (`ς` and `σ` are the same name, `ß` is
/// not `SS`, `ᾀ` is `ᾈ`). Characters past U+FFFF are left as they are, as
/// NTFS does.
fn ntfs_fold(s: &str) -> String {
    s.chars().map(ntfs_upper).collect()
}

fn ntfs_upper(c: char) -> char {
    let n = u32::from(c);
    if n > 0xFFFF {
        return c;
    }
    let mut up = c.to_uppercase();
    match (up.next(), up.next()) {
        (Some(u), None) if u32::from(u) <= 0xFFFF => u,
        // a full upper case of more than one character: the simple one is
        // the character itself, but for the Greek letters with iota below
        _ => match n {
            0x1F80..=0x1F87 | 0x1F90..=0x1F97 | 0x1FA0..=0x1FA7 => char::from_u32(n + 8).unwrap_or(c),
            0x1FB3 | 0x1FC3 | 0x1FF3 => char::from_u32(n + 9).unwrap_or(c),
            _ => c,
        },
    }
}

/// A local path as one string to compare: `\` between parts, no `\\?\`
/// prefix, case folded as NTFS folds it.
fn local_key(path: &Path) -> String {
    let s = path.to_string_lossy().replace('/', "\\");
    let s = match s.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => s.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(s),
    };
    ntfs_fold(s.trim_end_matches('\\'))
}

/// One place is the other, or inside it.
fn overlaps(a: &str, b: &str) -> bool {
    a == b || a.starts_with(&format!("{b}\\")) || b.starts_with(&format!("{a}\\"))
}

/// A running batch.
struct Run {
    host: Arc<dyn Host>,
    id: String,
    batch: Arc<Batch>,
}

impl Run {
    /// Sends the batch row: at once when `now`, else at most every 250 ms.
    fn report(&self, now: bool) {
        {
            let mut last = lock(&self.batch.last_report);
            let at = Instant::now();
            if !now && last.is_some_and(|t| at.duration_since(t) < PROGRESS_EVERY) {
                return;
            }
            *last = Some(at);
        }
        let row = {
            let items = lock(&self.batch.items);
            let mut row = lock(&self.batch.row);
            let count = |f: fn(&ItemState) -> bool| items.iter().filter(|i| f(&i.state)).count() as u32;
            row.files_total = items.len() as u32;
            row.files_done = count(|s| matches!(s, ItemState::Done));
            row.files_skipped = count(|s| matches!(s, ItemState::Skipped { .. }));
            row.files_failed = count(|s| matches!(s, ItemState::Failed { .. }));
            row.bytes_done = items
                .iter()
                .filter(|i| !matches!(i.state, ItemState::Skipped { .. }))
                .map(|i| i.done)
                .sum();
            if matches!(row.state, BatchState::Running) {
                let speed = lock(&self.batch.meter).rate(Instant::now(), row.bytes_done);
                row.bytes_per_sec = speed;
                let left = row.bytes_total.saturating_sub(row.bytes_done);
                row.eta_secs = (speed > 0).then(|| left.div_ceil(speed));
            } else {
                row.bytes_per_sec = 0;
                row.eta_secs = None;
            }
            row.clone()
        };
        self.host.emit(FolderEvent::Batch(row));
    }

    fn set_state(&self, state: BatchState) {
        lock(&self.batch.row).state = state;
        self.report(true);
    }

    /// Changes one file's row and sends it.
    fn set_item(&self, i: usize, state: ItemState) {
        let item = {
            let mut items = lock(&self.batch.items);
            let Some(item) = items.get_mut(i) else { return };
            if matches!(state, ItemState::Done) {
                item.done = item.size;
            }
            item.state = state;
            item.clone()
        };
        self.host.emit(FolderEvent::Item(item));
        self.report(true);
    }

    /// A file's bytes so far; sent at most every 250 ms (with the batch row).
    fn progress(&self, i: usize, done: u64) {
        let due = lock(&self.batch.last_report).is_none_or(|t| t.elapsed() >= PROGRESS_EVERY);
        let item = {
            let mut items = lock(&self.batch.items);
            let Some(item) = items.get_mut(i) else { return };
            item.done = done.min(item.size);
            item.clone()
        };
        if due {
            self.host.emit(FolderEvent::Item(item));
            self.report(false);
        }
    }

    fn fail(&self, i: usize, message: String) {
        self.set_item(i, ItemState::Failed { message });
    }

    /// The batch couldn't start or go on: the row says why, then the summary.
    async fn give_up(&self, message: impl Into<String>) {
        self.finish(Some(message.into())).await;
    }

    /// This batch writes (or will carry on) the `.dvpart` file `part`: a
    /// cancel removes it, unless a newer batch picks it up meanwhile.
    fn hold_part(&self, part: PathBuf) {
        self.host.batches().own_part(&part, &self.id);
        let mut parts = lock(&self.batch.parts);
        if !parts.contains(&part) {
            parts.push(part);
        }
    }

    /// Done with `part` (it became the file, or isn't needed). True: it was
    /// still this batch's, so it may be removed.
    fn drop_part(&self, part: &Path) -> bool {
        lock(&self.batch.parts).retain(|p| p != part);
        self.host.batches().let_go_of_part(part, &self.id)
    }

    /// The sign-in, for a batch starting now: none while it is ending.
    fn sign_in(&self) -> Result<Access, String> {
        if self.host.batches().is_closed() {
            return Err(SIGNING_OUT.to_owned());
        }
        self.host.access()
    }

    /// The batch's task ended without its end (it panicked): it failed, and
    /// says so once; nothing waits for it anymore.
    async fn died(&self) {
        let b = &self.batch;
        b.cleaning.store(false, Ordering::SeqCst);
        if b.summed_up.load(Ordering::SeqCst) {
            return;
        }
        let state = {
            let mut row = lock(&b.row);
            if !row.state.is_over() {
                row.state = BatchState::Failed {
                    message: "It stopped unexpectedly. Try again.".into(),
                };
            }
            row.state.clone()
        };
        b.summed_up.store(true, Ordering::SeqCst);
        self.report(true);
        self.host.emit(FolderEvent::Summary(self.summary(state)));
    }

    /// Ends the batch: a cancelled one throws its half-sent files away, files
    /// that never started say why, then the row and the summary go out.
    async fn finish(&self, failed: Option<String>) {
        let b = &self.batch;
        let halted = lock(&b.halt).clone();
        let state = {
            // the cancel is read under the row's lock: see `Batch::take_cleanup`
            let mut row = lock(&b.row);
            let state = match (failed.or(halted), b.cancelled(), b.stopping()) {
                (_, true, _) => BatchState::Cancelled,
                (Some(message), _, _) => BatchState::Failed { message },
                (None, _, true) => BatchState::Stopped,
                (None, _, false) => BatchState::Done,
            };
            if matches!(state, BatchState::Cancelled) {
                b.cleaning.store(true, Ordering::SeqCst);
            }
            row.state = state.clone();
            state
        };
        let cancelled = matches!(state, BatchState::Cancelled);
        let state = match cancelled {
            true => self.cancelled_state().await,
            false => state,
        };
        let left = match cancelled {
            true => ItemState::Cancelled,
            false => ItemState::Stopped,
        };
        {
            let mut items = lock(&b.items);
            for item in items.iter_mut() {
                if matches!(item.state, ItemState::Waiting | ItemState::Running)
                    || (matches!(left, ItemState::Cancelled) && matches!(item.state, ItemState::Stopped))
                {
                    item.state = left.clone();
                }
            }
        }
        if cancelled {
            b.cleaning.store(false, Ordering::SeqCst);
        }
        self.report(true);
        self.host.emit(FolderEvent::Summary(self.summary(state)));
        b.summed_up.store(true, Ordering::SeqCst);
    }

    /// Throws the half-sent files away (`clean_up`): the batch is then
    /// cancelled, or it says what couldn't be thrown away.
    async fn cancelled_state(&self) -> BatchState {
        let state = match self.clean_up().await {
            Ok(()) => BatchState::Cancelled,
            Err(why) => BatchState::Failed {
                message: format!("Cancelled, but {why}"),
            },
        };
        lock(&self.batch.row).state = state.clone();
        state
    }

    /// Cancel of a batch that had ended (stopped, failed or done): throws its
    /// half-sent files away; it is then cancelled, with a new summary. A batch
    /// that finished every file stays done.
    async fn cancel_after_end(&self) {
        let b = &self.batch;
        // its own end goes out first (it has no more waits by now; a batch
        // task that died never sends it: don't wait for that for long)
        let until = Instant::now() + END_WAIT;
        while !b.summed_up.load(Ordering::SeqCst) && Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let nothing_left = self.host.batches().held_by(&self.id).is_empty() && lock(&b.parts).is_empty();
        if nothing_left && matches!(lock(&b.row).state, BatchState::Done) {
            b.cleaning.store(false, Ordering::SeqCst);
            return;
        }
        let state = self.cancelled_state().await;
        {
            let mut items = lock(&b.items);
            for item in items.iter_mut() {
                if matches!(item.state, ItemState::Waiting | ItemState::Running | ItemState::Stopped) {
                    item.state = ItemState::Cancelled;
                }
            }
        }
        b.cleaning.store(false, Ordering::SeqCst);
        self.report(true);
        self.host.emit(FolderEvent::Summary(self.summary(state)));
    }

    /// Throws away what this batch's unfinished files left: each half-sent
    /// upload it has (its pieces leave Discord, its progress file goes) and
    /// each `.dvpart` of a download that no newer batch carries on. A file
    /// whose save reached the drive though its answer didn't (the drive lists
    /// it) keeps its pieces: only its progress goes. What can't be done is
    /// said in the error; the files stay as they are, free for a next run.
    async fn clean_up(&self) -> Result<(), String> {
        let batches = self.host.batches();
        let parts = std::mem::take(&mut *lock(&self.batch.parts));
        for part in parts {
            if batches.let_go_of_part(&part, &self.id) {
                let _ = tokio::fs::remove_file(&part).await;
            }
        }
        let held = batches.held_by(&self.id);
        if held.is_empty() {
            return Ok(());
        }
        let release = || {
            for id in &held {
                batches.release(id, &self.id);
            }
        };
        let Some(a) = lock(&self.batch.access).clone() else {
            release();
            return Err(
                "what it sent couldn't be removed (it never had the sign-in). Upload the folder again to finish it."
                    .into(),
            );
        };
        let mut jobs = Vec::new();
        for id in &held {
            jobs.extend(read_job(&a.jobs_dir, id).await);
        }
        let in_drive = match jobs.iter().any(|j| j.posted.is_some()) {
            true => a
                .api
                .library(&a.session)
                .await
                .ok()
                .map(|files| files.into_iter().map(|f| f.manifest.file_id).collect::<HashSet<_>>()),
            false => Some(HashSet::new()),
        };
        let mut unsure = 0;
        for job in &jobs {
            match (&job.posted, &in_drive) {
                // its save went through: the drive's file uses these pieces
                (Some(_), Some(ids)) if ids.contains(&job.file_id) => {
                    upload::forget_job(&a.jobs_dir, &job.file_id).await;
                }
                // can't tell: it stays, and the same upload again finishes it
                (Some(_), None) => unsure += 1,
                _ => {
                    let hook = a
                        .vaults
                        .iter()
                        .find(|v| v.webhook_id == job.webhook_id)
                        .and_then(|v| v.webhook.clone());
                    throw_away(self.host.as_ref(), &a, hook.as_ref(), job).await;
                }
            }
        }
        release();
        match unsure {
            0 => Ok(()),
            n => Err(format!(
                "{n} uploaded file(s) stay: the drive's list couldn't be read to check whether they were saved. Upload the folder again to finish them."
            )),
        }
    }

    fn summary(&self, state: BatchState) -> BatchSummary {
        let b = &self.batch;
        let row = lock(&b.row).clone();
        let items = lock(&b.items).clone();
        BatchSummary {
            batch: row.id.clone(),
            direction: row.direction,
            label: row.label.clone(),
            state,
            files_total: row.files_total,
            files_done: row.files_done,
            files_skipped: row.files_skipped,
            failed: items
                .iter()
                .filter_map(|i| match &i.state {
                    ItemState::Failed { message } => Some(FailedFile {
                        path: i.path.clone(),
                        message: message.clone(),
                    }),
                    _ => None,
                })
                .collect(),
            left_out: lock(&b.left_out).clone(),
            bytes_done: row.bytes_done,
            secs: b.started.elapsed().as_secs(),
            local_root: lock(&b.local_root).clone(),
        }
    }

    /// The drive and this account's way to post into it.
    fn drive_of(&self, a: &Access, drive: &str) -> Result<Server, String> {
        a.servers
            .iter()
            .find(|s| s.id == drive)
            .cloned()
            .ok_or_else(|| NOT_IN_DRIVE.to_owned())
    }

    // ------------------------------------------------------------ upload

    async fn upload(self: Arc<Self>, req: FolderUpload) {
        let places = req.paths.iter().map(|p| local_key(p)).collect();
        if !self.host.batches().take_places(&self.id, places) {
            return self
                .give_up("That folder is already uploading into this drive. Wait for it, or stop it first.")
                .await;
        }
        let access = match self.sign_in() {
            Ok(a) => a,
            Err(m) => return self.give_up(m).await,
        };
        *lock(&self.batch.access) = Some(access.clone());
        let server = match self.drive_of(&access, &req.drive) {
            Ok(s) => s,
            Err(m) => return self.give_up(m).await,
        };
        let vault = vault_for_guild(&access.vaults, &server.guild_id).cloned();
        let Some((vault, hook)) = vault.and_then(|v| v.webhook.clone().map(|h| (v, h))) else {
            return self
                .give_up(format!(
                    "You can download from {}, but not upload: you have no vault channel there.",
                    server.name
                ))
                .await;
        };
        // the server's path limit counts the drive folder it goes into
        // by id, or by path (the folder's id is looked up)
        let by_path = match clean_folder(&req.folder) {
            Ok(p) => p,
            Err(e) => return self.give_up(e).await,
        };
        let (parent_id, base) = match (&req.parent_id, by_path.is_empty()) {
            (None, true) => (None, String::new()),
            (want, _) => match access.api.folders(&access.session, &server.id).await {
                Ok(list) => match list.into_iter().find(|f| match want {
                    Some(id) => &f.id == id,
                    // the drive's own spelling, whatever the case asked for
                    None => f.path.to_lowercase() == by_path.to_lowercase(),
                }) {
                    Some(f) => (Some(f.id), f.path),
                    None => return self.give_up(FOLDER_GONE).await,
                },
                Err(e) => return self.give_up(format!("Couldn't read the drive: {e}")).await,
            },
        };

        let paths = req.paths.clone();
        let walk = match tokio::task::spawn_blocking(move || tree::walk_into(&paths, &base)).await {
            Ok(w) => w,
            Err(e) => return self.give_up(format!("Couldn't read the folder: {e}")).await,
        };
        *lock(&self.batch.left_out) = walk
            .skipped
            .iter()
            .map(|s| LeftOut {
                path: s.rel.clone(),
                reason: s.reason.clone(),
            })
            .collect();
        if walk.files.is_empty() && walk.empty_folders.is_empty() {
            return self
                .give_up("Nothing to upload: everything in it was left out (see why in the list).")
                .await;
        }
        if self.batch.stopping() {
            return self.finish(None).await;
        }

        self.set_state(BatchState::Planning);
        let all: Vec<BatchFile> = walk
            .files
            .iter()
            .map(|f| BatchFile {
                path: f.rel.clone(),
                size: f.size,
            })
            .collect();
        let mut parts: Vec<&[BatchFile]> = all.chunks(BATCH_FILES_PER_REQUEST).collect();
        if parts.is_empty() {
            parts.push(&[]);
        }
        let mut plan: Vec<PlannedFile> = Vec::new();
        for (n, part) in parts.into_iter().enumerate() {
            // empty folders go with the first part
            let empty: &[String] = if n == 0 { &walk.empty_folders } else { &[] };
            let planned = access
                .api
                .plan_upload(&access.session, &server.id, parent_id.as_deref(), part, empty)
                .await;
            match planned {
                Ok(p) => plan.extend(p.files),
                Err(e) => return self.give_up(plan_problem(e)).await,
            }
        }

        let (placed, missing) = tree::match_plan(&walk.files, &plan, req.skip_existing);
        let mut items: Vec<BatchItem> = walk
            .files
            .iter()
            .enumerate()
            .map(|(i, f)| BatchItem {
                batch: self.id.clone(),
                index: i as u32 + 1,
                path: f.rel.clone(),
                size: f.size,
                done: 0,
                state: ItemState::Waiting,
            })
            .collect();
        for i in missing {
            items[i].state = ItemState::Failed {
                message: "The server didn't say where it goes. Upload the folder again.".into(),
            };
        }
        let mut queue = VecDeque::new();
        let mut bytes_total = 0;
        for p in placed {
            if p.skip {
                let at = if p.plan.folder.is_empty() {
                    "the drive".to_owned()
                } else {
                    p.plan.folder.clone()
                };
                items[p.file].state = ItemState::Skipped {
                    reason: format!("Already in {at} (same name and size)"),
                };
                continue;
            }
            let f = &walk.files[p.file];
            bytes_total += f.size;
            queue.push_back(UpFile {
                item: p.file,
                path: f.path.clone(),
                size: f.size,
                name: p.plan.name,
                folder: p.plan.folder,
            });
        }
        *lock(&self.batch.items) = items;
        lock(&self.batch.row).bytes_total = bytes_total;
        self.set_state(BatchState::Running);

        let saved: Vec<UploadJob> = upload::saved_jobs(&access.jobs_dir).await;
        let up = Arc::new(Uploads {
            run: self.clone(),
            access,
            vault,
            hook,
            queue: Mutex::new(queue),
            saved: Mutex::new(saved),
        });
        let mut set = JoinSet::new();
        for _ in 0..files_at_once(req.files_at_once) {
            let up = up.clone();
            set.spawn(async move { up.pump().await });
        }
        while set.join_next().await.is_some() {}

        let added = lock(&self.batch.items)
            .iter()
            .any(|i| matches!(i.state, ItemState::Done));
        if added {
            self.host.changed(&req.drive);
        }
        self.finish(None).await;
    }

    // ------------------------------------------------------------ download

    async fn download(self: Arc<Self>, req: FolderDownload) {
        let a = match self.sign_in() {
            Ok(a) => a,
            Err(m) => return self.give_up(m).await,
        };
        let server = match self.drive_of(&a, &req.drive) {
            Ok(s) => s,
            Err(m) => return self.give_up(m).await,
        };
        let (library, folders) = tokio::join!(a.api.library(&a.session), a.api.folders(&a.session, &server.id));
        let (library, folders) = match (library, folders) {
            (Ok(l), Ok(f)) => (l, f),
            (Err(e), _) | (_, Err(e)) => return self.give_up(format!("Couldn't read the drive: {e}")).await,
        };
        let root = match &req.folder_id {
            Some(id) => match folders.iter().find(|f| &f.id == id) {
                Some(f) => f.path.clone(),
                None => return self.give_up(FOLDER_GONE).await,
            },
            None => match clean_folder(&req.folder) {
                // the drive's own spelling, whatever the case asked for
                Ok(p) => folders
                    .iter()
                    .find(|f| f.path.to_lowercase() == p.to_lowercase())
                    .map(|f| f.path.clone())
                    .unwrap_or(p),
                Err(m) => return self.give_up(m).await,
            },
        };
        let files: Vec<LibraryFile> = library
            .into_iter()
            .filter(|f| f.server_id.as_deref() == Some(server.id.as_str()) && under(&f.folder, &root))
            .collect();
        let folder_paths: Vec<String> = folders
            .iter()
            .filter(|f| under(&f.path, &root))
            .map(|f| f.path.clone())
            .collect();
        if !root.is_empty() && folder_paths.is_empty() && files.is_empty() {
            return self.give_up(FOLDER_GONE).await;
        }
        let remote: Vec<tree::RemoteFile> = files
            .iter()
            .map(|f| tree::RemoteFile {
                id: f.manifest.file_id.clone(),
                folder: f.folder.clone(),
                title: f.manifest.title.clone(),
                added: f.added_at.clone(),
            })
            .collect();
        let layout = tree::layout(&root, &folder_paths, &remote);
        let top_name = match root.rsplit('/').next() {
            Some(last) if !last.is_empty() => last.to_owned(),
            _ => server.name.clone(),
        };
        let top_local = tree::safe_name(&top_name);
        let top = req.dest.join(&top_local);
        *lock(&self.batch.local_root) = Some(tree::shown(&top));
        lock(&self.batch.row).label = top_name;
        // two downloads writing into one folder would pick the same names
        if !self.host.batches().take_places(&self.id, vec![local_key(&top)]) {
            return self
                .give_up(format!(
                    "Another download is writing into {}. Wait for it, or stop it first.",
                    tree::shown(&top)
                ))
                .await;
        }

        // the folders first, empty ones too
        let dirs: Vec<PathBuf> = std::iter::once(top.clone())
            .chain(layout.folders.iter().map(|parts| join(&top, parts)))
            .collect();
        let made = tokio::task::spawn_blocking(move || {
            for d in dirs {
                std::fs::create_dir_all(tree::long_path(&d)).map_err(|e| format!("{}: {e}", tree::shown(&d)))?;
            }
            Ok::<(), String>(())
        })
        .await;
        match made {
            Ok(Ok(())) => {}
            Ok(Err(m)) => return self.give_up(format!("Couldn't make the folder {m}")).await,
            Err(e) => return self.give_up(format!("Couldn't make the folders: {e}")).await,
        }

        // in tree order, as Explorer lists it
        let mut order: Vec<(&Vec<String>, &LibraryFile)> = files
            .iter()
            .filter_map(|f| layout.files.get(&f.manifest.file_id).map(|p| (p, f)))
            .collect();
        order.sort_by_cached_key(|(parts, _)| fold_parts(parts));
        // the names, picked off the async threads (each looks at the disk)
        let asked: Vec<(PathBuf, u64)> = order
            .iter()
            .map(|(parts, f)| (join(&top, parts), f.manifest.size))
            .collect();
        let taken = Arc::new(Mutex::new(Taken::default()));
        let picked = {
            let taken = taken.clone();
            tokio::task::spawn_blocking(move || {
                let mut taken = lock(&taken);
                asked
                    .into_iter()
                    .map(|(wanted, size)| pick_local(&wanted, size, &mut taken))
                    .collect::<Vec<_>>()
            })
            .await
        };
        let picked = match picked {
            Ok(p) => p,
            Err(e) => return self.give_up(format!("Couldn't pick the local names: {e}")).await,
        };
        let mut items = Vec::new();
        let mut queue = VecDeque::new();
        let mut bytes_total = 0;
        for (i, ((parts, f), picked)) in order.into_iter().zip(picked).enumerate() {
            let size = f.manifest.size;
            let wanted = join(&top, parts);
            let state = match picked {
                Ok(local) => {
                    // its `.dvpart` is this batch's now (an older stopped one leaves it be)
                    self.hold_part(part_path(&local.path));
                    bytes_total += size;
                    queue.push_back(DownFile {
                        item: i,
                        file: f.clone(),
                        wanted,
                        dest: local.path,
                        check: local.same_size,
                    });
                    ItemState::Waiting
                }
                Err(message) => ItemState::Failed { message },
            };
            items.push(BatchItem {
                batch: self.id.clone(),
                index: i as u32 + 1,
                path: format!("{top_local}/{}", parts.join("/")),
                size,
                done: 0,
                state,
            });
        }
        *lock(&self.batch.items) = items;
        lock(&self.batch.row).bytes_total = bytes_total;
        if self.batch.stopping() {
            return self.finish(None).await;
        }
        self.set_state(BatchState::Running);

        let engine = DownloadEngine::new(a.pieces_at_once);
        let down = Arc::new(Downloads {
            run: self.clone(),
            access: a,
            engine,
            queue: Mutex::new(queue),
            taken,
        });
        let mut set = JoinSet::new();
        for _ in 0..files_at_once(req.files_at_once) {
            let down = down.clone();
            set.spawn(async move { down.pump().await });
        }
        while set.join_next().await.is_some() {}
        self.finish(None).await;
    }
}

fn join(top: &Path, parts: &[String]) -> PathBuf {
    let mut p = top.to_owned();
    for part in parts {
        p.push(part);
    }
    p
}

fn fold_parts(parts: &[String]) -> Vec<String> {
    parts.iter().map(|p| p.to_lowercase()).collect()
}

/// Where a file being downloaded to `dest` is written until it is whole.
pub fn part_path(dest: &Path) -> PathBuf {
    let mut name = dest.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(PART_SUFFIX);
    dest.with_file_name(name)
}

/// Moves the whole file `part` to `dest`, never over a file that is there.
/// False: something has that name. Blocking.
fn move_without_replacing(part: &Path, dest: &Path) -> std::io::Result<bool> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
        let wide = |p: &Path| -> Vec<u16> { p.as_os_str().encode_wide().chain(std::iter::once(0)).collect() };
        let (from, to) = (wide(&tree::long_path(part)), wide(&tree::long_path(dest)));
        // no MOVEFILE_REPLACE_EXISTING: a file (or folder) there makes it fail
        // SAFETY: both are NUL-terminated UTF-16 strings that live past the call
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } != 0 {
            return Ok(true);
        }
        let e = std::io::Error::last_os_error();
        // ERROR_FILE_EXISTS, ERROR_ALREADY_EXISTS, ERROR_ACCESS_DENIED (a folder there)
        match e.raw_os_error() {
            Some(80 | 183) => Ok(false),
            Some(5) if std::fs::symlink_metadata(tree::long_path(dest)).is_ok() => Ok(false),
            _ => Err(e),
        }
    }
    #[cfg(not(windows))]
    {
        match std::fs::hard_link(part, dest) {
            Ok(()) => std::fs::remove_file(part).map(|()| true),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(false),
            Err(e) => Err(e),
        }
    }
}

/// The local names (and temp files) a download batch has handed out, as
/// NTFS compares them: no two files of a batch ever get the same file.
#[derive(Default)]
struct Taken(HashSet<String>);

impl Taken {
    fn has(&self, path: &Path) -> bool {
        self.0.contains(&local_key(path))
    }

    fn add(&mut self, path: &Path) {
        self.0.insert(local_key(path));
    }
}

/// A local name picked for a download.
#[derive(Debug, PartialEq, Eq)]
struct Local {
    /// Ready to open (`\\?\` when long).
    path: PathBuf,
    /// A file of that name and size is there already: the same file, or
    /// another one (`same_content` tells).
    same_size: bool,
}

/// Where a downloaded file goes: `wanted`, or when that name is handed out
/// already in this batch, or something else has it (another size, a folder),
/// `name (2).ext` and on. Its `.dvpart` must be free too. The name is handed
/// out in `taken`. Never a name with another file already there, except one
/// of the same size (for `same_content` to check).
fn pick_local(wanted: &Path, size: u64, taken: &mut Taken) -> Result<Local, String> {
    pick_within(wanted, size, taken, NAME_TRIES)
}

fn pick_within(wanted: &Path, size: u64, taken: &mut Taken, tries: u32) -> Result<Local, String> {
    let name = wanted.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_owned();
    let (stem, ext) = match name.rfind('.') {
        Some(0) | None => (name.as_str(), ""),
        Some(i) => (&name[..i], &name[i..]),
    };
    for n in 1..=tries {
        let candidate = if n == 1 {
            wanted.to_owned()
        } else {
            wanted.with_file_name(format!("{stem} ({n}){ext}"))
        };
        let part = part_path(&candidate);
        if taken.has(&candidate) || taken.has(&part) {
            continue;
        }
        // a temp file in the way that isn't a file (a folder): not this name
        match std::fs::symlink_metadata(tree::long_path(&part)) {
            Ok(m) if !m.is_file() => continue,
            Err(e) if e.kind() != ErrorKind::NotFound => continue,
            _ => {}
        }
        let path = tree::long_path(&candidate);
        let same_size = match std::fs::metadata(&path) {
            Ok(m) if m.is_file() && m.len() == size => true,
            Ok(_) => continue,
            Err(e) if e.kind() == ErrorKind::NotFound => false,
            // can't tell what is there: not this name
            Err(_) => continue,
        };
        taken.add(&candidate);
        taken.add(&part);
        return Ok(Local { path, same_size });
    }
    Err(format!(
        "No free name for it in its folder: {} and {} more names like it are taken.",
        tree::shown(wanted),
        tries.saturating_sub(1)
    ))
}

/// The file at `path` is the drive's file `m`: every piece's SHA-256 matches
/// the manifest, and the whole file's too when the manifest has it.
/// Blocking: run it off the async threads.
fn same_content(path: &Path, m: &Manifest) -> bool {
    use std::io::Read;
    if m.check().is_err() {
        return false;
    }
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    if file.metadata().map(|x| x.len()).ok() != Some(m.size) {
        return false;
    }
    let mut whole = FileHasher::new();
    let mut buf = Vec::new();
    for (i, chunk) in m.chunks.iter().enumerate() {
        let start = i as u64 * m.chunk_size;
        let len = m.chunk_size.min(m.size.saturating_sub(start));
        buf.resize(len as usize, 0);
        if file.read_exact(&mut buf).is_err() || sha256_hex(&buf) != chunk.chunk_sha256 {
            return false;
        }
        whole.update(&buf);
    }
    !m.has_file_hash() || whole.finish_hex() == m.file_sha256
}

fn plan_problem(e: ApiError) -> String {
    match e {
        ApiError::NotFound(_) => "This DiscVault server can't take folders yet.".into(),
        ApiError::NoVault => "You can't upload into this drive: connect a vault channel in it first.".into(),
        e => format!("Couldn't start the folder upload: {e}"),
    }
}

/// Every message a half-sent file has in Discord, as one entry of a delete
/// list (`None`: it has none).
pub fn pending_delete(job: &UploadJob) -> Option<PendingDelete> {
    let mut ids: Vec<String> = job.done.values().map(|p| p.message_id.clone()).collect();
    ids.extend(job.posted.as_ref().map(|p| p.message_id.clone()));
    (!ids.is_empty()).then(|| PendingDelete {
        file_id: job.file_id.clone(),
        title: job.title.clone(),
        webhook_id: job.webhook_id.clone(),
        total: ids.len(),
        message_ids: ids,
        parked: false,
    })
}

/// A half-sent file's saved progress, as it is on disk now.
async fn read_job(jobs_dir: &Path, file_id: &str) -> Option<UploadJob> {
    let text = tokio::fs::read_to_string(jobs_dir.join(format!("{file_id}.json")))
        .await
        .ok()?;
    serde_json::from_str(&text).ok()
}

/// Throws a half-sent file away. Its messages first go on the host's saved
/// delete list (of the sign-in in `a`), then its progress file goes, then the
/// messages leave Discord through `hook`; the list is told which went, and
/// keeps the rest for later. A crash anywhere in between loses none of them.
async fn throw_away(host: &dyn Host, a: &Access, hook: Option<&WebhookUrl>, job: &UploadJob) {
    let Some(pending) = pending_delete(job) else {
        upload::forget_job(&a.jobs_dir, &job.file_id).await;
        return;
    };
    let listed = host.list_deletes(a, pending.clone()).await;
    upload::forget_job(&a.jobs_dir, &job.file_id).await;
    let mut gone = Vec::new();
    for id in &pending.message_ids {
        let ok = match hook {
            Some(h) => a.hooks.delete_message(h, id).await.is_ok(),
            None => false,
        };
        if ok {
            gone.push(id.clone());
        }
    }
    let left = pending.message_ids.len() - gone.len();
    if listed {
        if !gone.is_empty() {
            host.deleted(a, &job.file_id, gone).await;
        }
    } else if left > 0 {
        tracing::warn!("{left} pieces of {} stay in Discord", job.file_id);
    }
}

// ------------------------------------------------------------ one file up

struct UpFile {
    item: usize,
    path: PathBuf,
    size: u64,
    /// Its title, as the plan gave it.
    name: String,
    /// Its folder in the drive.
    folder: String,
}

struct Uploads {
    run: Arc<Run>,
    access: Access,
    vault: VaultInfo,
    hook: WebhookUrl,
    queue: Mutex<VecDeque<UpFile>>,
    /// Half-sent files from earlier runs, to carry on with.
    saved: Mutex<Vec<UploadJob>>,
}

impl Uploads {
    async fn pump(&self) {
        loop {
            if self.run.batch.stopping() {
                return;
            }
            let Some(f) = lock(&self.queue).pop_front() else { return };
            self.one(f).await;
        }
    }

    fn engine(&self, folder: &str) -> UploadEngine {
        let a = &self.access;
        let e = UploadEngine::new(
            a.hooks.clone(),
            self.hook.clone(),
            &self.vault.guild_id,
            &self.vault.channel_id,
            &a.jobs_dir,
            a.pieces_at_once,
        )
        .for_owner(a.user_id.clone())
        .with_folder(folder);
        match a.piece_size {
            Some(n) => e.with_piece_size(n),
            None => e,
        }
    }

    /// The saved progress of this file from an earlier run, if it matches and
    /// no other batch has it: this batch takes it, as it is on disk now.
    async fn take_saved(&self, f: &UpFile) -> Option<UploadJob> {
        let id = {
            let mut saved = lock(&self.saved);
            let at = saved.iter().position(|j| {
                j.path == f.path
                    && j.size == f.size
                    && j.folder == f.folder
                    && j.guild_id == self.vault.guild_id
                    && j.webhook_id == self.hook.id()
                    && j.owner == self.access.user_id
            })?;
            saved.remove(at).file_id
        };
        let batches = self.run.host.batches();
        if !batches.claim(&id, &self.run.id) {
            return None;
        }
        // thrown away meanwhile (a cancel of the batch that had it): start anew
        let job = read_job(&self.access.jobs_dir, &id).await;
        if job.is_none() {
            batches.release(&id, &self.run.id);
        }
        job
    }

    async fn one(&self, f: UpFile) {
        let run = &self.run;
        let batches = run.host.batches();
        run.set_item(f.item, ItemState::Running);
        let engine = self.engine(&f.folder);
        let mut resumed = self.take_saved(&f).await;
        loop {
            let carried_on = resumed.is_some();
            let mut job = match resumed.take() {
                Some(j) => j,
                None => match engine.prepare(&f.path).await {
                    Ok(j) => {
                        batches.claim(&j.file_id, &run.id);
                        j
                    }
                    Err(e) => return run.fail(f.item, format!("Couldn't read it: {e}")),
                },
            };
            job.title = f.name.clone();
            let progress = |p: upload::Progress| run.progress(f.item, p.bytes_done);
            let result = engine.run(&mut job, &run.batch.pause, &progress).await;
            if run.batch.cancelled() {
                self.drop_job(&job).await;
                return run.set_item(f.item, ItemState::Cancelled);
            }
            let up = match result {
                Ok(up) => up,
                // it stays this batch's: a cancel later throws it away
                Err(UploadError::Paused) => return run.set_item(f.item, ItemState::Stopped),
                // the file changed since the earlier run: start it over once
                Err(UploadError::FileChanged | UploadError::VaultChanged) if carried_on => {
                    self.drop_job(&job).await;
                    continue;
                }
                Err(UploadError::FileChanged) => {
                    self.drop_job(&job).await;
                    return run.fail(
                        f.item,
                        "It changed while it was uploading. Upload the folder again to send it.".into(),
                    );
                }
                Err(UploadError::VaultChanged) => {
                    self.drop_job(&job).await;
                    return run.fail(
                        f.item,
                        "The vault channel changed during the upload. Upload the folder again.".into(),
                    );
                }
                // what was sent stays: the next run carries on from there
                Err(e) => return run.fail(f.item, format!("{e}")),
            };
            let a = &self.access;
            let saved = a
                .api
                .save_file_to(
                    &a.session,
                    &up.manifest,
                    Some(&up.manifest_message_id),
                    Some(&self.vault.guild_id),
                    &f.folder,
                )
                .await;
            return match saved {
                Ok(()) => {
                    upload::forget_job(&a.jobs_dir, &job.file_id).await;
                    batches.release(&job.file_id, &run.id);
                    run.set_item(f.item, ItemState::Done);
                }
                Err(ApiError::Forbidden(m)) => {
                    self.drop_job(&job).await;
                    run.batch.halt(format!("{m} What reached Discord is being removed."));
                    run.fail(f.item, "You're no longer in this drive.".into());
                }
                Err(ApiError::SignedOut) => {
                    run.batch.halt(ApiError::SignedOut.to_string());
                    run.fail(f.item, ApiError::SignedOut.to_string());
                }
                Err(ApiError::Conflict(_)) => {
                    self.drop_job(&job).await;
                    run.fail(
                        f.item,
                        "The drive already has a file with this id. Upload the folder again to send it anew.".into(),
                    );
                }
                // it's in Discord: the next run only saves it
                Err(e) => run.fail(
                    f.item,
                    format!("Uploaded, but couldn't add it to the drive: {e} Upload the folder again to finish it."),
                ),
            };
        }
    }

    /// Throws a half-sent file of this batch away (see `throw_away`).
    async fn drop_job(&self, job: &UploadJob) {
        throw_away(self.run.host.as_ref(), &self.access, Some(&self.hook), job).await;
        self.run.host.batches().release(&job.file_id, &self.run.id);
    }
}

// ------------------------------------------------------------ one file down

struct DownFile {
    item: usize,
    file: LibraryFile,
    /// Its place in the laid-out tree (before any `(2)`).
    wanted: PathBuf,
    dest: PathBuf,
    /// A file of that name and size is at `dest` already: compare first.
    check: bool,
}

struct Downloads {
    run: Arc<Run>,
    access: Access,
    engine: DownloadEngine,
    queue: Mutex<VecDeque<DownFile>>,
    /// The local names this batch handed out (locked off the async threads).
    taken: Arc<Mutex<Taken>>,
}

/// Links from the server for pieces this account's vaults didn't post. Signed
/// out, or out of the drive: every file would fail the same way, so the batch
/// stops, once.
struct ServerPieceLinks {
    api: Arc<ApiClient>,
    session: Session,
    batch: Arc<Batch>,
}

impl Links for ServerPieceLinks {
    fn link(&self, file_id: String, index: u32, _message_id: String) -> LinkFuture<'_> {
        Box::pin(async move {
            match self.api.piece_link(&self.session, &file_id, index).await {
                Ok(url) => Ok(url),
                Err(e) => {
                    match &e {
                        ApiError::SignedOut => self.batch.halt(e.to_string()),
                        ApiError::Forbidden(_) => self.batch.halt(NOT_IN_DRIVE.to_owned()),
                        _ => {}
                    }
                    Err(DownloadError::NoLink {
                        index,
                        reason: e.to_string(),
                    })
                }
            }
        })
    }
}

impl Downloads {
    async fn pump(&self) {
        loop {
            if self.run.batch.stopping() {
                return;
            }
            let Some(f) = lock(&self.queue).pop_front() else { return };
            self.one(f).await;
        }
    }

    /// Another local name for `f` (its name is taken after all): the next
    /// free `(n)`, its `.dvpart` this batch's. Returns the name it had.
    async fn pick_again(&self, f: &mut DownFile) -> Result<PathBuf, String> {
        let (taken, wanted, size) = (self.taken.clone(), f.wanted.clone(), f.file.manifest.size);
        let local = tokio::task::spawn_blocking(move || pick_local(&wanted, size, &mut lock(&taken)))
            .await
            .map_err(|e| e.to_string())??;
        self.run.hold_part(part_path(&local.path));
        f.check = local.same_size;
        Ok(std::mem::replace(&mut f.dest, local.path))
    }

    async fn one(&self, mut f: DownFile) {
        let (run, a) = (&self.run, &self.access);
        run.set_item(f.item, ItemState::Running);
        // a file of that name and size is here: the same file stays as it is;
        // another one stays too, and this one goes beside it
        while f.check {
            let (path, manifest) = (f.dest.clone(), f.file.manifest.clone());
            let same = tokio::task::spawn_blocking(move || same_content(&path, &manifest))
                .await
                .unwrap_or(false);
            if same {
                run.drop_part(&part_path(&f.dest));
                {
                    let mut row = lock(&run.batch.row);
                    row.bytes_total = row.bytes_total.saturating_sub(f.file.manifest.size);
                }
                return run.set_item(
                    f.item,
                    ItemState::Skipped {
                        reason: "Already on this PC (same name and content)".into(),
                    },
                );
            }
            match self.pick_again(&mut f).await {
                Ok(old) => {
                    run.drop_part(&part_path(&old));
                }
                Err(m) => return run.fail(f.item, m),
            }
        }
        // pieces one of this account's vaults posted come straight from
        // Discord; the rest (other members', the website's) through the server
        let links: Arc<dyn Links> = match direct_webhook(&f.file, &a.vaults) {
            Some(hook) => Arc::new(WebhookLinks {
                client: a.hooks.clone(),
                hook: hook.clone(),
            }),
            None => Arc::new(ServerPieceLinks {
                api: a.api.clone(),
                session: a.session.clone(),
                batch: run.batch.clone(),
            }),
        };
        // this batch holds it (see `Run::hold_part`): a cancel removes it,
        // unless a newer batch picked it to carry on
        let part = part_path(&f.dest);
        let progress = |p: vault_core::download::Progress| run.progress(f.item, p.bytes_done);
        let result = self
            .engine
            .fetch(&f.file.manifest, links, &part, &run.batch.pause, &progress)
            .await;
        match result {
            Ok(()) => {
                // whole: it takes its name, but never over a file that came
                // there meanwhile (that one stays; this one goes beside it)
                loop {
                    let (from, to) = (part.clone(), f.dest.clone());
                    let moved = tokio::task::spawn_blocking(move || move_without_replacing(&from, &to))
                        .await
                        .unwrap_or_else(|e| Err(std::io::Error::other(e)));
                    match moved {
                        Ok(true) => break,
                        Ok(false) => match self.pick_again(&mut f).await {
                            // the temp file keeps its name till it moves
                            Ok(old) if part_path(&old) != part => {
                                run.drop_part(&part_path(&old));
                            }
                            Ok(_) => {}
                            Err(m) => return run.fail(f.item, m),
                        },
                        Err(e) => {
                            return run.fail(f.item, format!("Couldn't name it {}: {e}", tree::shown(&f.dest)));
                        }
                    }
                }
                run.drop_part(&part);
                run.drop_part(&part_path(&f.dest));
                run.set_item(f.item, ItemState::Done)
            }
            Err(_) if run.batch.cancelled() => {
                if run.drop_part(&part) {
                    let _ = tokio::fs::remove_file(&part).await;
                }
                run.set_item(f.item, ItemState::Cancelled);
            }
            // stopped; or signed out or out of the drive, which the batch says, once
            Err(e)
                if e == DownloadError::Paused || (run.batch.halted() && matches!(e, DownloadError::NoLink { .. })) =>
            {
                run.set_item(f.item, ItemState::Stopped);
            }
            // the checked pieces stay in `.dvpart`: the next run carries on
            Err(e) => run.fail(f.item, format!("{e}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vault_core::ChunkMeta;

    #[test]
    fn paths_under_a_folder_ignore_case() {
        assert!(under("The Series/Book 1", "the series"));
        assert!(under("The Series", "THE SERIES"));
        assert!(!under("The Series 2", "The Series"));
        assert!(under("anything", ""));
    }

    #[test]
    fn speed_waits_a_second_then_follows_the_bytes() {
        let mut m = Meter::default();
        let t = Instant::now();
        assert_eq!(m.rate(t, 0), 0);
        assert_eq!(m.rate(t + Duration::from_millis(500), 500), 0);
        assert_eq!(m.rate(t + Duration::from_secs(2), 2000), 1000);
        // older samples drop out of the window
        assert_eq!(m.rate(t + Duration::from_secs(30), 32_000), 1071);
    }

    fn pick(wanted: &Path, size: u64, taken: &mut Taken) -> (PathBuf, bool) {
        let l = pick_local(wanted, size, taken).unwrap();
        (l.path, l.same_size)
    }

    #[test]
    fn a_local_name_already_taken_by_another_file_moves_aside() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("Act 1.mp4");
        assert_eq!(pick(&dest, 3, &mut Taken::default()), (dest.clone(), false));
        std::fs::write(&dest, b"abc").unwrap();
        assert_eq!(pick(&dest, 3, &mut Taken::default()), (dest.clone(), true));
        let other = dir.path().join("Act 1 (2).mp4");
        assert_eq!(pick(&dest, 5, &mut Taken::default()), (other.clone(), false));
        std::fs::write(&other, b"12345").unwrap();
        assert_eq!(pick(&dest, 5, &mut Taken::default()), (other, true));
    }

    #[test]
    fn two_drive_files_never_get_the_same_local_name() {
        let dir = tempfile::tempdir().unwrap();
        // a different "a.txt" is on this PC already
        std::fs::write(dir.path().join("a.txt"), b"abc").unwrap();
        let mut taken = Taken::default();
        // the drive's "a.txt" moves aside to "a (2).txt"…
        let first = pick(&dir.path().join("a.txt"), 5, &mut taken);
        assert_eq!(first, (dir.path().join("a (2).txt"), false));
        // …so the drive's own "a (2).txt" (any case) can't have that name too
        let second = pick(&dir.path().join("A (2).TXT"), 5, &mut taken);
        assert_eq!(second, (dir.path().join("A (2) (2).TXT"), false));
        // NTFS folds ς and σ to the same letter: one name
        let sigma = pick(&dir.path().join("σ.txt"), 1, &mut taken);
        assert_eq!(sigma, (dir.path().join("σ.txt"), false));
        let final_sigma = pick(&dir.path().join("ς.txt"), 1, &mut taken);
        assert_eq!(final_sigma, (dir.path().join("ς (2).txt"), false));
    }

    #[test]
    fn a_temp_file_never_lands_on_another_files_name() {
        let dir = tempfile::tempdir().unwrap();
        let mut taken = Taken::default();
        assert_eq!(
            pick(&dir.path().join("x.bin"), 1, &mut taken).0,
            dir.path().join("x.bin")
        );
        // "x.bin.dvpart" is x.bin's temp file
        assert_eq!(
            pick(&dir.path().join("x.bin.dvpart"), 1, &mut taken).0,
            dir.path().join("x.bin (2).dvpart")
        );

        let mut taken = Taken::default();
        assert_eq!(
            pick(&dir.path().join("y.bin.dvpart"), 1, &mut taken).0,
            dir.path().join("y.bin.dvpart")
        );
        // y.bin's temp file would be the file above
        assert_eq!(
            pick(&dir.path().join("y.bin"), 1, &mut taken).0,
            dir.path().join("y (2).bin")
        );

        // a folder where the temp file goes
        std::fs::create_dir_all(dir.path().join("z.bin.dvpart")).unwrap();
        assert_eq!(
            pick(&dir.path().join("z.bin"), 1, &mut Taken::default()).0,
            dir.path().join("z (2).bin")
        );
    }

    #[test]
    fn past_the_last_try_no_taken_name_comes_back() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["a.txt", "a (2).txt", "a (3).txt"] {
            std::fs::write(dir.path().join(name), b"other").unwrap();
        }
        let wanted = dir.path().join("a.txt");
        let e = pick_within(&wanted, 1, &mut Taken::default(), 3).unwrap_err();
        assert!(e.contains("No free name"), "{e}");
        assert_eq!(
            pick_within(&wanted, 1, &mut Taken::default(), 4).unwrap().path,
            dir.path().join("a (4).txt")
        );
    }

    #[test]
    fn a_user_part_file_is_not_a_temp_file() {
        let dest = Path::new("C:/Downloads/Holiday.mp4");
        assert_eq!(part_path(dest), Path::new("C:/Downloads/Holiday.mp4.dvpart"));
        assert_ne!(part_path(dest), DownloadEngine::part_path(dest));
    }

    #[test]
    fn names_fold_as_ntfs_folds_them() {
        assert_eq!(ntfs_fold("Act ς σ"), ntfs_fold("ACT Σ Σ"));
        // one for one only: ß stays, it doesn't become SS
        assert_ne!(ntfs_fold("straße"), ntfs_fold("STRASSE"));
        // by the simple upper case: a letter with iota below is its capital
        assert_eq!(ntfs_fold("\u{1F80}"), ntfs_fold("\u{1F88}"));
        assert_eq!(ntfs_fold("\u{1FB3}"), "\u{1FBC}");
        assert_eq!(ntfs_fold("\u{1FB6}"), "\u{1FB6}");
        assert_eq!(
            local_key(Path::new(r"\\?\C:\A\b.txt")),
            local_key(Path::new("c:/a/B.TXT"))
        );
        assert!(overlaps(
            &local_key(Path::new("C:/Up")),
            &local_key(Path::new("c:/up/Book 1"))
        ));
        assert!(!overlaps(
            &local_key(Path::new("C:/Up")),
            &local_key(Path::new("C:/Up 2"))
        ));
    }

    fn manifest_of(data: &[u8], piece: u64, whole_hash: bool) -> Manifest {
        let chunks: Vec<ChunkMeta> = data
            .chunks(piece as usize)
            .enumerate()
            .map(|(i, c)| ChunkMeta {
                index: i as u32,
                discord_guild_id: "1".into(),
                discord_channel_id: "2".into(),
                discord_message_id: format!("{i}"),
                attachment_name: format!("x.part{i:06}.bin"),
                chunk_sha256: sha256_hex(c),
                attachment_id: None,
            })
            .collect();
        Manifest {
            version: 1,
            file_id: "vv_x".into(),
            title: "x.bin".into(),
            original_filename: "x.bin".into(),
            size: data.len() as u64,
            mime_type: "application/octet-stream".into(),
            chunk_size: piece,
            total_chunks: chunks.len() as u32,
            file_sha256: if whole_hash { sha256_hex(data) } else { String::new() },
            created_at: "2026-12-17T00:00:00Z".into(),
            chunks,
        }
    }

    #[test]
    fn the_same_content_is_told_by_sha256_not_by_size() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.bin");
        let data: Vec<u8> = (0..2_500u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&path, &data).unwrap();
        for whole in [true, false] {
            assert!(same_content(&path, &manifest_of(&data, 1000, whole)));
            // same size, one byte different
            let mut other = data.clone();
            other[1_700] ^= 1;
            assert!(!same_content(&path, &manifest_of(&other, 1000, whole)), "{whole}");
        }
        let empty = dir.path().join("empty.bin");
        std::fs::write(&empty, b"").unwrap();
        assert!(same_content(&empty, &manifest_of(b"", 1000, true)));
        assert!(!same_content(
            &dir.path().join("gone.bin"),
            &manifest_of(&data, 1000, true)
        ));
    }

    #[test]
    fn a_half_sent_file_is_carried_on_by_one_batch_at_a_time() {
        let batches = Batches::default();
        for id in ["a", "b"] {
            lock(&batches.list).insert(id.into(), Arc::new(Batch::new(id, Direction::Up, id.into(), "sp_1")));
        }
        let set = |id: &str, state: BatchState| lock(&batches.get(id).unwrap().row).state = state;
        assert!(batches.claim("vv_1", "a"));
        // a runs: b can't have it
        assert!(!batches.claim("vv_1", "b"));
        // a stopped: b carries it on, and now a can't take it back
        set("a", BatchState::Stopped);
        assert!(batches.claim("vv_1", "b"));
        assert!(!batches.claim("vv_1", "a"));
        assert_eq!(batches.held_by("b"), ["vv_1"]);
        assert!(batches.held_by("a").is_empty());
        // b cancelled: it is being thrown away, nobody else takes it
        batches.get("b").unwrap().cancel();
        set("b", BatchState::Cancelled);
        assert!(!batches.claim("vv_1", "a"));
        batches.release("vv_1", "b");
        assert!(batches.claim("vv_1", "a"));
    }

    #[test]
    fn two_batches_never_work_on_one_folder_at_once() {
        let batches = Batches::default();
        let add = |id: &str, dir: Direction, drive: &str| {
            lock(&batches.list).insert(id.into(), Arc::new(Batch::new(id, dir, id.into(), drive)));
        };
        add("up1", Direction::Up, "sp_1");
        add("up2", Direction::Up, "sp_1");
        add("up3", Direction::Up, "sp_2");
        add("down1", Direction::Down, "sp_1");
        let key = |p: &str| vec![local_key(Path::new(p))];
        assert!(batches.take_places("up1", key("C:/Up/The Series")));
        // the same folder, or one inside it, into the same drive: refused
        assert!(!batches.take_places("up2", key("c:/up/the series/Book 1")));
        assert!(!batches.take_places("up2", key("C:/Up")));
        // into another drive, or a folder next to it: fine
        assert!(batches.take_places("up3", key("C:/Up/The Series")));
        assert!(batches.take_places("up2", key("C:/Up/The Series 2")));
        // downloads are told apart from uploads
        assert!(batches.take_places("down1", key("C:/Up/The Series")));
        // once the first has ended, its folder is free again
        lock(&batches.get("up1").unwrap().row).state = BatchState::Done;
        lock(&batches.get("up2").unwrap().row).state = BatchState::Done;
        add("up4", Direction::Up, "sp_1");
        assert!(batches.take_places("up4", key("C:/Up/The Series")));
    }

    #[test]
    fn files_at_once_stays_small() {
        assert_eq!(files_at_once(None), 2);
        assert_eq!(files_at_once(Some(0)), 1);
        assert_eq!(files_at_once(Some(9)), 4);
    }
}
