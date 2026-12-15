//! The app's hands: network and disk work on a small tokio runtime. The window
//! sends [`Cmd`]s and gets [`Event`]s back; nothing here draws, and nothing in
//! the window waits on the network.
//!
//! Transfer rows are named by kind: `up:<fileId>`, `down:<fileId>` and
//! `del:<fileId>`, so the same file can be downloading and deleting at once.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Instant,
};

use eframe::egui;
use vault_core::{
    api::{ApiClient, ApiError, LibraryFile, PostedBy, Removal, ServerLinks, Session, VaultInfo},
    browser::{self, FlowError, BROWSER_WAIT},
    delete::{DeleteError, DeleteQueue, PendingDelete},
    download::{DownloadEngine, DownloadError, Links, WebhookLinks},
    update,
    upload::{self, UploadEngine, UploadError, UploadJob},
    webhook::{WebhookClient, WebhookUrl},
};

use crate::{
    model::{Account, AppUpdate, Direction, FileRow, Gate, Status, Step, TransferRow, TransferState},
    platform, store,
};

/// Where Setup-installed copies look for new versions.
const RELEASES_REPO: &str = "https://github.com/Sayandeep1013/DiscVault";

/// What the window asks for.
#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    /// Once, at launch: the saved sign-in, the cached library, unfinished work.
    Start,
    SignIn,
    CancelWait,
    /// `from_settings`: changing the channel later, without leaving the library.
    PickChannel {
        from_settings: bool,
    },
    Upload(Vec<PathBuf>),
    Download {
        id: String,
        dest: PathBuf,
    },
    Delete(String),
    Pause(String),
    Resume(String),
    Cancel(String),
    Retry(String),
    SetPiecesAtOnce(u8),
    SignOut,
    /// `asked`: the user pressed the button (says "newest" and opens the page).
    CheckForUpdates {
        asked: bool,
    },
    /// Install the downloaded version now: the window closes and DiscVault starts again.
    RestartToUpdate,
}

/// What changed, for the window to show.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Gate(Gate),
    Account(Option<Account>),
    Files(Vec<FileRow>),
    Transfer(TransferRow),
    TransferGone(String),
    Status(Status),
    Update(AppUpdate),
}

/// The window's end of the worker.
pub struct Worker {
    commands: tokio::sync::mpsc::UnboundedSender<Cmd>,
    pub events: mpsc::Receiver<Event>,
    _runtime: tokio::runtime::Runtime,
}

impl Worker {
    pub fn start(ctx: egui::Context, dir: PathBuf, pieces_at_once: u8) -> std::io::Result<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("discvault-worker")
            .enable_all()
            .build()?;
        let (commands, mut inbox) = tokio::sync::mpsc::unbounded_channel();
        let (out, events) = mpsc::channel();
        let hands = Arc::new(Hands::new(ctx, out, dir, pieces_at_once));
        runtime.spawn(async move {
            while let Some(cmd) = inbox.recv().await {
                let hands = hands.clone();
                tokio::spawn(async move { hands.handle(cmd).await });
            }
        });
        Ok(Self {
            commands,
            events,
            _runtime: runtime,
        })
    }

    pub fn send(&self, cmd: Cmd) {
        let _ = self.commands.send(cmd);
    }
}

/// A running or stopped transfer's switches.
#[derive(Default)]
struct Control {
    pause: Arc<AtomicBool>,
    /// Stop and throw the transfer away once it has stopped.
    cancel: AtomicBool,
    /// Bytes done, for the row shown when it stops.
    done: AtomicU64,
}

#[derive(Default)]
struct State {
    session: Option<Session>,
    user_id: Option<String>,
    username: String,
    vault: Option<VaultInfo>,
    has_bot_vault: bool,
    library: Vec<LibraryFile>,
    gate: Option<Gate>,
    /// The browser wait under way, to cancel it.
    flow: Option<Arc<AtomicBool>>,
    pieces_at_once: u8,
    hooks: Option<Arc<WebhookClient>>,
    uploads: HashMap<String, UploadJob>,
    /// Uploads whose file or channel changed: Try again starts them over.
    restart: HashSet<String>,
    downloads: HashMap<String, PathBuf>,
    /// Row id -> switches, while a transfer runs.
    running: HashMap<String, Arc<Control>>,
    deleting: bool,
    /// Goes up each time the sign-in ends; work that started under an older
    /// one doesn't write its results back.
    epoch: u64,
}

struct Hands {
    ctx: egui::Context,
    out: Mutex<mpsc::Sender<Event>>,
    dir: PathBuf,
    api: Arc<ApiClient>,
    state: Mutex<State>,
    deletes: tokio::sync::Mutex<Option<DeleteQueue>>,
    /// A downloaded new version, waiting to be installed.
    update: Mutex<Option<Downloaded>>,
    /// A check or download is under way.
    updating: AtomicBool,
}

/// A new version on disk and the installer's handle to it.
#[derive(Clone)]
struct Downloaded {
    manager: velopack::UpdateManager,
    asset: velopack::VelopackAsset,
}

