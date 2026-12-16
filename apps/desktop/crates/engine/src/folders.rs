//! Whole folders up and down (T3): a local folder tree into a drive, keeping
//! every folder, and a drive's folder back as the same tree on this PC.
//!
//! **Upload.** The folder is read (`tree::walk`), the server is told what
//! comes (`POST /api/v2/uploads/batch`, in parts of 1000 files) and makes
//! every folder, then each file goes up as a single upload does, through
//! `UploadEngine` and `POST /api/v2/files` with the folder the plan gave it.
//! A few files go side by side; each sends at most "Pieces at once" pieces,
//! and the webhook client caps the posts in flight for all of them together.
//! Files already in their folder with the same name and size are skipped, as
//! the website does: running the same upload again after a stop, a failure or
//! a restart sends only what is missing. A file stopped half way keeps its
//! progress in `folder-transfers/` and carries on from its last piece.
//!
//! **Download.** The drive's files and folders are read, the tree is laid out
//! with Windows-safe names (`tree::layout`) and made under the chosen folder,
//! and each file is fetched as a single download is, through `DownloadEngine`
//! (every piece checked against its SHA-256, the whole file too when the
//! manifest has its hash). A file already there with the same size is
//! skipped; a `.part` left by a stopped run is carried on.
//!
//! **Errors.** A file that fails is listed with why, and the rest carry on.
//! Only what stops every file stops the batch: signed out, removed from the
//! drive. The batch ends with a summary.
//!
//! **Stop and cancel.** Stop keeps what was sent (the next run carries on);
//! cancel also removes what half-sent files put in Discord, and `.part` files.
//!
//! The work runs on the worker's runtime and sign-in (see `Host`); events go
//! out as `FolderEvent`s.

use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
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
        Server, ServerLinks, Session, VaultInfo, BATCH_FILES_PER_REQUEST,
    },
    delete::PendingDelete,
    download::{DownloadEngine, DownloadError, Links, WebhookLinks},
    upload::{self, UploadEngine, UploadError, UploadJob},
    webhook::{WebhookClient, WebhookUrl},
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

/// At most this often a running batch reports its bytes.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);
/// Speed is measured over about this long.
const SPEED_WINDOW: Duration = Duration::from_secs(10);

const NOT_IN_DRIVE: &str = "You're not in that drive (anymore). Refresh and pick it again.";
const FOLDER_GONE: &str = "That folder isn't in the drive anymore.";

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

/// Who a batch runs for: the worker in the app, a fake in tests.
pub trait Host: Send + Sync + 'static {
    /// The sign-in as it is now; a message for the user when there is none.
    fn access(&self) -> Result<Access, String>;
    fn emit(&self, event: FolderEvent);
    fn batches(&self) -> &Batches;
    /// Pieces of a cancelled file that couldn't be removed from Discord now.
    fn leftovers(&self, pending: PendingDelete) {
        tracing::warn!(
            "{} pieces of {} stay in Discord",
            pending.message_ids.len(),
            pending.file_id
        );
    }
    /// Files were added to a drive: show them.
    fn changed(&self, _drive: &str) {}
}

/// The batches of this sign-in, running or over (until forgotten).
#[derive(Default)]
pub struct Batches {
    list: Mutex<HashMap<String, Arc<Batch>>>,
    next: AtomicU64,
}

impl Batches {
    /// The sign-in ended: every batch stops and throws its half-sent files away.
    pub fn cancel_all(&self) {
        for b in lock(&self.list).values() {
            b.cancel();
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
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// One batch's switches, rows and counters.
struct Batch {
    /// Engines stop between pieces when set (stop, cancel, or the batch can't go on).
    pause: AtomicBool,
    cancel: AtomicBool,
    /// Why the batch can't go on, when something stops every file.
    halt: Mutex<Option<String>>,
    row: Mutex<TransferBatch>,
    items: Mutex<Vec<BatchItem>>,
    left_out: Mutex<Vec<LeftOut>>,
    local_root: Mutex<Option<String>>,
    started: Instant,
    meter: Mutex<Meter>,
    last_report: Mutex<Option<Instant>>,
}

impl Batch {
    fn new(id: &str, direction: Direction, label: String, drive: &str) -> Self {
        Self {
            pause: AtomicBool::new(false),
            cancel: AtomicBool::new(false),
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

    /// Starts uploading; the batch id comes back at once, the rest as events.
    pub fn upload(&self, req: FolderUpload) -> String {
        let label = match req.paths.as_slice() {
            [one] => tree::shown(Path::new(one.file_name().unwrap_or(one.as_os_str()))),
            many => format!("{} items", many.len()),
        };
        let run = self.start(Direction::Up, label, &req.drive);
        let id = run.id();
        self.rt.spawn(async move { run.upload(req).await });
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
        let id = run.id();
        self.rt.spawn(async move { run.download(req).await });
        id
    }

    fn start(&self, direction: Direction, label: String, drive: &str) -> Arc<Run> {
        let batches = self.host.batches();
        let id = batches.new_id(direction);
        let batch = Arc::new(Batch::new(&id, direction, label, drive));
        lock(&batches.list).insert(id, batch.clone());
        let run = Arc::new(Run {
            host: self.host.clone(),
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
    /// Discord, `.part` files). Finished files stay.
    pub fn cancel(&self, id: &str) -> bool {
        match self.host.batches().get(id) {
            Some(b) => {
                b.cancel();
                true
            }
            None => false,
        }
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

    /// Drops a finished batch from the list. False while it runs.
    pub fn forget(&self, id: &str) -> bool {
        let batches = self.host.batches();
        let mut list = lock(&batches.list);
        match list.get(id) {
            Some(b) if b.is_over() => {
                list.remove(id);
                true
            }
            _ => false,
        }
    }

    /// Deletes a drive folder with no files left in it, and the folders inside
    /// it, for good (Trash, then out of Trash). Returns how many folders went.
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
        a.api
            .trash_folder(&a.session, &top.id)
            .await
            .map_err(|e| e.to_string())?;
        let ids: Vec<String> = inside.iter().map(|f| f.id.clone()).collect();
        a.api.purge_folders(&a.session, &ids).await.map_err(|e| e.to_string())?;
        Ok(ids.len())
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

/// A running batch.
struct Run {
    host: Arc<dyn Host>,
    batch: Arc<Batch>,
}

impl Run {
    fn id(&self) -> String {
        lock(&self.batch.row).id.clone()
    }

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
    fn give_up(&self, message: impl Into<String>) {
        self.finish(Some(message.into()));
    }

    /// Ends the batch: files that never started say why, then the row and the summary.
    fn finish(&self, failed: Option<String>) {
        let b = &self.batch;
        let halted = lock(&b.halt).clone();
        let state = match (failed.or(halted), b.cancelled(), b.stopping()) {
            (_, true, _) => BatchState::Cancelled,
            (Some(message), _, _) => BatchState::Failed { message },
            (None, _, true) => BatchState::Stopped,
            (None, _, false) => BatchState::Done,
        };
        let left = match state {
            BatchState::Cancelled => ItemState::Cancelled,
            _ => ItemState::Stopped,
        };
        {
            let mut items = lock(&b.items);
            for item in items.iter_mut() {
                if matches!(item.state, ItemState::Waiting | ItemState::Running) {
                    item.state = left.clone();
                }
            }
        }
        self.set_state(state.clone());
        let row = lock(&b.row).clone();
        let items = lock(&b.items).clone();
        let summary = BatchSummary {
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
        };
        self.host.emit(FolderEvent::Summary(summary));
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
        let access = match self.host.access() {
            Ok(a) => a,
            Err(m) => return self.give_up(m),
        };
        let server = match self.drive_of(&access, &req.drive) {
            Ok(s) => s,
            Err(m) => return self.give_up(m),
        };
        let vault = vault_for_guild(&access.vaults, &server.guild_id).cloned();
        let Some((vault, hook)) = vault.and_then(|v| v.webhook.clone().map(|h| (v, h))) else {
            return self.give_up(format!(
                "You can download from {}, but not upload: you have no vault channel there.",
                server.name
            ));
        };

        let paths = req.paths.clone();
        let walk = match tokio::task::spawn_blocking(move || tree::walk(&paths)).await {
            Ok(w) => w,
            Err(e) => return self.give_up(format!("Couldn't read the folder: {e}")),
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
            return self.give_up("Nothing to upload: everything in it was left out (see why in the list).");
        }
        if self.batch.stopping() {
            return self.finish(None);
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
                .plan_upload(&access.session, &server.id, req.parent_id.as_deref(), part, empty)
                .await;
            match planned {
                Ok(p) => plan.extend(p.files),
                Err(e) => return self.give_up(plan_problem(e)),
            }
        }

        let (placed, missing) = tree::match_plan(&walk.files, &plan, req.skip_existing);
        let id = self.id();
        let mut items: Vec<BatchItem> = walk
            .files
            .iter()
            .enumerate()
            .map(|(i, f)| BatchItem {
                batch: id.clone(),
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
        self.finish(None);
    }

    // ------------------------------------------------------------ download

    async fn download(self: Arc<Self>, req: FolderDownload) {
        let a = match self.host.access() {
            Ok(a) => a,
            Err(m) => return self.give_up(m),
        };
        let server = match self.drive_of(&a, &req.drive) {
            Ok(s) => s,
            Err(m) => return self.give_up(m),
        };
        let (library, folders) = tokio::join!(a.api.library(&a.session), a.api.folders(&a.session, &server.id));
        let (library, folders) = match (library, folders) {
            (Ok(l), Ok(f)) => (l, f),
            (Err(e), _) | (_, Err(e)) => return self.give_up(format!("Couldn't read the drive: {e}")),
        };
        let root = match &req.folder_id {
            Some(id) => match folders.iter().find(|f| &f.id == id) {
                Some(f) => f.path.clone(),
                None => return self.give_up(FOLDER_GONE),
            },
            None => match clean_folder(&req.folder) {
                // the drive's own spelling, whatever the case asked for
                Ok(p) => folders
                    .iter()
                    .find(|f| f.path.to_lowercase() == p.to_lowercase())
                    .map(|f| f.path.clone())
                    .unwrap_or(p),
                Err(m) => return self.give_up(m),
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
            return self.give_up(FOLDER_GONE);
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
            Ok(Err(m)) => return self.give_up(format!("Couldn't make the folder {m}")),
            Err(e) => return self.give_up(format!("Couldn't make the folders: {e}")),
        }

        // in tree order, as Explorer lists it
        let mut order: Vec<(&Vec<String>, &LibraryFile)> = files
            .iter()
            .filter_map(|f| layout.files.get(&f.manifest.file_id).map(|p| (p, f)))
            .collect();
        order.sort_by_cached_key(|(parts, _)| fold_parts(parts));
        let id = self.id();
        let mut items = Vec::new();
        let mut queue = VecDeque::new();
        let mut bytes_total = 0;
        for (i, (parts, f)) in order.into_iter().enumerate() {
            let size = f.manifest.size;
            let (dest, complete) = pick_local(&tree::long_path(&join(&top, parts)), size).await;
            let state = if complete {
                ItemState::Skipped {
                    reason: "Already on this PC (same name and size)".into(),
                }
            } else {
                bytes_total += size;
                queue.push_back(DownFile {
                    item: i,
                    file: f.clone(),
                    dest,
                });
                ItemState::Waiting
            };
            items.push(BatchItem {
                batch: id.clone(),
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
            return self.finish(None);
        }
        self.set_state(BatchState::Running);

        let engine = DownloadEngine::new(a.pieces_at_once);
        let down = Arc::new(Downloads {
            run: self.clone(),
            access: a,
            engine,
            queue: Mutex::new(queue),
        });
        let mut set = JoinSet::new();
        for _ in 0..files_at_once(req.files_at_once) {
            let down = down.clone();
            set.spawn(async move { down.pump().await });
        }
        while set.join_next().await.is_some() {}
        self.finish(None);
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

/// Where a downloaded file goes: `dest`, or when something else already has
/// that name (another size, or a folder), `name (2).ext` and on. `true`: a
/// file of the same name and size is there already (a finished earlier run).
async fn pick_local(dest: &Path, size: u64) -> (PathBuf, bool) {
    let name = dest.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_owned();
    let (stem, ext) = match name.rfind('.') {
        Some(0) | None => (name.as_str(), ""),
        Some(i) => (&name[..i], &name[i..]),
    };
    let mut n = 1;
    loop {
        let candidate = if n == 1 {
            dest.to_owned()
        } else {
            dest.with_file_name(format!("{stem} ({n}){ext}"))
        };
        match tokio::fs::metadata(&candidate).await {
            Ok(m) if m.is_file() && m.len() == size => return (candidate, true),
            Ok(_) => n += 1,
            Err(_) => return (candidate, false),
        }
        if n > 999 {
            return (candidate, false);
        }
    }
}

fn plan_problem(e: ApiError) -> String {
    match e {
        ApiError::NotFound(_) => "This DiscVault server can't take folders yet.".into(),
        ApiError::NoVault => "You can't upload into this drive: connect a vault channel in it first.".into(),
        e => format!("Couldn't start the folder upload: {e}"),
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

    /// The saved progress of this file from an earlier run, if it matches.
    fn take_saved(&self, f: &UpFile) -> Option<UploadJob> {
        let mut saved = lock(&self.saved);
        let at = saved.iter().position(|j| {
            j.path == f.path
                && j.size == f.size
                && j.folder == f.folder
                && j.guild_id == self.vault.guild_id
                && j.webhook_id == self.hook.id()
                && j.owner == self.access.user_id
        })?;
        Some(saved.remove(at))
    }

    async fn one(&self, f: UpFile) {
        let run = &self.run;
        run.set_item(f.item, ItemState::Running);
        let engine = self.engine(&f.folder);
        let mut resumed = self.take_saved(&f);
        loop {
            let carried_on = resumed.is_some();
            let mut job = match resumed.take() {
                Some(j) => j,
                None => match engine.prepare(&f.path).await {
                    Ok(j) => j,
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

    /// Throws a half-sent file away: its pieces leave Discord (what can't go
    /// now is handed to the host's delete list) and its progress file goes.
    async fn drop_job(&self, job: &UploadJob) {
        upload::forget_job(&self.access.jobs_dir, &job.file_id).await;
        let mut ids: Vec<String> = job.done.values().map(|p| p.message_id.clone()).collect();
        ids.extend(job.posted.as_ref().map(|p| p.message_id.clone()));
        let mut left = Vec::new();
        for id in ids {
            if self.access.hooks.delete_message(&self.hook, &id).await.is_err() {
                left.push(id);
            }
        }
        if !left.is_empty() {
            self.run.host.leftovers(PendingDelete {
                file_id: job.file_id.clone(),
                title: job.title.clone(),
                webhook_id: job.webhook_id.clone(),
                total: left.len(),
                message_ids: left,
                parked: false,
            });
        }
    }
}

// ------------------------------------------------------------ one file down

struct DownFile {
    item: usize,
    file: LibraryFile,
    dest: PathBuf,
}

struct Downloads {
    run: Arc<Run>,
    access: Access,
    engine: DownloadEngine,
    queue: Mutex<VecDeque<DownFile>>,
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

    async fn one(&self, f: DownFile) {
        let (run, a) = (&self.run, &self.access);
        run.set_item(f.item, ItemState::Running);
        // pieces one of this account's vaults posted come straight from
        // Discord; the rest (other members', the website's) through the server
        let links: Arc<dyn Links> = match direct_webhook(&f.file, &a.vaults) {
            Some(hook) => Arc::new(WebhookLinks {
                client: a.hooks.clone(),
                hook: hook.clone(),
            }),
            None => Arc::new(ServerLinks {
                api: a.api.clone(),
                session: a.session.clone(),
            }),
        };
        let progress = |p: vault_core::download::Progress| run.progress(f.item, p.bytes_done);
        let result = self
            .engine
            .run(&f.file.manifest, links, &f.dest, &run.batch.pause, &progress)
            .await;
        match result {
            Ok(_) => run.set_item(f.item, ItemState::Done),
            Err(_) if run.batch.cancelled() => {
                let _ = tokio::fs::remove_file(DownloadEngine::part_path(&f.dest)).await;
                run.set_item(f.item, ItemState::Cancelled);
            }
            Err(DownloadError::Paused) => run.set_item(f.item, ItemState::Stopped),
            // the checked pieces stay in `.part`: the next run carries on
            Err(e) => run.fail(f.item, format!("{e}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[tokio::test]
    async fn a_local_name_already_taken_by_another_file_moves_aside() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("Act 1.mp4");
        assert_eq!(pick_local(&dest, 3).await, (dest.clone(), false));
        std::fs::write(&dest, b"abc").unwrap();
        assert_eq!(pick_local(&dest, 3).await, (dest.clone(), true));
        let other = dir.path().join("Act 1 (2).mp4");
        assert_eq!(pick_local(&dest, 5).await, (other.clone(), false));
        std::fs::write(&other, b"12345").unwrap();
        assert_eq!(pick_local(&dest, 5).await, (other, true));
    }

    #[test]
    fn files_at_once_stays_small() {
        assert_eq!(files_at_once(None), 2);
        assert_eq!(files_at_once(Some(0)), 1);
        assert_eq!(files_at_once(Some(9)), 4);
    }
}