impl Hands {
    fn new(ctx: egui::Context, out: mpsc::Sender<Event>, dir: PathBuf, pieces_at_once: u8) -> Self {
        Self {
            ctx,
            out: Mutex::new(out),
            dir,
            api: Arc::new(ApiClient::new()),
            state: Mutex::new(State {
                pieces_at_once: pieces_at_once.clamp(1, 3),
                ..Default::default()
            }),
            deletes: tokio::sync::Mutex::new(None),
            update: Mutex::new(None),
            updating: AtomicBool::new(false),
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn send(&self, e: Event) {
        let sent = self.out.lock().map(|out| out.send(e).is_ok()).unwrap_or(false);
        if sent {
            self.ctx.request_repaint();
        }
    }

    fn status(&self, s: Status) {
        self.send(Event::Status(s));
    }

    fn note(&self, s: impl Into<String>) {
        self.status(Status::Note(s.into()));
    }

    fn problem(&self, s: impl Into<String>) {
        self.status(Status::Problem(s.into()));
    }

    fn gate(&self, g: Gate) {
        self.state().gate = Some(g.clone());
        self.send(Event::Gate(g));
    }

    fn row(&self, id: &str, name: &str, size: u64, direction: Direction, state: TransferState) {
        self.send(Event::Transfer(TransferRow {
            id: id.to_owned(),
            name: name.to_owned(),
            size,
            direction,
            state,
        }));
    }

    fn gone(&self, id: &str) {
        self.send(Event::TransferGone(id.to_owned()));
    }

    /// Writes the unfinished downloads to disk, so they come back after a
    /// restart. Called whenever the list changes.
    fn save_downloads(&self) {
        let list = {
            let st = self.state();
            let mut list: Vec<_> = st
                .downloads
                .iter()
                .map(|(id, dest)| store::SavedDownload {
                    file_id: id.clone(),
                    dest: dest.clone(),
                    owner: st.user_id.clone(),
                })
                .collect();
            list.sort_by(|a, b| a.file_id.cmp(&b.file_id));
            list
        };
        if let Err(e) = store::save_downloads(&self.dir, &list) {
            tracing::warn!("couldn't save the download list: {e}");
        }
    }

    fn hooks(&self) -> Arc<WebhookClient> {
        let mut st = self.state();
        let n = st.pieces_at_once as usize;
        st.hooks.get_or_insert_with(|| Arc::new(WebhookClient::new(n))).clone()
    }

    /// This account's vault channel, when it has one the app can post to.
    fn this_vault(&self) -> Option<(Session, VaultInfo, WebhookUrl)> {
        let st = self.state();
        let session = st.session.clone()?;
        let vault = st.vault.clone()?;
        let hook = vault.webhook.clone()?;
        Some((session, vault, hook))
    }

    async fn handle(self: Arc<Self>, cmd: Cmd) {
        match cmd {
            Cmd::Start => self.start().await,
            Cmd::SignIn => self.sign_in().await,
            Cmd::CancelWait => {
                if let Some(flow) = self.state().flow.clone() {
                    flow.store(true, Ordering::SeqCst);
                }
            }
            Cmd::PickChannel { from_settings } => self.pick_channel(from_settings).await,
            Cmd::Upload(paths) => {
                for path in paths {
                    let me = self.clone();
                    tokio::spawn(async move { me.upload_new(path).await });
                }
            }
            Cmd::Download { id, dest } => {
                self.state().downloads.insert(id.clone(), dest);
                self.save_downloads();
                self.download(id).await;
            }
            Cmd::Delete(id) => self.delete(id).await,
            Cmd::Pause(row) => {
                if let Some(c) = self.state().running.get(&row) {
                    c.pause.store(true, Ordering::SeqCst);
                }
            }
            Cmd::Resume(row) | Cmd::Retry(row) => self.again(row).await,
            Cmd::Cancel(row) => self.cancel(row).await,
            Cmd::SetPiecesAtOnce(n) => {
                let mut st = self.state();
                st.pieces_at_once = n.clamp(1, 3);
                // the next transfer gets a client with the new limit
                st.hooks = None;
            }
            Cmd::SignOut => self.sign_out().await,
            Cmd::CheckForUpdates { asked } => self.check_for_updates(asked).await,
            Cmd::RestartToUpdate => self.restart_to_update().await,
        }
    }

    // ------------------------------------------------------------ signing in

    async fn start(self: &Arc<Self>) {
        let jobs = upload::saved_jobs(&store::transfers_dir(&self.dir)).await;
        let Some(token) = platform::read_session() else {
            // unfinished uploads belong to whoever signed out; never post them elsewhere
            for job in jobs {
                upload::forget_job(&store::transfers_dir(&self.dir), &job.file_id).await;
            }
            self.gate(Gate::Welcome(Step::Idle));
            return;
        };
        self.state().session = Some(Session::new(token));
        if let Some(cache) = store::load_cache(&self.dir) {
            self.send(Event::Account(Some(Account {
                username: cache.username.clone(),
                vault: cache.vault.clone(),
            })));
            self.send(Event::Files(rows(&cache.files)));
            let mut st = self.state();
            st.username = cache.username;
            st.library = cache.files;
        }
        self.gate(Gate::Ready);
        self.refresh().await;
        // only this account's unfinished uploads; offline, the saved sign-in is
        // the account that made them (sign-out and an ended sign-in forget them)
        let me = self.state().user_id.clone();
        let mut waiting = 0;
        let mut finishing = Vec::new();
        for job in jobs {
            let mine = match (&me, &job.owner) {
                (Some(me), Some(owner)) => me == owner,
                (None, _) => true,
                (Some(_), None) => job.done.is_empty(),
            };
            if !mine {
                upload::forget_job(&store::transfers_dir(&self.dir), &job.file_id).await;
                continue;
            }
            let row = format!("up:{}", job.file_id);
            let done = done_bytes(&job);
            self.row(
                &row,
                &job.title,
                job.size,
                Direction::Up,
                TransferState::Paused { done },
            );
            if job.is_posted() {
                // plan 5: only saving to the library is left; retried by itself
                finishing.push(job.file_id.clone());
            } else {
                waiting += 1;
            }
            self.state().uploads.insert(job.file_id.clone(), job);
        }
        for id in finishing {
            let me = self.clone();
            tokio::spawn(async move { me.run_upload(id).await });
        }
        let downloads = self.restore_downloads(me.as_deref());
        match (waiting, downloads) {
            (0, 0) => {}
            (1, 0) => self.note("1 upload was interrupted. Resume it in Transfers."),
            (n, 0) => self.note(format!("{n} uploads were interrupted. Resume them in Transfers.")),
            (0, 1) => self.note("1 download was interrupted. Resume it in Transfers."),
            (0, n) => self.note(format!("{n} downloads were interrupted. Resume them in Transfers.")),
            (u, d) => self.note(format!(
                "{} transfers were interrupted. Resume them in Transfers.",
                u + d
            )),
        }
        self.run_deletes().await;
    }

    /// Brings back this account's unfinished downloads as paused rows: Resume
    /// keeps the checked pieces already in `<dest>.part` and fetches the rest.
    /// Downloads of files no longer in the library, or of another account, are
    /// dropped from the list. Returns how many came back.
    fn restore_downloads(&self, me: Option<&str>) -> usize {
        let mut back = 0;
        for saved in store::load_downloads(&self.dir) {
            let mine = match (me, saved.owner.as_deref()) {
                (Some(me), Some(owner)) => me == owner,
                (None, _) => true,
                (Some(_), None) => false,
            };
            let file = self
                .state()
                .library
                .iter()
                .find(|f| f.manifest.file_id == saved.file_id)
                .cloned();
            let Some(file) = file.filter(|_| mine) else { continue };
            let size = file.manifest.size;
            let done = std::fs::metadata(DownloadEngine::part_path(&saved.dest))
                .map(|m| m.len().min(size))
                .unwrap_or(0);
            self.state().downloads.insert(saved.file_id.clone(), saved.dest);
            self.row(
                &format!("down:{}", saved.file_id),
                &file.manifest.title,
                size,
                Direction::Down,
                TransferState::Paused { done },
            );
            back += 1;
        }
        self.save_downloads();
        back
    }

    async fn sign_in(self: &Arc<Self>) {
        let cancel = Arc::new(AtomicBool::new(false));
        self.state().flow = Some(cancel.clone());
        self.gate(Gate::Welcome(Step::Waking));
        let me = self.clone();
        let open = move |url: &str| {
            me.gate(Gate::Welcome(Step::WaitingForBrowser));
            open_in_browser(url);
        };
        let result = browser::sign_in(&self.api, &open, &platform::device_name(), BROWSER_WAIT, cancel).await;
        self.state().flow = None;
        match result {
            Ok(session) => {
                if let Err(e) = platform::save_session(session.secret()) {
                    self.problem(format!(
                        "Signed in, but Windows couldn't keep the sign-in ({e}). You'll sign in again next time."
                    ));
                }
                self.state().session = Some(session);
                self.refresh().await;
            }
            Err(FlowError::Cancelled) => self.gate(Gate::Welcome(Step::Idle)),
            Err(e) => self.gate(Gate::Welcome(Step::Failed(e.to_string()))),
        }
    }

    async fn pick_channel(self: &Arc<Self>, from_settings: bool) {
        let user_id = self.state().user_id.clone();
        let Some(user_id) = user_id else {
            self.problem("DiscVault couldn't reach its server to check your account. Try again in a minute.");
            return;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        self.state().flow = Some(cancel.clone());
        if from_settings {
            self.note("Waking up DiscVault…");
        } else {
            self.gate(Gate::ChooseChannel(Step::Waking));
        }
        let me = self.clone();
        let open = move |url: &str| {
            if from_settings {
                me.note("Pick the new channel in your browser. This window carries on by itself.");
            } else {
                me.gate(Gate::ChooseChannel(Step::WaitingForBrowser));
            }
            open_in_browser(url);
        };
        let result = browser::pick_channel(&self.api, &user_id, &open, BROWSER_WAIT, cancel).await;
        self.state().flow = None;
        match result {
            Ok(()) => {
                self.refresh().await;
                self.note("Vault channel connected.");
                self.run_deletes().await;
            }
            Err(FlowError::Cancelled) if from_settings => self.status(Status::Quiet),
            Err(FlowError::Cancelled) => self.gate(Gate::ChooseChannel(Step::Idle)),
            Err(e) if from_settings => self.problem(e.to_string()),
            Err(e) => self.gate(Gate::ChooseChannel(Step::Failed(e.to_string()))),
        }
    }

    /// Who is signed in, their vault and their library, in the background
    /// (plan 4.2: "Updating…", never a blocking wait).
    async fn refresh(self: &Arc<Self>) {
        let session = self.state().session.clone();
        let Some(s) = session else {
            self.gate(Gate::Welcome(Step::Idle));
            return;
        };
        self.status(Status::Updating);
        let fresh = async {
            let me = self.api.me(&s).await?;
            let vault = self.api.vault(&s).await?;
            let files = self.api.library(&s).await?;
            Ok::<_, ApiError>((me, vault, files))
        };
        let epoch = self.state().epoch;
        let fresh = fresh.await;
        if self.state().epoch != epoch {
            return;
        }
        let (me, vault, mut files) = match fresh {
            Ok(all) => all,
            Err(ApiError::SignedOut) => {
                self.end_sign_in().await;
                self.gate(Gate::Welcome(Step::Failed(
                    "Your sign-in on this PC ended. Sign in again.".into(),
                )));
                return;
            }
            Err(e) => {
                // keep showing what we had; say why it may be old
                let gate = self.state().gate.clone();
                if matches!(gate, Some(Gate::Welcome(_))) {
                    self.gate(Gate::Welcome(Step::Failed(e.to_string())));
                } else {
                    self.problem(e.to_string());
                }
                return;
            }
        };
        // newest first
        files.sort_by(|a, b| b.added_at.cmp(&a.added_at));
        let label = vault.vault.as_ref().map(vault_label);
        let account = Account {
            username: me.username.clone(),
            vault: label.clone(),
        };
        let has_vault = vault.vault.is_some();
        let gate_now = {
            let mut st = self.state();
            st.user_id = Some(me.user_id);
            st.username = me.username.clone();
            st.has_bot_vault = vault.has_bot_vault;
            if st.vault.as_ref().map(|v| &v.webhook_id) != vault.vault.as_ref().map(|v| &v.webhook_id) {
                // a different channel: a new client, so nothing aimed at the old one runs on
                st.hooks = None;
            }
            st.vault = vault.vault;
            st.library = files.clone();
            st.gate.clone()
        };
        let _ = store::save_cache(
            &self.dir,
            &store::Cache {
                username: me.username,
                vault: label,
                files: files.clone(),
            },
        );
        self.send(Event::Account(Some(account)));
        self.send(Event::Files(rows(&files)));
        self.status(Status::Quiet);
        // never interrupt a browser wait for the channel
        let busy_choosing = matches!(
            gate_now,
            Some(Gate::ChooseChannel(Step::Waking | Step::WaitingForBrowser))
        );
        let has_bot_vault = self.state().has_bot_vault;
        if !busy_choosing {
            if has_vault || has_bot_vault {
                self.gate(Gate::Ready);
            } else {
                self.gate(Gate::ChooseChannel(Step::Idle));
            }
        }
    }

    async fn refresh_library(self: &Arc<Self>) {
        let session = self.state().session.clone();
        let Some(s) = session else { return };
        let epoch = self.state().epoch;
        if let Ok(mut files) = self.api.library(&s).await {
            files.sort_by(|a, b| b.added_at.cmp(&a.added_at));
            let cache = {
                let mut st = self.state();
                if st.epoch != epoch {
                    return;
                }
                st.library = files.clone();
                store::Cache {
                    username: st.username.clone(),
                    vault: st.vault.as_ref().map(vault_label),
                    files: files.clone(),
                }
            };
            let _ = store::save_cache(&self.dir, &cache);
            self.send(Event::Files(rows(&files)));
        }
    }

    /// Plan 4.8: stop transfers, end the session on the server, remove the
    /// sign-in and the cached library from this PC.
    async fn sign_out(self: &Arc<Self>) {
        let session = self.state().session.clone();
        if let Some(s) = session {
            // already ended counts as done; offline, the session lapses on the server
            let _ = self.api.sign_out(&s).await;
        }
        self.end_sign_in().await;
        self.gate(Gate::Welcome(Step::Idle));
        self.status(Status::Quiet);
    }

    /// The sign-in is over (signed out, or the server ended it): every transfer
    /// stops and is thrown away, and nothing of this account stays on the PC.
    async fn end_sign_in(self: &Arc<Self>) {
        let (rows_running, uploads, downloads) = {
            let st = self.state();
            for c in st.running.values() {
                c.cancel.store(true, Ordering::SeqCst);
                c.pause.store(true, Ordering::SeqCst);
            }
            (
                st.running.keys().cloned().collect::<Vec<_>>(),
                st.uploads.keys().cloned().collect::<Vec<_>>(),
                st.downloads.keys().cloned().collect::<Vec<_>>(),
            )
        };
        platform::forget_session();
        store::forget_cache(&self.dir);
        {
            let mut st = self.state();
            // the running list stays until those tasks stop, so nothing restarts them meanwhile
            let fresh = State {
                pieces_at_once: st.pieces_at_once,
                running: std::mem::take(&mut st.running),
                epoch: st.epoch + 1,
                ..Default::default()
            };
            *st = fresh;
        }
        for id in uploads {
            upload::forget_job(&store::transfers_dir(&self.dir), &id).await;
            self.gone(&format!("up:{id}"));
        }
        // the list is empty now; a paused download's `.part` stays where the user put it
        let _ = store::save_downloads(&self.dir, &[]);
        for id in downloads {
            self.gone(&format!("down:{id}"));
        }
        for row in rows_running {
            self.gone(&row);
        }
        self.send(Event::Account(None));
        self.send(Event::Files(Vec::new()));
    }

    // ------------------------------------------------------------ uploads

    async fn upload_new(self: &Arc<Self>, path: PathBuf) {
        let name = file_name(&path);
        if path.is_dir() {
            self.problem(format!("{name} is a folder. Drop the files inside it instead."));
            return;
        }
        let Some((_, vault, hook)) = self.this_vault() else {
            self.problem("Choose a vault channel first: Settings, Vault channel.");
            return;
        };
        let engine = self.upload_engine(&vault, hook);
        match engine.prepare(&path).await {
            Ok(job) => {
                let id = job.file_id.clone();
                self.state().uploads.insert(id.clone(), job);
                self.run_upload(id).await;
            }
            Err(e) => self.problem(format!("Couldn't upload {name}: {e}")),
        }
    }

    fn upload_engine(&self, vault: &VaultInfo, hook: WebhookUrl) -> UploadEngine {
        let pieces = self.state().pieces_at_once as usize;
        let owner = self.state().user_id.clone();
        UploadEngine::new(
            self.hooks(),
            hook,
            &vault.guild_id,
            &vault.channel_id,
            &store::transfers_dir(&self.dir),
            pieces,
        )
        .for_owner(owner)
    }

    async fn run_upload(self: &Arc<Self>, id: String) {
        let row = format!("up:{id}");
        // claimed first: a Cancel or a second Resume now sees it running
        let Some(control) = self.begin(&row) else { return };
        let job = self.state().uploads.get(&id).cloned();
        let Some(mut job) = job else {
            self.end(&row);
            return;
        };
        let (name, size) = (job.title.clone(), job.size);
        let Some((session, vault, hook)) = self.this_vault() else {
            self.end(&row);
            self.row(
                &row,
                &name,
                size,
                Direction::Up,
                TransferState::Failed {
                    done: done_bytes(&job),
                    message: "Choose a vault channel first: Settings, Vault channel.".into(),
                },
            );
            return;
        };
        control.done.store(done_bytes(&job), Ordering::SeqCst);
        self.row(
            &row,
            &name,
            size,
            Direction::Up,
            TransferState::Running {
                done: done_bytes(&job),
                bytes_per_sec: 0,
            },
        );
        let engine = self.upload_engine(&vault, hook);
        let speed = Speed::new(done_bytes(&job));
        let progress = |p: upload::Progress| {
            control.done.store(p.bytes_done, Ordering::SeqCst);
            self.row(
                &row,
                &name,
                size,
                Direction::Up,
                TransferState::Running {
                    done: p.bytes_done,
                    bytes_per_sec: speed.at(p.bytes_done),
                },
            );
        };
        let result = engine.run(&mut job, &control.pause, &progress).await;
        {
            // keep what got posted, unless the upload was dropped meanwhile
            let mut st = self.state();
            if let Some(saved) = st.uploads.get_mut(&id) {
                *saved = job.clone();
            }
        }
        let done = control.done.load(Ordering::SeqCst);
        let cancelled = || control.cancel.load(Ordering::SeqCst);
        if cancelled() {
            // Cancel, or the sign-in ended: whatever reached Discord is removed
            self.end(&row);
            self.drop_upload(&id, Some(job)).await;
            return;
        }
        let result = match result {
            Ok(up) => match self
                .api
                .save_file(&session, &up.manifest, Some(&up.manifest_message_id))
                .await
            {
                Ok(()) => Ok(()),
                Err(ApiError::Conflict(_)) => {
                    self.state().restart.insert(id.clone());
                    Err("Your library already has a file with this id. Try again starts it over.".to_owned())
                }
                Err(e) => Err(format!(
                    "Uploaded, but couldn't add it to your library: {e} Try again finishes it."
                )),
            },
            Err(UploadError::Paused) => {
                self.end(&row);
                self.row(&row, &name, size, Direction::Up, TransferState::Paused { done });
                return;
            }
            Err(e @ (UploadError::FileChanged | UploadError::VaultChanged)) => {
                self.state().restart.insert(id.clone());
                Err(match e {
                    UploadError::FileChanged => {
                        format!("{name} changed since the upload started. Try again starts it over.")
                    }
                    _ => "The vault channel changed since this upload started. Try again starts it over.".to_owned(),
                })
            }
            Err(e) => Err(format!("{e}")),
        };
        self.end(&row);
        match result {
            Ok(()) => {
                upload::forget_job(&store::transfers_dir(&self.dir), &id).await;
                self.state().uploads.remove(&id);
                self.gone(&row);
                self.note(format!("Uploaded {name}."));
                self.refresh_library().await;
            }
            Err(_) if cancelled() => self.drop_upload(&id, Some(job)).await,
            Err(message) => self.row(
                &row,
                &name,
                size,
                Direction::Up,
                TransferState::Failed { done, message },
            ),
        }
    }

    /// Cancelled: the saved job goes, and any pieces already in Discord are
    /// removed. `known`: the job as the engine left it, when it just ran.
    async fn drop_upload(self: &Arc<Self>, id: &str, known: Option<UploadJob>) {
        let row = format!("up:{id}");
        let job = self.state().uploads.remove(id).or(known);
        self.state().restart.remove(id);
        upload::forget_job(&store::transfers_dir(&self.dir), id).await;
        self.gone(&row);
        let Some(job) = job else { return };
        let mut message_ids: Vec<String> = job.done.values().map(|p| p.message_id.clone()).collect();
        message_ids.extend(job.posted.as_ref().map(|p| p.message_id.clone()));
        if message_ids.is_empty() {
            return;
        }
        let pending = PendingDelete {
            file_id: job.file_id.clone(),
            title: job.title.clone(),
            webhook_id: job.webhook_id.clone(),
            total: message_ids.len(),
            message_ids,
            parked: false,
        };
        if self.queue_delete(pending).await {
            self.run_deletes().await;
        }
    }

    // ------------------------------------------------------------ downloads

    async fn download(self: &Arc<Self>, id: String) {
        let row = format!("down:{id}");
        let (file, dest, session, vault, pieces) = {
            let st = self.state();
            (
                st.library.iter().find(|f| f.manifest.file_id == id).cloned(),
                st.downloads.get(&id).cloned(),
                st.session.clone(),
                st.vault.clone(),
                st.pieces_at_once as usize,
            )
        };
        let (Some(file), Some(dest), Some(session)) = (file, dest, session) else {
            if !self.state().running.contains_key(&row) {
                let dest = self.state().downloads.remove(&id);
                self.save_downloads();
                if let Some(dest) = dest {
                    let _ = tokio::fs::remove_file(DownloadEngine::part_path(&dest)).await;
                }
                self.gone(&row);
            }
            self.problem("That file is no longer in your library.");
            return;
        };
        let (name, size) = (file.manifest.title.clone(), file.manifest.size);
        let Some(control) = self.begin(&row) else { return };
        let links: Arc<dyn Links> = match (file.posted_by, vault.and_then(|v| v.webhook)) {
            (PostedBy::ThisVault, Some(hook)) => Arc::new(WebhookLinks {
                client: self.hooks(),
                hook,
            }),
            _ => Arc::new(ServerLinks {
                api: self.api.clone(),
                session,
            }),
        };
        self.row(
            &row,
            &name,
            size,
            Direction::Down,
            TransferState::Running {
                done: control.done.load(Ordering::SeqCst),
                bytes_per_sec: 0,
            },
        );
        let speed = Speed::from_first_report();
        let progress = |p: vault_core::download::Progress| {
            control.done.store(p.bytes_done, Ordering::SeqCst);
            self.row(
                &row,
                &name,
                size,
                Direction::Down,
                TransferState::Running {
                    done: p.bytes_done,
                    bytes_per_sec: speed.at(p.bytes_done),
                },
            );
        };
        let result = DownloadEngine::new(pieces)
            .run(&file.manifest, links, &dest, &control.pause, &progress)
            .await;
        self.end(&row);
        let done = control.done.load(Ordering::SeqCst);
        match result {
            Ok(path) => {
                self.state().downloads.remove(&id);
                self.save_downloads();
                self.gone(&row);
                let folder = path.parent().map(|p| p.display().to_string()).unwrap_or_default();
                self.note(format!("Downloaded {name} to {folder}."));
            }
            // cancelled, or the sign-in ended: however it stopped, throw it away
            Err(_) if control.cancel.load(Ordering::SeqCst) => {
                let _ = tokio::fs::remove_file(DownloadEngine::part_path(&dest)).await;
                self.state().downloads.remove(&id);
                self.save_downloads();
                self.gone(&row);
            }
            Err(DownloadError::Paused) => {
                self.row(&row, &name, size, Direction::Down, TransferState::Paused { done });
            }
            Err(e) => self.row(
                &row,
                &name,
                size,
                Direction::Down,
                TransferState::Failed {
                    done,
                    message: format!("{e}"),
                },
            ),
        }
    }

    // ------------------------------------------------------------ deletes

    async fn delete(self: &Arc<Self>, id: String) {
        let (file, session, vault) = {
            let st = self.state();
            (
                st.library.iter().find(|f| f.manifest.file_id == id).cloned(),
                st.session.clone(),
                st.vault.clone(),
            )
        };
        let (Some(file), Some(session)) = (file, session) else {
            return;
        };
        let name = file.manifest.title.clone();
        // its pieces are about to go: a download of it can't finish
        self.cancel(format!("down:{id}")).await;
        match self.api.delete_file(&session, &id).await {
            Ok(removal) => {
                let files = {
                    let mut st = self.state();
                    st.library.retain(|f| f.manifest.file_id != id);
                    st.library.clone()
                };
                self.send(Event::Files(rows(&files)));
                match (removal, vault) {
                    (Removal::ByApp(message_ids), Some(vault)) if !message_ids.is_empty() => {
                        let pending = PendingDelete {
                            file_id: id.clone(),
                            title: name.clone(),
                            webhook_id: vault.webhook_id.clone(),
                            total: message_ids.len(),
                            message_ids,
                            parked: false,
                        };
                        if self.queue_delete(pending).await {
                            self.run_deletes().await;
                        }
                    }
                    (Removal::ByApp(message_ids), None) if !message_ids.is_empty() => self.problem(format!(
                        "Deleted {name} from your library, but its pieces stay in Discord: this PC doesn't know your vault channel."
                    )),
                    _ => self.note(format!("Deleted {name}.")),
                }
            }
            Err(e) => self.problem(format!("Couldn't delete {name}: {e}")),
        }
    }

    async fn queue_delete(&self, item: PendingDelete) -> bool {
        let mut q = self.deletes.lock().await;
        if q.is_none() {
            *q = Some(DeleteQueue::load(&store::deletes_file(&self.dir)).await);
        }
        let Some(queue) = q.as_mut() else { return false };
        match queue.add(item).await {
            Ok(()) => true,
            Err(e) => {
                self.problem(format!("{e}"));
                false
            }
        }
    }

    /// Removes queued messages from Discord, one file at a time, until the
    /// queue for this channel is empty or something fails.
    async fn run_deletes(self: &Arc<Self>) {
        let Some((_, _, hook)) = self.this_vault() else { return };
        {
            let mut st = self.state();
            if st.deleting {
                return;
            }
            st.deleting = true;
        }
        let client = self.hooks();
        let never = AtomicBool::new(false);
        let mut q = self.deletes.lock().await;
        if q.is_none() {
            *q = Some(DeleteQueue::load(&store::deletes_file(&self.dir)).await);
        }
        let Some(queue) = q.as_mut() else {
            self.state().deleting = false;
            return;
        };
        for item in queue.items.iter().filter(|i| i.webhook_id == hook.id()) {
            let state = if item.parked {
                TransferState::RemoveFailed {
                    left: item.message_ids.len(),
                }
            } else {
                TransferState::Removing {
                    fraction: item.progress(),
                }
            };
            self.row(&format!("del:{}", item.file_id), &item.title, 0, Direction::Down, state);
        }
        loop {
            let progress = |p: &PendingDelete| {
                self.row(
                    &format!("del:{}", p.file_id),
                    &p.title,
                    0,
                    Direction::Down,
                    TransferState::Removing { fraction: p.progress() },
                );
            };
            match queue.run_next(&client, &hook, &never, &progress).await {
                Ok(Some(file_id)) => {
                    self.gone(&format!("del:{file_id}"));
                }
                Ok(None) => break,
                Err(DeleteError::Paused) => break,
                Err(e) => {
                    tracing::warn!("delete stopped: {e}");
                    // a refused message parks its file (shown, Try again), and the
                    // rest go on; a network error stops them all until Try again
                    let parked_now: Vec<(String, String, usize)> = queue
                        .items
                        .iter()
                        .filter(|i| i.webhook_id == hook.id() && (i.parked || !is_permanent(&e)))
                        .map(|i| (i.file_id.clone(), i.title.clone(), i.message_ids.len()))
                        .collect();
                    for (file_id, title, left) in parked_now {
                        self.row(
                            &format!("del:{file_id}"),
                            &title,
                            0,
                            Direction::Down,
                            TransferState::RemoveFailed { left },
                        );
                    }
                    if is_permanent(&e) {
                        continue;
                    }
                    break;
                }
            }
        }
        drop(q);
        self.state().deleting = false;
    }

    // ------------------------------------------------------------ pause, resume, cancel

    /// Registers a transfer as running; `None` when it already is.
    fn begin(&self, row: &str) -> Option<Arc<Control>> {
        let mut st = self.state();
        if st.running.contains_key(row) {
            return None;
        }
        let c = Arc::new(Control::default());
        st.running.insert(row.to_owned(), c.clone());
        Some(c)
    }

    fn end(&self, row: &str) {
        self.state().running.remove(row);
    }

    async fn again(self: &Arc<Self>, row: String) {
        if let Some(id) = row.strip_prefix("up:") {
            let restart = self.state().restart.remove(id);
            if restart {
                // start over as a new upload of the same file; the row is held
                // meanwhile so a second click or a Cancel waits its turn
                let Some(_held) = self.begin(&row) else { return };
                let path = self.state().uploads.get(id).map(|j| j.path.clone());
                self.drop_upload(id, None).await;
                self.end(&row);
                if let Some(path) = path {
                    self.upload_new(path).await;
                }
            } else {
                self.run_upload(id.to_owned()).await;
            }
        } else if let Some(id) = row.strip_prefix("down:") {
            self.download(id.to_owned()).await;
        } else if row.starts_with("del:") {
            {
                let mut q = self.deletes.lock().await;
                if q.is_none() {
                    *q = Some(DeleteQueue::load(&store::deletes_file(&self.dir)).await);
                }
                if let Some(queue) = q.as_mut() {
                    let _ = queue.retry_parked().await;
                }
            }
            self.run_deletes().await;
        }
    }

    async fn cancel(self: &Arc<Self>, row: String) {
        // one look under the lock: stop it if it runs, else hold it while it's cleared
        let stopped = {
            let mut st = self.state();
            let existing = st.running.get(&row).cloned();
            match existing {
                Some(c) => {
                    // it stops after the pieces in flight, then cleans up
                    c.cancel.store(true, Ordering::SeqCst);
                    c.pause.store(true, Ordering::SeqCst);
                    true
                }
                None => {
                    st.running.insert(row.clone(), Arc::new(Control::default()));
                    false
                }
            }
        };
        if stopped {
            return;
        }
        if let Some(id) = row.strip_prefix("up:") {
            self.drop_upload(id, None).await;
        } else if let Some(id) = row.strip_prefix("down:") {
            let dest = self.state().downloads.remove(id);
            self.save_downloads();
            if let Some(dest) = dest {
                let _ = tokio::fs::remove_file(DownloadEngine::part_path(&dest)).await;
            }
            self.gone(&row);
        }
        self.end(&row);
    }

    // ------------------------------------------------------------ updates

    async fn check_for_updates(&self, asked: bool) {
        if self.updating.swap(true, Ordering::SeqCst) {
            return; // one check at a time
        }
        // Copies installed with Setup update themselves; any other copy (a
        // developer build, the bare exe) is only told where to look.
        let manager = tokio::task::spawn_blocking(|| {
            velopack::UpdateManager::new(
                velopack::sources::GithubSource::new(RELEASES_REPO, None, false),
                None,
                None,
            )
            .ok()
        })
        .await
        .ok()
        .flatten();
        match manager {
            Some(manager) => self.update_installed(manager, asked).await,
            None => self.check_release_page(asked).await,
        }
        self.updating.store(false, Ordering::SeqCst);
    }

    /// Check, then download in the background. It installs on the next start
    /// (or now, with Restart to update).
    async fn update_installed(&self, manager: velopack::UpdateManager, asked: bool) {
        let current = manager.get_current_version_as_string();
        let ready = self.update.lock().ok().and_then(|u| u.clone());
        if let Some(ready) = ready {
            self.send(Event::Update(AppUpdate::Ready(ready.asset.Version.clone())));
            if asked {
                self.note(format!(
                    "DiscVault {} is ready. Restart to update.",
                    ready.asset.Version
                ));
            }
            return;
        }
        self.send(Event::Update(AppUpdate::Checking));
        let check = {
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.check_for_updates()).await
        };
        let info = match check {
            Ok(Ok(velopack::UpdateCheck::UpdateAvailable(info))) => info,
            Ok(Ok(_)) => {
                self.send(Event::Update(AppUpdate::Idle));
                if asked {
                    self.note(format!("DiscVault {current} is the newest version."));
                }
                return;
            }
            Ok(Err(e)) => {
                self.send(Event::Update(AppUpdate::Idle));
                if asked {
                    self.problem(format!("Couldn't check for updates: {}", short_error(&e.to_string())));
                }
                return;
            }
            Err(_) => {
                self.send(Event::Update(AppUpdate::Idle));
                return;
            }
        };
        let version = info.TargetFullRelease.Version.clone();
        self.send(Event::Update(AppUpdate::Downloading(0)));
        let (progress, percent) = mpsc::channel::<i16>();
        let download = {
            let manager = manager.clone();
            let info = info.clone();
            tokio::task::spawn_blocking(move || manager.download_updates(&info, Some(progress)))
        };
        let mut shown = 0u8;
        while !download.is_finished() {
            while let Ok(p) = percent.try_recv() {
                let p = p.clamp(0, 100) as u8;
                if p != shown {
                    shown = p;
                    self.send(Event::Update(AppUpdate::Downloading(p)));
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        match download.await {
            Ok(Ok(())) => {
                if let Ok(mut u) = self.update.lock() {
                    *u = Some(Downloaded {
                        manager,
                        asset: info.TargetFullRelease.clone(),
                    });
                }
                self.send(Event::Update(AppUpdate::Ready(version.clone())));
                self.note(format!(
                    "DiscVault {version} is ready. It installs the next time DiscVault starts, or now: Settings, Restart to update."
                ));
            }
            Ok(Err(e)) => {
                self.send(Event::Update(AppUpdate::Idle));
                if asked {
                    self.problem(format!("Couldn't download the update: {}", short_error(&e.to_string())));
                }
            }
            Err(_) => self.send(Event::Update(AppUpdate::Idle)),
        }
    }

    /// Not installed with Setup: say a newer version exists and where.
    async fn check_release_page(&self, asked: bool) {
        let current = env!("CARGO_PKG_VERSION");
        match update::newer_release(update::GITHUB_API, update::REPO, current).await {
            Ok(Some(release)) => {
                self.note(format!(
                    "DiscVault {} is out. Get it from the Releases page on GitHub.",
                    release.version
                ));
                if asked {
                    open_in_browser(&release.url);
                }
            }
            Ok(None) if asked => self.note(format!("DiscVault {current} is the newest version.")),
            Ok(None) => {}
            Err(e) if asked => self.problem(e.to_string()),
            Err(_) => {}
        }
    }

    /// Hands the downloaded version to the installer, which waits for this
    /// window to close, installs it and starts DiscVault again.
    async fn restart_to_update(&self) {
        let Some(ready) = self.update.lock().ok().and_then(|u| u.clone()) else {
            return;
        };
        let started = tokio::task::spawn_blocking(move || {
            ready
                .manager
                .wait_exit_then_apply_updates(ready.asset.clone(), false, true, Vec::<String>::new())
        })
        .await;
        match started {
            Ok(Ok(())) => self.send(Event::Update(AppUpdate::Restarting)),
            Ok(Err(e)) => self.problem(format!(
                "Couldn't start the update ({}). It installs the next time DiscVault starts.",
                short_error(&e.to_string())
            )),
            Err(_) => self.problem("Couldn't start the update. It installs the next time DiscVault starts."),
        }
    }
}

/// The first line of an installer error, kept short for the status bar.
fn short_error(e: &str) -> String {
    let line = e.lines().next().unwrap_or("unknown error").trim();
    let mut out: String = line.chars().take(160).collect();
    if line.chars().count() > 160 {
        out.push('…');
    }
    out
}

/// Discord refused this one message for good; the queue parked its file.
fn is_permanent(e: &DeleteError) -> bool {
    matches!(e, DeleteError::Webhook(w) if !w.is_temporary())
}

/// Speed since a transfer (re)started, once it has run for a second.
struct Speed {
    /// When counting began, and the bytes already done then.
    start: std::sync::OnceLock<(Instant, u64)>,
}

impl Speed {
    fn new(from: u64) -> Self {
        let start = std::sync::OnceLock::new();
        let _ = start.set((Instant::now(), from));
        Self { start }
    }

    /// Counts from the first progress it is shown. A resumed download first
    /// reports the pieces it kept from its `.part` file; counting those as just
    /// fetched showed hundreds of MB/s and "2 s left".
    fn from_first_report() -> Self {
        Self {
            start: std::sync::OnceLock::new(),
        }
    }

    fn at(&self, done: u64) -> u64 {
        let (since, from) = *self.start.get_or_init(|| (Instant::now(), done));
        let secs = since.elapsed().as_secs_f64();
        if secs < 1.0 {
            0
        } else {
            (done.saturating_sub(from) as f64 / secs) as u64
        }
    }
}

/// Opens a link in the default browser, or with `DISCVAULT_BROWSER` when set
/// (a program given the link as its argument, like `$BROWSER` elsewhere).
fn open_in_browser(url: &str) {
    let opened = match std::env::var("DISCVAULT_BROWSER") {
        Ok(program) if !program.trim().is_empty() => open::with_detached(url, program.trim()),
        _ => open::that_detached(url),
    };
    if let Err(e) = opened {
        tracing::warn!("couldn't open the browser: {e}");
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

/// Bytes of the pieces already in Discord.
fn done_bytes(job: &UploadJob) -> u64 {
    (job.done.len() as u64 * job.piece_size).min(job.size)
}

/// How the sidebar and Settings name the vault channel. The server knows the
/// channel by id only, so this says when it was connected.
fn vault_label(v: &VaultInfo) -> String {
    format!("Connected {}", day(&v.connected_at))
}

/// "2026-12-14T10:00:00Z" -> "14 Dec 2026"; anything else as it came.
pub fn day(rfc3339: &str) -> String {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let parts: Vec<&str> = rfc3339.get(..10).unwrap_or("").split('-').collect();
    match parts.as_slice() {
        [y, m, d] => match (m.parse::<usize>(), d.parse::<u32>()) {
            (Ok(m @ 1..=12), Ok(d)) if y.len() == 4 => format!("{d} {} {y}", MONTHS[m - 1]),
            _ => rfc3339.to_owned(),
        },
        _ => rfc3339.to_owned(),
    }
}

/// Library entries as the screens show them, in the order given.
pub fn rows(files: &[LibraryFile]) -> Vec<FileRow> {
    files
        .iter()
        .map(|f| {
            let m = &f.manifest;
            let mut row = FileRow::new(&m.file_id, &m.title, m.size, &day(&f.added_at));
            row.pieces = m.total_chunks;
            row.elsewhere = f.posted_by != PostedBy::ThisVault;
            row.can_delete = f.can_delete;
            row
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_read_like_explorer() {
        assert_eq!(day("2026-12-14T10:00:00.000Z"), "14 Dec 2026");
        assert_eq!(day("2026-01-05"), "5 Jan 2026");
        assert_eq!(day("yesterday"), "yesterday");
        assert_eq!(day("2026-13-01"), "2026-13-01");
    }

    fn entry(id: &str, title: &str, size: u64, by: PostedBy, can_delete: bool, added: &str) -> LibraryFile {
        let total = vault_core::piece_count(size, vault_core::PIECE_SIZE);
        LibraryFile {
            manifest: vault_core::Manifest {
                version: 1,
                file_id: id.into(),
                title: title.into(),
                original_filename: title.into(),
                size,
                mime_type: "application/octet-stream".into(),
                chunk_size: vault_core::PIECE_SIZE,
                total_chunks: total,
                file_sha256: String::new(),
                created_at: added.into(),
                chunks: vec![],
            },
            posted_by: by,
            can_delete,
            added_at: added.into(),
        }
    }

    #[test]
    fn library_entries_become_rows() {
        let files = [
            entry(
                "a",
                "film.mkv",
                30_000_000,
                PostedBy::ThisVault,
                true,
                "2026-12-14T09:00:00Z",
            ),
            entry("b", "old.zip", 5, PostedBy::OldVault, true, "2026-11-02T09:00:00Z"),
            entry("c", "shared.pdf", 10, PostedBy::Bot, false, "2026-10-01T09:00:00Z"),
        ];
        let rows = rows(&files);
        assert_eq!(rows.len(), 3);
        assert_eq!(
            (rows[0].id.as_str(), rows[0].pieces, rows[0].elsewhere),
            ("a", 4, false)
        );
        assert_eq!(rows[0].added, "14 Dec 2026");
        assert!(
            rows[1].elsewhere && rows[1].can_delete,
            "an older channel's file can still be deleted"
        );
        assert!(rows[2].elsewhere && !rows[2].can_delete);
    }

    #[test]
    fn speed_waits_a_second() {
        let s = Speed::new(0);
        assert_eq!(s.at(5_000_000), 0);
    }

    #[test]
    fn a_resumed_download_counts_from_what_it_kept() {
        let s = Speed::from_first_report();
        assert_eq!(s.at(2_000_000_000), 0, "the kept bytes set the start");
        let (since, from) = *s.start.get().unwrap();
        assert_eq!(from, 2_000_000_000);
        assert!(since.elapsed().as_secs_f64() < 1.0);
    }
}
