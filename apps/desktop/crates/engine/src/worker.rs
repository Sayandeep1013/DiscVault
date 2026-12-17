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
    time::{Duration, Instant},
};

use vault_core::{
    api::{
        direct_webhook, vault_for_guild, ApiClient, ApiError, Invite, LibraryFile, Member, PostedBy, Removal, Role,
        Server, ServerLinks, Session, VaultInfo,
    },
    browser::{self, FlowError, BROWSER_WAIT},
    delete::{DeleteError, DeleteQueue, PendingDelete},
    download::{DownloadEngine, DownloadError, Links, WebhookLinks},
    update,
    upload::{self, UploadEngine, UploadError, UploadJob},
    webhook::{WebhookClient, WebhookUrl},
};

use crate::{
    folders::{self, Folders},
    model::{
        Account, AppUpdate, DialogKind, Direction, FileRow, FolderEvent, Gate, InviteRow, JoinPreview, MemberRow,
        Secret, ServerTile, Status, Step, TransferRow, TransferState,
    },
    platform, store,
};

/// Said while the list of servers couldn't be read: an upload would have to
/// guess which server it goes into.
pub const SERVERS_UNKNOWN: &str = "Couldn't read your servers. Try again in a moment.";
/// At the end of a sign-in, folder batches get this long to stop.
const FOLDER_SETTLE: Duration = Duration::from_secs(20);

/// The server's 404 for a webhook that isn't this account's (any other 404
/// there is a DiscVault server without that route yet).
const WEBHOOK_NOT_FOUND: &str = "Webhook not found";

/// Work started from inside itself, with its `Send` spelled out.
type Later = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

/// Where Setup-installed copies look for new versions.
/// Where installed copies find updates: the files of the newest GitHub
/// release, through GitHub's "latest" links. No GitHub API call (and so no
/// hourly limit). Only desktop versions are marked as the latest release.
const UPDATE_FEED: &str = "https://github.com/Sayandeep1013/DiscVault/releases/latest/download";
/// Every request of the updater ends by then, finished or not. Without it a
/// stalled connection left "Checking…" or "Downloading…" on screen for good.
const UPDATE_REQUEST_LIMIT: Duration = Duration::from_secs(10 * 60);
/// Looking for a new version gives up after this.
const UPDATE_CHECK_LIMIT: Duration = Duration::from_secs(45);
/// A download that moves no further for this long is given up.
const UPDATE_STALL_LIMIT: Duration = Duration::from_secs(90);

/// Called after each event is sent, so the window shows it (the egui app
/// asks for a repaint). Tests and the headless drivers pass `Arc::new(|| {})`.
pub type Waker = Arc<dyn Fn() + Send + Sync>;

/// Where a worker's events go: the window's channel, or (one worker per
/// account) the accounts engine, which tags each with its account. False: no
/// one is listening any more.
pub(crate) type Sink = Box<dyn Fn(Event) -> bool + Send + Sync>;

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
    /// Into the newest vault's server, at the top level.
    Upload(Vec<PathBuf>),
    /// Into a shared server's folder (`""`: the top level).
    UploadTo {
        paths: Vec<PathBuf>,
        server: String,
        folder: String,
    },
    Download {
        id: String,
        dest: PathBuf,
    },
    Delete(String),
    /// Read the account, its servers and library again (another account
    /// may have added files to a shared server).
    Refresh,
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
    Members(String),
    RemoveMember {
        server: String,
        user: String,
    },
    Leave(String),
    Invites(String),
    MakeInvite {
        server: String,
        days: Option<u32>,
    },
    RevokeInvite {
        server: String,
        hint: String,
    },
    PreviewInvite(Secret),
    AcceptInvite(Secret),
    EditFile {
        id: String,
        title: Option<String>,
        folder: Option<String>,
    },
    RenameServer {
        server: String,
        name: String,
    },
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
    Servers(Vec<ServerTile>),
    Members {
        server: String,
        members: Vec<MemberRow>,
    },
    Invites {
        server: String,
        invites: Vec<InviteRow>,
    },
    /// A new invite link, shown this once.
    InviteMade {
        server: String,
        link: Secret,
    },
    JoinFound {
        code: Secret,
        preview: JoinPreview,
    },
    Joined(String),
    Left(String),
    Renamed(String),
    /// What went wrong, for the dialog that asked (dropped if it closed, or
    /// moved on): `about` is the server id, or for Join the invite code.
    DialogProblem {
        kind: DialogKind,
        about: Secret,
        message: String,
    },
    /// The servers couldn't be read and none are known from before: uploads wait.
    ServersUnknown(bool),
    /// A whole-folder upload or download (`Worker::folders`) moved on.
    Folder(FolderEvent),
}

/// The window's end of the worker.
pub struct Worker {
    /// Whole-folder uploads and downloads on this worker's sign-in.
    folders: Folders,
    commands: tokio::sync::mpsc::UnboundedSender<Cmd>,
    pub events: mpsc::Receiver<Event>,
    runtime: tokio::runtime::Runtime,
}

/// Sends commands to the worker from any thread (the Tauri shell's commands
/// run on several). Cheap to clone.
#[derive(Clone)]
pub struct Commands(tokio::sync::mpsc::UnboundedSender<Cmd>);

impl Commands {
    pub fn send(&self, cmd: Cmd) {
        let _ = self.0.send(cmd);
    }
}

impl Worker {
    pub fn start(wake: Waker, dir: PathBuf, pieces_at_once: u8) -> std::io::Result<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("discvault-worker")
            .enable_all()
            .build()?;
        let (commands, mut inbox) = tokio::sync::mpsc::unbounded_channel();
        let (out, events) = mpsc::channel();
        let hands = Arc::new(Hands::new(wake, out, dir, pieces_at_once));
        let folders = Folders::new(Arc::new(FolderHost(hands.clone())), runtime.handle().clone());
        runtime.spawn(async move {
            while let Some(cmd) = inbox.recv().await {
                let hands = hands.clone();
                tokio::spawn(async move { hands.handle(cmd).await });
            }
        });
        Ok(Self {
            folders,
            commands,
            events,
            runtime,
        })
    }

    pub fn send(&self, cmd: Cmd) {
        let _ = self.commands.send(cmd);
    }

    /// A sender that can live elsewhere, while this end keeps reading events.
    pub fn commands(&self) -> Commands {
        Commands(self.commands.clone())
    }

    /// The worker's runtime, so a host (Tauri's `async_runtime::set`) can share
    /// it instead of starting its own. It runs as long as this `Worker` lives.
    pub fn handle(&self) -> tokio::runtime::Handle {
        self.runtime.handle().clone()
    }

    /// Whole-folder uploads and downloads (T3). Their events come as
    /// [`Event::Folder`]; signing out cancels them.
    pub fn folders(&self) -> Folders {
        self.folders.clone()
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
    /// The newest vault (the only one before shared servers).
    vault: Option<VaultInfo>,
    /// Every active vault, one per Discord server.
    vaults: Vec<VaultInfo>,
    /// The servers as last read; `None` before the first read and on a
    /// DiscVault server without shared servers.
    servers: Option<Vec<Server>>,
    /// The DiscVault server has no shared servers (its `/servers` was a 404
    /// on two reads in a row): one vault, one implicit server.
    older_server: bool,
    /// `/servers` answered 404 this many reads in a row.
    older_404s: u8,
    /// Each refresh takes the next number; one that started before the last
    /// applied change (a newer refresh, or leaving a server here) is dropped.
    refresh_seq: u64,
    applied_seq: u64,
    /// Webhooks of vaults this account no longer has (it left that Discord
    /// server, was removed, or changed channel), kept in memory only until
    /// what they posted for cancelled uploads is removed.
    retiring: Vec<WebhookUrl>,
    has_bot_vault: bool,
    /// The account's picture, as the server last said.
    avatar: Option<String>,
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
    /// Deletes were asked for while they ran: go round once more.
    deletes_again: bool,
    /// Goes up each time the sign-in ends; work that started under an older
    /// one doesn't write its results back.
    epoch: u64,
}

pub(crate) struct Hands {
    wake: Waker,
    out: Sink,
    dir: PathBuf,
    api: Arc<ApiClient>,
    state: Mutex<State>,
    deletes: tokio::sync::Mutex<Option<DeleteQueue>>,
    /// A downloaded new version, waiting to be installed.
    update: Mutex<Option<Downloaded>>,
    /// A check or download is under way.
    updating: AtomicBool,
    /// Stops the deletes after the message in flight (the sign-in ended).
    halt_deletes: AtomicBool,
    /// Discord's API base, for tests; `None`: discord.com.
    discord_api: Option<String>,
    /// Where this account's sign-in is saved (Credential Manager); `None` in
    /// tests, which never touch it.
    slot: Option<platform::SessionSlot>,
    /// Whole-folder uploads and downloads of this account's sign-in (`folders.rs`).
    pub(crate) folder_batches: folders::Batches,
}

/// A new version on disk and the installer's handle to it.
#[derive(Clone)]
struct Downloaded {
    manager: velopack::UpdateManager,
    asset: velopack::VelopackAsset,
}

impl Hands {
    fn new(wake: Waker, out: mpsc::Sender<Event>, dir: PathBuf, pieces_at_once: u8) -> Self {
        #[cfg(feature = "test-hooks")]
        if let Some(server) = test_hooks::server() {
            let api = ApiClient::with_base(&server, Duration::from_secs(10));
            return Self {
                slot: Some(Self::legacy_slot()),
                ..Self::with(wake, out, dir, pieces_at_once, api, test_hooks::discord_api())
            };
        }
        Self {
            slot: Some(Self::legacy_slot()),
            ..Self::with(wake, out, dir, pieces_at_once, ApiClient::new(), None)
        }
    }

    /// The 0.1.x sign-in's slot (or, in a CI build with
    /// `DISCVAULT_TEST_SESSION`, a made-up one kept in memory).
    fn legacy_slot() -> platform::SessionSlot {
        #[cfg(feature = "test-hooks")]
        if let Some(token) = test_hooks::session() {
            use platform::CredentialStore;
            let memory = platform::MemoryCredentials::default();
            let _ = memory.write("test", &token);
            return platform::SessionSlot::new(Arc::new(memory), "test");
        }
        platform::SessionSlot::legacy()
    }

    /// One account's worker in the accounts engine: its own files in `dir`,
    /// its own saved sign-in, and the shared DiscVault client (every request
    /// carries this account's session, so nothing mixes).
    pub(crate) fn for_account(
        out: Sink,
        dir: PathBuf,
        pieces_at_once: u8,
        api: Arc<ApiClient>,
        slot: Option<platform::SessionSlot>,
        discord_api: Option<String>,
    ) -> Self {
        Self {
            slot,
            ..Self::build(Arc::new(|| {}), out, dir, pieces_at_once, api, discord_api)
        }
    }

    /// Who is signed in, once the server said: user id, name and picture.
    pub(crate) fn who(&self) -> Option<(String, String, Option<String>)> {
        let st = self.state();
        let id = st.user_id.clone()?;
        Some((id, st.username.clone(), st.avatar.clone()))
    }

    /// `discord_api`: another Discord API base (tests); the saved sign-in
    /// isn't touched.
    fn with(
        wake: Waker,
        out: mpsc::Sender<Event>,
        dir: PathBuf,
        pieces_at_once: u8,
        api: ApiClient,
        discord_api: Option<String>,
    ) -> Self {
        let out = Mutex::new(out);
        let sink: Sink = Box::new(move |e| out.lock().map(|out| out.send(e).is_ok()).unwrap_or(false));
        Self::build(wake, sink, dir, pieces_at_once, Arc::new(api), discord_api)
    }

    fn build(
        wake: Waker,
        out: Sink,
        dir: PathBuf,
        pieces_at_once: u8,
        api: Arc<ApiClient>,
        discord_api: Option<String>,
    ) -> Self {
        Self {
            wake,
            out,
            dir,
            api,
            state: Mutex::new(State {
                pieces_at_once: pieces_at_once.clamp(1, 3),
                ..Default::default()
            }),
            deletes: tokio::sync::Mutex::new(None),
            update: Mutex::new(None),
            updating: AtomicBool::new(false),
            halt_deletes: AtomicBool::new(false),
            discord_api,
            slot: None,
            folder_batches: Default::default(),
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn send(&self, e: Event) {
        if (self.out)(e) {
            (self.wake)();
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
        let api = self.discord_api.clone();
        st.hooks
            .get_or_insert_with(|| {
                Arc::new(match api {
                    Some(api) => WebhookClient::with_api(&api, n).with_backoff_base(Duration::from_millis(10)),
                    None => WebhookClient::new(n),
                })
            })
            .clone()
    }

    fn session(&self) -> Option<Session> {
        self.state().session.clone()
    }

    /// The vault channel to post into a Discord server with (`None`: the
    /// newest vault), when it has one the app can post to. On a DiscVault
    /// server without shared servers it is always the one vault.
    fn vault_for(&self, guild: Option<&str>) -> Option<(Session, VaultInfo, WebhookUrl)> {
        let st = self.state();
        let session = st.session.clone()?;
        let vault = match guild {
            Some(g) => vault_for_guild(&st.vaults, g)
                .cloned()
                .or_else(|| st.vault.clone().filter(|_| st.older_server)),
            None => st.vault.clone(),
        }?;
        let hook = vault.webhook.clone()?;
        Some((session, vault, hook))
    }

    /// The Discord server to upload into for a DiscVault server.
    fn guild_of(&self, server: &str) -> Result<Option<String>, String> {
        let st = self.state();
        guild_for(st.servers.as_deref(), st.older_server, server)
    }

    /// Uploads wait while the servers are unknown: they'd have to guess.
    fn servers_unknown(&self) -> bool {
        let st = self.state();
        servers_unknown(&st)
    }

    pub(crate) async fn handle(self: Arc<Self>, cmd: Cmd) {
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
                if self.servers_unknown() {
                    self.problem(SERVERS_UNKNOWN);
                    return;
                }
                for path in paths {
                    let me = self.clone();
                    tokio::spawn(async move { me.upload_new(path, None, String::new()).await });
                }
            }
            Cmd::UploadTo { paths, server, folder } => {
                let guild = match self.guild_of(&server) {
                    Ok(g) => g,
                    Err(msg) => {
                        self.problem(msg);
                        return;
                    }
                };
                for path in paths {
                    let (me, guild, folder) = (self.clone(), guild.clone(), folder.clone());
                    tokio::spawn(async move { me.upload_new(path, guild, folder).await });
                }
            }
            Cmd::Download { id, dest } => {
                self.state().downloads.insert(id.clone(), dest);
                self.save_downloads();
                self.download(id).await;
            }
            Cmd::Delete(id) => self.delete(id).await,
            Cmd::Refresh => self.refresh().await,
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
            Cmd::Members(server) => self.members(server).await,
            Cmd::RemoveMember { server, user } => self.remove_member(server, user).await,
            Cmd::Leave(server) => self.leave(server).await,
            Cmd::Invites(server) => self.invites(server).await,
            Cmd::MakeInvite { server, days } => self.make_invite(server, days).await,
            Cmd::RevokeInvite { server, hint } => self.revoke_invite(server, hint).await,
            Cmd::PreviewInvite(code) => self.preview_invite(code).await,
            Cmd::AcceptInvite(code) => self.accept_invite(code).await,
            Cmd::EditFile { id, title, folder } => self.edit_file(id, title, folder).await,
            Cmd::RenameServer { server, name } => self.rename_server(server, name).await,
        }
    }

    // ------------------------------------------------------------ signing in

    async fn start(self: &Arc<Self>) {
        let jobs = upload::saved_jobs(&store::transfers_dir(&self.dir)).await;
        let saved = self.slot.as_ref().map(platform::SessionSlot::lookup);
        if let Some(Err(e)) = &saved {
            // Credential Manager couldn't say: that's not a sign-out, so this
            // account's unfinished uploads and delete list stay for next time
            tracing::warn!("couldn't read the saved sign-in: {e}");
            self.gate(Gate::Welcome(Step::Failed(format!(
                "{e}. Your files are safe: restart DiscVault to try again."
            ))));
            return;
        }
        let Some(token) = saved.and_then(Result::ok).flatten() else {
            // unfinished uploads belong to whoever signed out; never post them elsewhere
            for job in jobs {
                upload::forget_job(&store::transfers_dir(&self.dir), &job.file_id).await;
            }
            // and so are its deletes, as at sign-out
            self.drop_deletes().await;
            self.gate(Gate::Welcome(Step::Idle));
            // Wake the free server now, while the welcome screen is read, so
            // Sign in doesn't start with a minute of "Waking up DiscVault…".
            let me = self.clone();
            tokio::spawn(async move {
                let _ = me.api.wake().await;
            });
            return;
        };
        self.state().session = Some(Session::new(token));
        if let Some(cache) = store::load_cache(&self.dir) {
            self.send(Event::Account(Some(Account {
                username: cache.username.clone(),
                vault: cache.vault.clone(),
            })));
            self.send(Event::Servers(tiles(
                cache.servers.as_deref(),
                &cache.files,
                cache.vault.is_some(),
            )));
            self.send(Event::Files(rows(&cache.files, None)));
            let mut st = self.state();
            st.username = cache.username;
            st.library = cache.files;
            // what to keep showing if the first read of the servers fails
            st.servers = cache.servers;
        }
        let unknown = self.servers_unknown();
        self.send(Event::ServersUnknown(unknown));
        self.gate(Gate::Ready);
        self.refresh().await;
        // only this account's unfinished uploads; offline, the saved sign-in is
        // the account that made them (sign-out and an ended sign-in forget them)
        let me = self.state().user_id.clone();
        let mut waiting = 0;
        let mut troubled = 0;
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
            // Its file moved or changed since: say so now, never a Resume that can't work
            let problem = if job.is_posted() { None } else { source_problem(&job) };
            let state = match &problem {
                Some(p) => TransferState::Failed {
                    done,
                    message: p.words(&job),
                },
                None => TransferState::Paused { done },
            };
            self.row(&row, &job.title, job.size, Direction::Up, state);
            if job.is_posted() {
                // plan 5: only saving to the library is left; retried by itself
                finishing.push(job.file_id.clone());
            } else if problem.is_some() {
                troubled += 1;
            } else {
                waiting += 1;
            }
            if problem == Some(SourceProblem::Changed) {
                // Try again starts it over with the file as it is now
                self.state().restart.insert(job.file_id.clone());
            }
            self.state().uploads.insert(job.file_id.clone(), job);
        }
        for id in finishing {
            let me = self.clone();
            tokio::spawn(async move { me.run_upload(id).await });
        }
        let downloads = self.restore_downloads(me.as_deref());
        match (waiting, downloads) {
            (0, 0) if troubled == 1 => {
                self.note("1 upload was interrupted, and its file moved or changed since. See Transfers.")
            }
            (0, 0) if troubled > 1 => self.note(format!(
                "{troubled} uploads were interrupted, and their files moved or changed since. See Transfers."
            )),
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
                if let Some(Err(e)) = self.slot.as_ref().map(|slot| slot.save(session.secret())) {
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
        let (session, seq, epoch) = {
            let mut st = self.state();
            st.refresh_seq += 1;
            (st.session.clone(), st.refresh_seq, st.epoch)
        };
        let Some(s) = session else {
            self.gate(Gate::Welcome(Step::Idle));
            return;
        };
        self.status(Status::Updating);
        let fresh = async {
            let me = self.api.me(&s).await?;
            let vault = self.api.vault(&s).await?;
            let files = self.api.library(&s).await?;
            // a DiscVault server without shared servers answers 404; any other
            // failure keeps the servers as they were, and the rest still applies
            let servers = match self.api.servers(&s).await {
                Ok(list) => ServersReply::List(list),
                Err(ApiError::NotFound(_)) => ServersReply::Older,
                Err(ApiError::SignedOut) => return Err(ApiError::SignedOut),
                Err(e) => ServersReply::Failed(e),
            };
            Ok::<_, ApiError>((me, vault, files, servers))
        };
        let fresh = fresh.await;
        {
            let st = self.state();
            if st.epoch != epoch {
                return;
            }
            if seq <= st.applied_seq && !matches!(fresh, Err(ApiError::SignedOut)) {
                // something newer is already on screen
                return;
            }
        }
        let (me, vault, mut files, servers_reply) = match fresh {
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
        let vaults = vault.all();
        let has_vault = !vaults.is_empty();
        let hook_ids = |v: &[VaultInfo]| v.iter().map(|v| v.webhook_id.clone()).collect::<Vec<_>>();
        let applied = {
            let mut st = self.state();
            // checked again under the lock that applies it
            if st.epoch != epoch || seq <= st.applied_seq {
                return;
            }
            st.applied_seq = seq;
            let (servers, servers_problem, read_again) = apply_servers(&mut st, servers_reply);
            // vaults about to disappear (left, removed, or a changed channel):
            // their webhooks stay known in memory until their pieces are removed
            let gone = gone_vaults(&st.vaults, st.vault.as_ref(), &vaults);
            keep_retiring(&mut st.retiring, &gone);
            // uploads into a Discord server this account has no vault in anymore stop
            let stop: Vec<String> = if st.older_server {
                Vec::new()
            } else {
                let mut g: Vec<String> = gone
                    .iter()
                    .filter(|v| !vaults.iter().any(|n| n.guild_id == v.guild_id))
                    .map(|v| v.guild_id.clone())
                    .collect();
                g.sort();
                g.dedup();
                g
            };
            st.user_id = Some(me.user_id.clone());
            st.username = me.username.clone();
            st.avatar = me.avatar_url.clone();
            st.has_bot_vault = vault.has_bot_vault;
            if hook_ids(&st.vaults) != hook_ids(&vaults)
                || st.vault.as_ref().map(|v| &v.webhook_id) != vault.vault.as_ref().map(|v| &v.webhook_id)
            {
                // a different channel: a new client, so nothing aimed at the old one runs on
                st.hooks = None;
            }
            st.vault = vault.vault;
            st.vaults = vaults;
            st.servers = servers.clone();
            st.library = files.clone();
            let unknown = servers_unknown(&st);
            (
                st.gate.clone(),
                servers,
                servers_problem,
                !gone.is_empty() || !stop.is_empty(),
                stop,
                unknown,
                read_again,
            )
        };
        let (gate_now, servers, servers_problem, retiring, stop, unknown, read_again) = applied;
        // a member who only downloads has no vault, and still gets the library
        let has_servers = servers.as_ref().is_some_and(|list| !list.is_empty());
        let _ = store::save_cache(
            &self.dir,
            &store::Cache {
                username: me.username,
                vault: label,
                files: files.clone(),
                servers: servers.clone(),
            },
        );
        self.send(Event::Account(Some(account)));
        self.send(Event::Servers(tiles(servers.as_deref(), &files, has_vault)));
        self.send(Event::ServersUnknown(unknown));
        self.send(Event::Files(rows(&files, Some(&me.user_id))));
        match servers_problem {
            Some(e) => self.problem(format!("Couldn't read your servers: {e}")),
            None => self.status(Status::Quiet),
        }
        if retiring {
            // in the background: removing what was posted can take a while,
            // and nothing here waits on it
            let me = self.clone();
            tokio::spawn(async move { me.retire(stop).await });
        }
        if read_again {
            // one 404 from /servers: ask again before believing it
            tokio::spawn(self.clone().refresh_later(Duration::from_secs(3)));
        }
        // never interrupt a browser wait for the channel
        let busy_choosing = matches!(
            gate_now,
            Some(Gate::ChooseChannel(Step::Waking | Step::WaitingForBrowser))
        );
        let has_bot_vault = self.state().has_bot_vault;
        if !busy_choosing {
            if has_vault || has_bot_vault || has_servers {
                self.gate(Gate::Ready);
            } else {
                self.gate(Gate::ChooseChannel(Step::Idle));
            }
        }
    }

    /// A refresh after `pause`. Boxed with its `Send` spelled out: a refresh
    /// can start one, and the compiler can't see through that loop.
    fn refresh_later(self: Arc<Self>, pause: Duration) -> Later {
        Box::pin(async move {
            tokio::time::sleep(pause).await;
            self.refresh().await;
        })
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
                    servers: st.servers.clone(),
                }
            };
            let me = self.state().user_id.clone();
            let _ = store::save_cache(&self.dir, &cache);
            self.send(Event::Files(rows(&files, me.as_deref())));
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
        let left = self.end_sign_in().await;
        self.gate(Gate::Welcome(Step::Idle));
        match left {
            0 => self.status(Status::Quiet),
            1 => self.note("Signed out. 1 file was still being removed from Discord: what's left of it stays there."),
            n => self.note(format!(
                "Signed out. {n} files were still being removed from Discord: what's left of them stays there."
            )),
        }
    }

    /// The delete list goes with the account that made it: what it still had
    /// to remove stays in Discord. Returns how many files that was.
    async fn drop_deletes(&self) -> usize {
        // a delete under way stops after its message in flight
        self.halt_deletes.store(true, Ordering::SeqCst);
        let dropped: Vec<String> = {
            let mut q = self.deletes.lock().await;
            if q.is_none() {
                *q = Some(DeleteQueue::load(&store::deletes_file(&self.dir)).await);
            }
            match q.as_mut() {
                Some(queue) => {
                    let ids = queue.items.iter().map(|i| i.file_id.clone()).collect();
                    if let Err(e) = queue.clear().await {
                        tracing::warn!("couldn't empty the delete list: {e}");
                    }
                    ids
                }
                None => Vec::new(),
            }
        };
        self.halt_deletes.store(false, Ordering::SeqCst);
        for id in &dropped {
            self.gone(&format!("del:{id}"));
        }
        dropped.len()
    }

    /// The sign-in is over (signed out, or the server ended it): every transfer
    /// stops and is thrown away, and nothing of this account stays on the PC,
    /// its delete list included. Returns how many deletes were dropped.
    async fn end_sign_in(self: &Arc<Self>) -> usize {
        // the delete list goes with the account: a delete under way stops
        // after its message in flight, and none starts from here on (what is
        // listed below is only counted, never removed)
        self.halt_deletes.store(true, Ordering::SeqCst);
        // folder batches stop too and throw their half-sent files away; what
        // they can't remove now stays on this account's list (below), so they
        // get a moment to finish before the list goes. None starts meanwhile.
        self.folder_batches.close();
        if !self.folder_batches.settle(FOLDER_SETTLE).await {
            tracing::warn!("folder batches were still stopping at the end of the sign-in");
        }
        self.folder_batches.cancel_all();
        // half-sent folder files of stopped batches or earlier runs: their
        // pieces join the delete list, which goes with the account. One whose
        // save reached the drive (its answer didn't) is the drive's file now:
        // its pieces stay.
        let jobs_dir = self.dir.join(folders::JOBS_DIR);
        let jobs = upload::saved_jobs(&jobs_dir).await;
        let session = self.state().session.clone();
        let in_drive: Option<HashSet<String>> = match (jobs.iter().any(|j| j.posted.is_some()), session) {
            (false, _) => Some(HashSet::new()),
            (true, Some(s)) => self
                .api
                .library(&s)
                .await
                .ok()
                .map(|files| files.into_iter().map(|f| f.manifest.file_id).collect()),
            (true, None) => None,
        };
        for job in jobs {
            let saved = match (&job.posted, &in_drive) {
                (None, _) => false,
                (Some(_), Some(ids)) => ids.contains(&job.file_id),
                // can't tell: its pieces stay in Discord rather than maybe break a file
                (Some(_), None) => true,
            };
            if saved {
                continue;
            }
            if let Some(pending) = folders::pending_delete(&job) {
                self.queue_delete(pending).await;
            }
        }
        let _ = tokio::fs::remove_dir_all(&jobs_dir).await;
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
        if let Some(slot) = &self.slot {
            slot.forget();
        }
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
        let dropped = self.drop_deletes().await;
        self.folder_batches.open();
        self.send(Event::Account(None));
        self.send(Event::Servers(Vec::new()));
        self.send(Event::ServersUnknown(false));
        self.send(Event::Files(Vec::new()));
        dropped
    }

    // ------------------------------------------------------------ uploads

    /// `guild`: the Discord server whose vault posts it (`None`: the newest
    /// vault); `folder`: where in its server it goes.
    async fn upload_new(self: &Arc<Self>, path: PathBuf, guild: Option<String>, folder: String) {
        let name = file_name(&path);
        if path.is_dir() {
            self.problem(format!("{name} is a folder. Drop the files inside it instead."));
            return;
        }
        let Some((_, vault, hook)) = self.vault_for(guild.as_deref()) else {
            self.problem("Choose a vault channel first: Settings, Vault channel.");
            return;
        };
        let engine = self.upload_engine(&vault, hook).with_folder(&folder);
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
        // its file moved or changed while it waited: say so in words
        let problem = if job.is_posted() { None } else { source_problem(&job) };
        if let Some(problem) = problem {
            self.end(&row);
            if problem == SourceProblem::Changed {
                self.state().restart.insert(id.clone());
            }
            let state = TransferState::Failed {
                done: done_bytes(&job),
                message: problem.words(&job),
            };
            self.row(&row, &name, size, Direction::Up, state);
            return;
        }
        let Some((session, vault, hook)) = self.vault_for(Some(&job.guild_id)) else {
            self.end(&row);
            // shared servers, and no vault in that Discord server anymore: it
            // can't go on, and its webhook isn't known to remove what it posted
            let gone = {
                let st = self.state();
                !st.older_server && st.servers.is_some() && !st.vaults.iter().any(|v| v.guild_id == job.guild_id)
            };
            let done = done_bytes(&job);
            let state = if gone {
                TransferState::Stopped {
                    done,
                    message: "You're no longer in this server, or its vault channel was turned off. Cancel drops it."
                        .into(),
                }
            } else {
                TransferState::Failed {
                    done,
                    message: "Choose a vault channel first: Settings, Vault channel.".into(),
                }
            };
            self.row(&row, &name, size, Direction::Up, state);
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
        // a server without shared servers is sent what it always got
        let guild = if self.state().older_server {
            None
        } else {
            Some(job.guild_id.clone())
        };
        // removed from that server, or left it: only Cancel is left
        let mut stopped = false;
        let result = match result {
            Ok(up) => match self
                .api
                .save_file_to(
                    &session,
                    &up.manifest,
                    Some(&up.manifest_message_id),
                    guild.as_deref(),
                    &job.folder,
                )
                .await
            {
                Ok(()) => Ok(()),
                Err(ApiError::Conflict(_)) => {
                    self.state().restart.insert(id.clone());
                    Err("Your library already has a file with this id. Try again starts it over.".to_owned())
                }
                Err(ApiError::Forbidden(_)) => {
                    stopped = true;
                    Err("You're no longer in this server. Cancel removes what was uploaded.".to_owned())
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
        {
            // a finished upload leaves the list before anything is awaited, so
            // nothing in between (a Resume, a leave) sees it as still waiting
            let mut st = self.state();
            if result.is_ok() {
                st.uploads.remove(&id);
            }
            st.running.remove(&row);
        }
        match result {
            Ok(()) => {
                self.gone(&row);
                upload::forget_job(&store::transfers_dir(&self.dir), &id).await;
                self.note(format!("Uploaded {name}."));
                self.refresh_library().await;
            }
            Err(_) if cancelled() => self.drop_upload(&id, Some(job)).await,
            Err(message) if stopped => self.row(
                &row,
                &name,
                size,
                Direction::Up,
                TransferState::Stopped { done, message },
            ),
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
        // the job leaves the list only once its delete is queued, so a
        // retiring webhook isn't forgotten in between
        let job = self.state().uploads.get(id).cloned().or(known);
        self.state().restart.remove(id);
        upload::forget_job(&store::transfers_dir(&self.dir), id).await;
        self.gone(&row);
        let mut message_ids: Vec<String> = Vec::new();
        if let Some(job) = &job {
            message_ids.extend(job.done.values().map(|p| p.message_id.clone()));
            message_ids.extend(job.posted.as_ref().map(|p| p.message_id.clone()));
        }
        let queued = match job {
            Some(job) if !message_ids.is_empty() => {
                let pending = PendingDelete {
                    file_id: job.file_id.clone(),
                    title: job.title.clone(),
                    webhook_id: job.webhook_id.clone(),
                    total: message_ids.len(),
                    message_ids,
                    parked: false,
                };
                self.queue_delete(pending).await
            }
            _ => false,
        };
        self.state().uploads.remove(id);
        if queued {
            self.run_deletes().await;
        }
    }

    /// After vaults went away (their webhooks already in `retiring`):
    /// uploads into the Discord servers in `stop` are cancelled, which removes
    /// their pieces, and the queued deletes run while the webhooks are known.
    /// Run in the background; it can take a while.
    async fn retire(self: &Arc<Self>, stop: Vec<String>) {
        let cancel: Vec<(String, String)> = {
            let st = self.state();
            let stopping = |id: &str| {
                st.running
                    .get(&format!("up:{id}"))
                    .is_some_and(|c| c.cancel.load(Ordering::SeqCst))
            };
            st.uploads
                .values()
                .filter(|j| stop.contains(&j.guild_id) && !stopping(&j.file_id))
                .map(|j| (j.file_id.clone(), j.title.clone()))
                .collect()
        };
        for (id, _) in &cancel {
            self.cancel(format!("up:{id}")).await;
        }
        match cancel.as_slice() {
            [] => {}
            [(_, title)] => self.note(format!(
                "Stopped uploading {title}: you're no longer in its server. What reached Discord is being removed."
            )),
            many => self.note(format!(
                "Stopped {} uploads: you're no longer in their server. What reached Discord is being removed.",
                many.len()
            )),
        }
        self.run_deletes().await;
    }

    // ------------------------------------------------------------ downloads

    async fn download(self: &Arc<Self>, id: String) {
        let row = format!("down:{id}");
        let (file, dest, session, vaults, pieces) = {
            let st = self.state();
            (
                st.library.iter().find(|f| f.manifest.file_id == id).cloned(),
                st.downloads.get(&id).cloned(),
                st.session.clone(),
                st.vaults.clone(),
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
        // pieces one of this account's vaults posted are fetched directly; the
        // rest (other members', bots', older channels') through the server
        let links: Arc<dyn Links> = match direct_webhook(&file, &vaults) {
            Some(hook) => Arc::new(WebhookLinks {
                client: self.hooks(),
                hook: hook.clone(),
            }),
            None => Arc::new(ServerLinks {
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
                // into Recent, as a download from the website goes; a
                // failure only leaves it out of Recent
                let session = self.state().session.clone();
                if let Some(session) = session {
                    let api = self.api.clone();
                    tokio::spawn(async move {
                        if let Err(e) = api.note_opened(&session, &id).await {
                            tracing::debug!("not in Recent: {e}");
                        }
                    });
                }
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
        let (file, session, newest, me) = {
            let st = self.state();
            (
                st.library.iter().find(|f| f.manifest.file_id == id).cloned(),
                st.session.clone(),
                st.vault.as_ref().map(|v| v.webhook_id.clone()),
                st.user_id.clone(),
            )
        };
        let (Some(file), Some(session)) = (file, session) else {
            return;
        };
        let name = file.manifest.title.clone();
        // when the server leaves the pieces to the app, they go through the
        // webhook that posted them: one of this account's vaults directly,
        // any other through the server (a vault turned off, or in a server
        // left). An older server sends no webhookId and means the newest vault
        let hook_id = match &file.webhook_id {
            Some(w) => Some(w.clone()),
            None => newest,
        };
        // its pieces are about to go: a download of it can't finish
        self.cancel(format!("down:{id}")).await;
        match self.api.delete_file(&session, &id).await {
            Ok(removal) => {
                let files = {
                    let mut st = self.state();
                    st.library.retain(|f| f.manifest.file_id != id);
                    st.library.clone()
                };
                self.send(Event::Files(rows(&files, me.as_deref())));
                match (removal, hook_id) {
                    (Removal::ByApp(message_ids), Some(webhook_id)) if !message_ids.is_empty() => {
                        let pending = PendingDelete {
                            file_id: id.clone(),
                            title: name.clone(),
                            webhook_id,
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

    /// These messages of a listed file are gone. True: nothing of it is left.
    async fn settle_delete(&self, file_id: &str, gone: &[String]) -> bool {
        let mut q = self.deletes.lock().await;
        if q.is_none() {
            *q = Some(DeleteQueue::load(&store::deletes_file(&self.dir)).await);
        }
        let Some(queue) = q.as_mut() else { return false };
        match queue.settle(file_id, gone).await {
            Ok(finished) => finished,
            Err(e) => {
                self.problem(format!("{e}"));
                false
            }
        }
    }

    /// Removes queued messages from Discord, one file at a time, until the
    /// queue is empty or something fails. Asked again while it runs, it goes
    /// round once more when done, so nothing queued meanwhile waits.
    async fn run_deletes(self: &Arc<Self>) {
        {
            let mut st = self.state();
            if st.deleting {
                st.deletes_again = true;
                return;
            }
            st.deleting = true;
            st.deletes_again = false;
        }
        loop {
            self.run_deletes_once().await;
            let mut st = self.state();
            if !std::mem::take(&mut st.deletes_again) || self.halt_deletes.load(Ordering::SeqCst) {
                st.deleting = false;
                return;
            }
        }
    }

    async fn run_deletes_once(self: &Arc<Self>) {
        // each vault channel removes what it posted
        let (hooks, session): (Vec<WebhookUrl>, Option<Session>) = {
            let st = self.state();
            let mut hooks: Vec<WebhookUrl> = Vec::new();
            let current = st
                .vaults
                .iter()
                .chain(st.vault.iter())
                .filter_map(|v| v.webhook.clone());
            for hook in current.chain(st.retiring.iter().cloned()) {
                if !hooks.iter().any(|h| h.id() == hook.id()) {
                    hooks.push(hook);
                }
            }
            (hooks, st.session.clone())
        };
        let mut q = self.deletes.lock().await;
        if q.is_none() {
            *q = Some(DeleteQueue::load(&store::deletes_file(&self.dir)).await);
        }
        let Some(queue) = q.as_mut() else { return };
        if !hooks.is_empty() {
            let client = self.hooks();
            for hook in &hooks {
                if self.halt_deletes.load(Ordering::SeqCst) {
                    return;
                }
                self.run_deletes_with(queue, &client, hook).await;
            }
        }
        // what a webhook this PC doesn't know (anymore) posted: after a
        // restart, or a server left before its deletes were done
        if let Some(s) = session {
            self.run_server_deletes(queue, &s, &hooks).await;
        }
        {
            // a retired webhook is forgotten once nothing of it is left to remove
            let mut st = self.state();
            let State { retiring, uploads, .. } = &mut *st;
            retiring.retain(|h| {
                queue.items.iter().any(|i| i.webhook_id == h.id()) || uploads.values().any(|j| j.webhook_id == h.id())
            });
        }
    }

    /// Has the server remove the messages of queued files whose webhook isn't
    /// one of `known`: the server still knows this account's webhooks, also
    /// turned off ones. At most 50 messages a call. A webhook that isn't this
    /// account's, or is gone in Discord, can't be helped: its file leaves the
    /// queue and the status line says so. A server without this route yet
    /// keeps them for a later start.
    async fn run_server_deletes(&self, queue: &mut DeleteQueue, s: &Session, known: &[WebhookUrl]) {
        let unknown = |i: &PendingDelete| !known.iter().any(|h| h.id() == i.webhook_id);
        let shown: Vec<(String, String, TransferState)> = queue
            .items
            .iter()
            .filter(|i| unknown(i))
            .map(|i| (i.file_id.clone(), i.title.clone(), delete_state(i)))
            .collect();
        for (file_id, title, state) in shown {
            self.row(&format!("del:{file_id}"), &title, 0, Direction::Down, state);
        }
        let todo: Vec<String> = queue
            .items
            .iter()
            .filter(|i| unknown(i) && !i.parked)
            .map(|i| i.file_id.clone())
            .collect();
        for file_id in todo {
            let row = format!("del:{file_id}");
            loop {
                if self.halt_deletes.load(Ordering::SeqCst) {
                    return;
                }
                let Some(item) = queue.items.iter().find(|i| i.file_id == file_id).cloned() else {
                    break;
                };
                let failed = |left: usize| TransferState::RemoveFailed { left };
                let batch: Vec<String> = item.message_ids.iter().take(50).cloned().collect();
                if batch.is_empty() {
                    let _ = queue.forget(&file_id).await;
                    self.gone(&row);
                    break;
                }
                match self.api.delete_webhook_messages(s, &item.webhook_id, &batch).await {
                    Ok(reply) => {
                        let finished = match queue.settle(&file_id, &reply.done).await {
                            Ok(f) => f,
                            Err(e) => {
                                self.problem(format!("{e}"));
                                return;
                            }
                        };
                        if finished {
                            self.gone(&row);
                            break;
                        }
                        let left = queue
                            .items
                            .iter()
                            .find(|i| i.file_id == file_id)
                            .map_or(0, |i| i.message_ids.len());
                        if !reply.failed.is_empty() || reply.done.is_empty() {
                            // Discord kept some: they wait for Try again
                            let _ = queue.park(&file_id).await;
                            self.row(&row, &item.title, 0, Direction::Down, failed(left));
                            break;
                        }
                        let fraction = queue
                            .items
                            .iter()
                            .find(|i| i.file_id == file_id)
                            .map_or(1.0, |i| i.progress());
                        self.row(
                            &row,
                            &item.title,
                            0,
                            Direction::Down,
                            TransferState::Removing { fraction },
                        );
                    }
                    Err(ApiError::NotFound(msg)) if msg == WEBHOOK_NOT_FOUND => {
                        let _ = queue.forget(&file_id).await;
                        self.gone(&row);
                        self.problem(format!(
                            "What's left of {} stays in Discord: the vault channel that posted it isn't yours anymore.",
                            item.title
                        ));
                        break;
                    }
                    Err(ApiError::Conflict(_) | ApiError::NoVault) => {
                        let _ = queue.forget(&file_id).await;
                        self.gone(&row);
                        self.problem(format!(
                            "What's left of {} stays in Discord: the webhook that posted it was deleted there.",
                            item.title
                        ));
                        break;
                    }
                    Err(ApiError::NotFound(_)) => {
                        // a DiscVault server without this route yet: they wait
                        // (not parked) for a later start
                        tracing::warn!("the server can't remove messages for the app yet");
                        return;
                    }
                    Err(e @ (ApiError::Refused(_) | ApiError::Forbidden(_) | ApiError::BadResponse(_))) => {
                        tracing::warn!("delete through the server refused: {e}");
                        let _ = queue.park(&file_id).await;
                        self.row(&row, &item.title, 0, Direction::Down, failed(item.message_ids.len()));
                        break;
                    }
                    Err(e) => {
                        // offline, asleep or signed out: all of them wait for Try again
                        tracing::warn!("delete through the server stopped: {e}");
                        return;
                    }
                }
            }
        }
    }

    /// Removes the queued messages one vault channel posted.
    async fn run_deletes_with(&self, queue: &mut DeleteQueue, client: &WebhookClient, hook: &WebhookUrl) {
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
            match queue.run_next(client, hook, &self.halt_deletes, &progress).await {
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
                let again = self
                    .state()
                    .uploads
                    .get(id)
                    .map(|j| (j.path.clone(), j.guild_id.clone(), j.folder.clone()));
                self.drop_upload(id, None).await;
                self.end(&row);
                if let Some((path, guild, folder)) = again {
                    self.upload_new(path, Some(guild), folder).await;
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

    // ------------------------------------------------------------ shared servers

    /// A refused or failed request, told to the dialog that made it. An ended
    /// sign-in ends everything, as in `refresh`.
    async fn dialog_problem(self: &Arc<Self>, kind: DialogKind, about: Secret, e: ApiError) {
        if e == ApiError::SignedOut {
            self.end_sign_in().await;
            self.gate(Gate::Welcome(Step::Failed(
                "Your sign-in on this PC ended. Sign in again.".into(),
            )));
        } else {
            self.send(Event::DialogProblem {
                kind,
                about,
                message: e.to_string(),
            });
        }
    }

    fn server_name(&self, server: &str) -> String {
        self.state()
            .servers
            .as_ref()
            .and_then(|list| list.iter().find(|s| s.id == server))
            .map(|s| s.name.clone())
            .unwrap_or_else(|| "the server".to_owned())
    }

    async fn members(self: &Arc<Self>, server: String) {
        let Some(s) = self.session() else { return };
        match self.api.members(&s, &server).await {
            Ok(list) => self.send(Event::Members {
                server,
                members: member_rows(&list),
            }),
            Err(e) => self.dialog_problem(DialogKind::Members, Secret(server), e).await,
        }
    }

    async fn remove_member(self: &Arc<Self>, server: String, user: String) {
        let Some(s) = self.session() else { return };
        match self.api.remove_member(&s, &server, &user).await {
            Ok(()) => {
                self.note("Removed. They can't see this server's files anymore.");
                self.members(server).await;
                self.refresh().await;
            }
            Err(e) => self.dialog_problem(DialogKind::Members, Secret(server), e).await,
        }
    }

    async fn leave(self: &Arc<Self>, server: String) {
        let (session, me) = {
            let st = self.state();
            (st.session.clone(), st.user_id.clone())
        };
        let (Some(s), Some(me)) = (session, me) else {
            self.send(Event::DialogProblem {
                kind: DialogKind::Leave,
                about: Secret(server),
                message: "DiscVault couldn't reach its server to check your account. Try again in a minute.".into(),
            });
            return;
        };
        let name = self.server_name(&server);
        match self.api.remove_member(&s, &server, &me).await {
            Ok(()) => {
                self.send(Event::Left(server.clone()));
                self.note(format!("You left {name}."));
                // the server turns off this account's vaults in that Discord
                // server. Gone from here at once: nothing more is sent into
                // it, and a refresh that started before can't bring it back
                let (stop, now) = {
                    let mut st = self.state();
                    let stop = forget_server(&mut st, &server);
                    let now = tiles(st.servers.as_deref(), &st.library, !st.vaults.is_empty());
                    (stop, now)
                };
                self.send(Event::Servers(now));
                // its uploads stop and what they posted is removed, in the
                // background, while the refresh runs
                let me = self.clone();
                tokio::spawn(async move { me.retire(stop).await });
                self.refresh().await;
            }
            Err(e) => self.dialog_problem(DialogKind::Leave, Secret(server), e).await,
        }
    }

    async fn invites(self: &Arc<Self>, server: String) {
        let Some(s) = self.session() else { return };
        match self.api.invites(&s, &server).await {
            Ok(list) => self.send(Event::Invites {
                server,
                invites: invite_rows(&list),
            }),
            Err(e) => self.dialog_problem(DialogKind::Invite, Secret(server), e).await,
        }
    }

    async fn make_invite(self: &Arc<Self>, server: String, days: Option<u32>) {
        let Some(s) = self.session() else { return };
        match self.api.create_invite(&s, &server, days, None).await {
            Ok(made) => {
                self.send(Event::InviteMade {
                    server: server.clone(),
                    link: Secret(made.url),
                });
                self.invites(server).await;
            }
            Err(e) => self.dialog_problem(DialogKind::Invite, Secret(server), e).await,
        }
    }

    async fn revoke_invite(self: &Arc<Self>, server: String, hint: String) {
        let Some(s) = self.session() else { return };
        match self.api.revoke_invite(&s, &server, &hint).await {
            Ok(()) => {
                self.note("Invite turned off. Its link no longer works.");
                self.invites(server).await;
            }
            Err(e) => self.dialog_problem(DialogKind::Invite, Secret(server), e).await,
        }
    }

    async fn preview_invite(self: &Arc<Self>, code: Secret) {
        match self.api.invite_preview(&code.0).await {
            Ok(p) => self.send(Event::JoinFound {
                code,
                preview: JoinPreview {
                    name: p.name,
                    owner_name: p.owner_name,
                    members: p.member_count,
                    files: p.file_count,
                },
            }),
            Err(e) => self.send(Event::DialogProblem {
                kind: DialogKind::Join,
                about: code,
                message: invite_problem(e),
            }),
        }
    }

    async fn accept_invite(self: &Arc<Self>, code: Secret) {
        let Some(s) = self.session() else { return };
        match self.api.accept_invite(&s, &code.0).await {
            Ok(server) => {
                self.send(Event::Joined(server.id.clone()));
                self.note(format!("You joined {}.", server.name));
                self.refresh().await;
            }
            Err(ApiError::SignedOut) => self.dialog_problem(DialogKind::Join, code, ApiError::SignedOut).await,
            Err(e) => self.send(Event::DialogProblem {
                kind: DialogKind::Join,
                about: code,
                message: invite_problem(e),
            }),
        }
    }

    async fn edit_file(self: &Arc<Self>, id: String, title: Option<String>, folder: Option<String>) {
        let Some(s) = self.session() else { return };
        let name = self
            .state()
            .library
            .iter()
            .find(|f| f.manifest.file_id == id)
            .map(|f| f.manifest.title.clone())
            .unwrap_or_else(|| "the file".to_owned());
        match self.api.edit_file(&s, &id, title.as_deref(), folder.as_deref()).await {
            Ok(()) => {
                let done = match (&title, &folder) {
                    (Some(t), None) => format!("Renamed {name} to {t}."),
                    (None, Some(f)) if f.is_empty() => format!("Moved {name} to the top level."),
                    (None, Some(f)) => format!("Moved {name} to {f}."),
                    _ => format!("Saved the changes to {name}."),
                };
                self.note(done);
                self.refresh_library().await;
            }
            Err(ApiError::SignedOut) => {
                self.dialog_problem(DialogKind::Rename, Secret(id), ApiError::SignedOut)
                    .await
            }
            Err(e) => self.problem(format!("Couldn't change {name}: {e}")),
        }
    }

    async fn rename_server(self: &Arc<Self>, server: String, name: String) {
        let Some(s) = self.session() else { return };
        match self.api.rename_server(&s, &server, &name).await {
            Ok(renamed) => {
                self.send(Event::Renamed(server));
                self.note(format!("Renamed the server to {}.", renamed.name));
                self.refresh().await;
            }
            Err(e) => self.dialog_problem(DialogKind::Rename, Secret(server), e).await,
        }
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
                velopack::sources::HttpSource::new_with_options(
                    UPDATE_FEED,
                    velopack::HttpOptions {
                        TimeoutMilliseconds: UPDATE_REQUEST_LIMIT.as_millis() as u64,
                        ..Default::default()
                    },
                ),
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
            tokio::time::timeout(
                UPDATE_CHECK_LIMIT,
                tokio::task::spawn_blocking(move || manager.check_for_updates()),
            )
            .await
        };
        let Ok(check) = check else {
            // GitHub didn't answer in time; the request itself ends by
            // UPDATE_REQUEST_LIMIT and holds no lock meanwhile.
            self.send(Event::Update(AppUpdate::Idle));
            if asked {
                self.problem("Couldn't reach GitHub to check for updates. Try again in a minute.");
            }
            return;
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
        let mut moved = Instant::now();
        while !download.is_finished() {
            while let Ok(p) = percent.try_recv() {
                let p = p.clamp(0, 100) as u8;
                if p != shown {
                    shown = p;
                    moved = Instant::now();
                    self.send(Event::Update(AppUpdate::Downloading(p)));
                }
            }
            if moved.elapsed() >= UPDATE_STALL_LIMIT {
                // Leave the stuck request to its own time limit; until then
                // it holds the packages folder, so a new try waits for the
                // next check (at the latest, the next start).
                self.send(Event::Update(AppUpdate::Idle));
                self.problem(
                    "The update download stopped moving. DiscVault tries again later; to update now, get it from the Releases page on GitHub.",
                );
                return;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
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

// ------------------------------------------------------------ folders (T3)

/// What folder batches (`folders.rs`) get from the worker: its sign-in, its
/// webhook client, its event stream and its delete list.
pub(crate) struct FolderHost(pub(crate) Arc<Hands>);

impl folders::Host for FolderHost {
    fn access(&self) -> Result<folders::Access, String> {
        let hands = &self.0;
        if hands.folder_batches.is_closed() {
            return Err(folders::SIGNING_OUT.to_owned());
        }
        if hands.servers_unknown() {
            return Err(SERVERS_UNKNOWN.to_owned());
        }
        let hooks = hands.hooks();
        let st = hands.state();
        let session = st.session.clone().ok_or("Sign in first.")?;
        Ok(folders::Access {
            api: hands.api.clone(),
            session,
            user_id: st.user_id.clone(),
            vaults: st.vaults.clone(),
            servers: st.servers.clone().unwrap_or_default(),
            hooks,
            jobs_dir: hands.dir.join(folders::JOBS_DIR),
            pieces_at_once: st.pieces_at_once as usize,
            piece_size: None,
        })
    }

    fn emit(&self, event: FolderEvent) {
        self.0.send(Event::Folder(event));
    }

    fn batches(&self) -> &folders::Batches {
        &self.0.folder_batches
    }

    /// Into the delete list, which keeps them across restarts: the list of
    /// the sign-in the batch ran on. Once that sign-in has ended its list is
    /// gone (it goes with the account), and they never join the next
    /// sign-in's.
    fn list_deletes<'a>(
        &'a self,
        access: &'a folders::Access,
        pending: PendingDelete,
    ) -> folders::HostFuture<'a, bool> {
        Box::pin(async move {
            let hands = &self.0;
            let same = hands.state().session.as_ref() == Some(&access.session);
            if !same {
                tracing::warn!(
                    "{} pieces of {} stay in Discord: their sign-in ended",
                    pending.message_ids.len(),
                    pending.file_id
                );
                return false;
            }
            hands.queue_delete(pending).await
        })
    }

    /// Off the list; what Discord kept is removed later (now, unless the
    /// sign-in is ending: then it goes with the list).
    fn deleted<'a>(
        &'a self,
        access: &'a folders::Access,
        file_id: &'a str,
        gone: Vec<String>,
    ) -> folders::HostFuture<'a> {
        Box::pin(async move {
            let hands = self.0.clone();
            if hands.state().session.as_ref() != Some(&access.session) {
                return;
            }
            let finished = hands.settle_delete(file_id, &gone).await;
            if !finished && !hands.folder_batches.is_closed() {
                tokio::spawn(async move { hands.run_deletes().await });
            }
        })
    }

    fn changed(&self, _drive: &str) {
        let hands = self.0.clone();
        tokio::spawn(async move { hands.refresh_library().await });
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
pub(crate) fn open_in_browser(url: &str) {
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

/// Why an unfinished upload can't carry on from where it stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SourceProblem {
    /// Its file isn't where it was (moved, renamed, deleted, or its drive is
    /// unplugged): Try again once it's back.
    Missing,
    /// Its file has another size or time now: what was sent no longer
    /// matches, so Try again starts it over.
    Changed,
}

impl SourceProblem {
    fn words(self, job: &UploadJob) -> String {
        match self {
            SourceProblem::Missing => format!(
                "This file isn't at {} any more. Put it back there and press Try again, or Cancel to drop what was sent.",
                job.path.display()
            ),
            SourceProblem::Changed => format!(
                "{} changed since the upload started. Try again starts it over; Cancel drops what was sent.",
                job.path.display()
            ),
        }
    }
}

/// Whether an unfinished upload's file is still where it was, as it was (the
/// same size and modified time the upload checks before it carries on). A file
/// that can't be read for another reason counts as there: the upload says why.
fn source_problem(job: &UploadJob) -> Option<SourceProblem> {
    let meta = match std::fs::metadata(&job.path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(SourceProblem::Missing),
        Err(_) => return None,
    };
    if !meta.is_file() {
        return Some(SourceProblem::Missing);
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs());
    (meta.len() != job.size || modified != job.modified_secs).then_some(SourceProblem::Changed)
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

/// An invite problem in plain words: an older server's bare 404 page reads
/// like an invalid invite.
fn invite_problem(e: ApiError) -> String {
    match e {
        ApiError::NotFound(msg) if msg.starts_with("HTTP ") => "This invite is invalid or has expired.".to_owned(),
        e => e.to_string(),
    }
}

/// Library entries as the screens show them, in the order given. `me`: who
/// is signed in, so another member's files aren't called "older channel".
pub fn rows(files: &[LibraryFile], me: Option<&str>) -> Vec<FileRow> {
    files
        .iter()
        .map(|f| {
            let m = &f.manifest;
            let mut row = FileRow::new(&m.file_id, &m.title, m.size, &day(&f.added_at));
            row.pieces = m.total_chunks;
            let mine = match (&f.uploader, me) {
                (Some(u), Some(me)) => u.id == me,
                _ => true,
            };
            row.elsewhere = mine && matches!(f.posted_by, PostedBy::OldVault | PostedBy::Bot);
            row.can_delete = f.can_delete;
            row.server = f.server_id.clone().unwrap_or_default();
            row.folder = f.folder.clone();
            row.uploader = f.uploader.as_ref().map(|u| u.name.clone());
            row.can_edit = f.can_edit;
            row
        })
        .collect()
}

/// The rail's servers. `None` (no shared servers on this DiscVault server):
/// one implicit server holding the whole library. With shared servers, your
/// older files whose Discord server has no DiscVault server yet sit under
/// "Other files", as on the website.
pub fn tiles(servers: Option<&[Server]>, files: &[LibraryFile], can_upload: bool) -> Vec<ServerTile> {
    match servers {
        Some(list) => {
            let mut out: Vec<ServerTile> = list
                .iter()
                .map(|s| ServerTile {
                    id: s.id.clone(),
                    name: s.name.clone(),
                    owner: s.role == Role::Owner,
                    can_upload: s.can_upload,
                    members: s.member_count,
                    implicit: false,
                })
                .collect();
            // older files, and your own in a server you left or were removed from
            let outside = |f: &LibraryFile| f.server_id.as_ref().is_none_or(|id| !list.iter().any(|s| &s.id == id));
            if files.iter().any(outside) {
                out.push(ServerTile {
                    id: String::new(),
                    name: "Other files".to_owned(),
                    owner: true,
                    // an upload goes into a real server
                    can_upload: false,
                    members: 1,
                    implicit: true,
                });
            }
            out
        }
        None => vec![ServerTile {
            id: String::new(),
            name: "Your files".to_owned(),
            owner: true,
            can_upload,
            members: 1,
            implicit: true,
        }],
    }
}

/// What `/servers` answered.
enum ServersReply {
    List(Vec<Server>),
    /// 404: a DiscVault server without shared servers.
    Older,
    /// Anything else: keep what we had.
    Failed(ApiError),
}

/// The Discord server to upload into for a DiscVault server: `Ok(None)` on
/// a DiscVault server without shared servers, for its one implicit server
/// (`""`). Any other pick there is stale, and nothing is guessed while the
/// servers are unknown.
fn guild_for(servers: Option<&[Server]>, older_server: bool, server: &str) -> Result<Option<String>, String> {
    if older_server {
        return if server.is_empty() {
            Ok(None)
        } else {
            Err("That server isn't in your list anymore.".to_owned())
        };
    }
    let Some(list) = servers else {
        return Err(SERVERS_UNKNOWN.to_owned());
    };
    match list.iter().find(|s| s.id == server) {
        Some(s) if s.can_upload => Ok(Some(s.guild_id.clone())),
        Some(s) => Err(format!(
            "You can't upload into {} yet: pick a channel in its Discord server first (Settings, Vault channel).",
            s.name
        )),
        None => Err("That server isn't in your list anymore.".to_owned()),
    }
}

/// A queued delete's row: waiting for Try again, or under way.
fn delete_state(item: &PendingDelete) -> TransferState {
    if item.parked {
        TransferState::RemoveFailed {
            left: item.message_ids.len(),
        }
    } else {
        TransferState::Removing {
            fraction: item.progress(),
        }
    }
}

/// No list of servers, from this read or before, on a server that has them.
fn servers_unknown(st: &State) -> bool {
    !st.older_server && st.servers.is_none()
}

/// Leaving a server, before the server's next answer: it leaves the list,
/// its vaults leave (their webhooks kept to remove what they posted), and
/// refreshes already under way are dropped. Returns the Discord servers whose
/// uploads stop.
fn forget_server(st: &mut State, server: &str) -> Vec<String> {
    let guild = st
        .servers
        .as_ref()
        .and_then(|list| list.iter().find(|s| s.id == server))
        .map(|s| s.guild_id.clone());
    if let Some(list) = st.servers.as_mut() {
        list.retain(|s| s.id != server);
    }
    let Some(guild) = guild else {
        st.refresh_seq += 1;
        st.applied_seq = st.refresh_seq;
        return Vec::new();
    };
    let gone: Vec<VaultInfo> = st
        .vaults
        .iter()
        .chain(st.vault.iter())
        .filter(|v| v.guild_id == guild)
        .cloned()
        .collect();
    keep_retiring(&mut st.retiring, &gone);
    st.vaults.retain(|v| v.guild_id != guild);
    if st.vault.as_ref().is_some_and(|v| v.guild_id == guild) {
        // the next read says which vault is the newest now
        st.vault = None;
    }
    st.refresh_seq += 1;
    st.applied_seq = st.refresh_seq;
    vec![guild]
}

/// The webhooks of vaults going away stay known (in memory) until what they
/// posted is removed.
fn keep_retiring(retiring: &mut Vec<WebhookUrl>, gone: &[VaultInfo]) {
    for hook in gone.iter().filter_map(|v| v.webhook.clone()) {
        if !retiring.iter().any(|h| h.id() == hook.id()) {
            retiring.push(hook);
        }
    }
}

/// What a refresh does with `/servers`' answer: the list to keep (`None`:
/// unknown, or an older server), what went wrong, and whether to read again
/// soon. A single 404 may be a stray one: the list stays as it was until a
/// second 404 in a row says the server has no shared servers.
fn apply_servers(st: &mut State, reply: ServersReply) -> (Option<Vec<Server>>, Option<ApiError>, bool) {
    match reply {
        ServersReply::List(list) => {
            st.older_server = false;
            st.older_404s = 0;
            (Some(list), None, false)
        }
        ServersReply::Older => {
            st.older_404s = st.older_404s.saturating_add(1);
            if st.older_server || st.older_404s >= 2 {
                st.older_server = true;
                (None, None, false)
            } else {
                (st.servers.clone(), None, true)
            }
        }
        ServersReply::Failed(e) => {
            st.older_404s = 0;
            if st.older_server {
                (None, Some(e), false)
            } else {
                (st.servers.clone(), Some(e), false)
            }
        }
    }
}

/// The vaults in `old` (the list and the newest one) whose webhook isn't in
/// `new`, each once.
fn gone_vaults(old: &[VaultInfo], newest: Option<&VaultInfo>, new: &[VaultInfo]) -> Vec<VaultInfo> {
    let mut gone: Vec<VaultInfo> = Vec::new();
    for v in old.iter().chain(newest) {
        if !new.iter().any(|n| n.webhook_id == v.webhook_id) && !gone.iter().any(|g| g.webhook_id == v.webhook_id) {
            gone.push(v.clone());
        }
    }
    gone
}

pub fn member_rows(members: &[Member]) -> Vec<MemberRow> {
    members
        .iter()
        .map(|m| MemberRow {
            user_id: m.user_id.clone(),
            name: m.name.clone(),
            owner: m.role == Role::Owner,
            can_upload: m.can_upload,
            joined: day(&m.joined_at),
        })
        .collect()
}

pub fn invite_rows(invites: &[Invite]) -> Vec<InviteRow> {
    invites
        .iter()
        .map(|i| InviteRow {
            hint: i.hint.clone(),
            expires: i.expires_at.as_deref().map(day),
            uses: i.uses,
            max_uses: i.max_uses,
        })
        .collect()
}

/// CI only: the e2e-ui job runs the Tauri shell against a fake DiscVault
/// server and a fake Discord, with a made-up sign-in. Never built into a release.
#[cfg(feature = "test-hooks")]
pub(crate) mod test_hooks {
    fn var(name: &str) -> Option<String> {
        std::env::var(name)
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
    }

    /// `DISCVAULT_SERVER`: the DiscVault server's base URL.
    pub fn server() -> Option<String> {
        var("DISCVAULT_SERVER")
    }

    /// `DISCVAULT_DISCORD_API`: Discord's API base for the webhooks.
    pub fn discord_api() -> Option<String> {
        var("DISCVAULT_DISCORD_API")
    }

    /// `DISCVAULT_TEST_SESSION`: a device session to start signed in with.
    pub fn session() -> Option<String> {
        var("DISCVAULT_TEST_SESSION")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_hands(dir: &Path) -> Arc<Hands> {
        let (out, _events) = mpsc::channel();
        Arc::new(Hands::with(
            Arc::new(|| {}),
            out,
            dir.to_owned(),
            2,
            ApiClient::with_base("http://127.0.0.1:9", Duration::from_secs(1)),
            None,
        ))
    }

    /// A folder file stopped half way: 2 pieces in Discord, no manifest yet.
    fn half_sent(file_id: &str) -> UploadJob {
        let piece = |n: u32| vault_core::upload::DonePiece {
            message_id: format!("m{n}"),
            attachment_id: format!("a{n}"),
            sha256: "00".into(),
        };
        UploadJob {
            file_id: file_id.into(),
            path: PathBuf::from("C:/Up/Big.bin"),
            title: "Big.bin".into(),
            size: 30,
            modified_secs: 1,
            mime_type: "application/octet-stream".into(),
            piece_size: 10,
            total: 3,
            webhook_id: "555".into(),
            guild_id: "111".into(),
            channel_id: "222".into(),
            created_at: "2026-12-17T00:00:00Z".into(),
            done: [(0, piece(0)), (1, piece(1))].into_iter().collect(),
            posted: None,
            owner: Some("u1".into()),
            folder: "Up".into(),
        }
    }

    #[test]
    fn an_unfinished_upload_knows_when_its_file_moved_or_changed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Project.Hail.Mary.mkv");
        std::fs::write(&path, [7u8; 30]).unwrap();
        let modified = std::fs::metadata(&path)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let mut job = half_sent("f1");
        job.path = path;
        job.modified_secs = modified;
        // there, as it was: Resume can carry on
        assert_eq!(source_problem(&job), None);
        // another size
        job.size = 31;
        assert_eq!(source_problem(&job), Some(SourceProblem::Changed));
        job.size = 30;
        // another time
        job.modified_secs = modified + 5;
        assert_eq!(source_problem(&job), Some(SourceProblem::Changed));
        let words = SourceProblem::Changed.words(&job);
        assert!(words.contains("changed since the upload started"), "{words}");
        // gone (moved, deleted, its drive unplugged)
        job.path = dir.path().join("Moved away.mkv");
        assert_eq!(source_problem(&job), Some(SourceProblem::Missing));
        let words = SourceProblem::Missing.words(&job);
        assert!(
            words.contains("isn't at") && words.contains("Moved away.mkv") && words.contains("any more"),
            "{words}"
        );
        // a folder where the file was is no file to send
        job.path = dir.path().to_path_buf();
        assert_eq!(source_problem(&job), Some(SourceProblem::Missing));
    }

    fn thrown(file_id: &str) -> PendingDelete {
        folders::pending_delete(&half_sent(file_id)).unwrap()
    }

    fn access_of(hands: &Arc<Hands>, token: &str) -> folders::Access {
        folders::Access {
            api: hands.api.clone(),
            session: Session::new(token.into()),
            user_id: Some("u1".into()),
            vaults: Vec::new(),
            servers: Vec::new(),
            hooks: hands.hooks(),
            jobs_dir: hands.dir.join(folders::JOBS_DIR),
            pieces_at_once: 2,
            piece_size: None,
        }
    }

    async fn queued(dir: &Path) -> Vec<String> {
        DeleteQueue::load(&store::deletes_file(dir))
            .await
            .items
            .into_iter()
            .map(|i| i.file_id)
            .collect()
    }

    #[tokio::test]
    async fn signing_out_counts_the_pieces_of_half_sent_folder_files() {
        let dir = tempfile::tempdir().unwrap();
        let hands = test_hands(dir.path());
        hands.state().session = Some(Session::new("first".into()));
        let jobs = dir.path().join(folders::JOBS_DIR);
        std::fs::create_dir_all(&jobs).unwrap();
        std::fs::write(
            jobs.join("vv_half.json"),
            serde_json::to_vec(&half_sent("vv_half")).unwrap(),
        )
        .unwrap();

        // its pieces join the delete list that goes with the account, so the
        // sign-out note counts them; nothing of it stays on this PC
        assert_eq!(hands.end_sign_in().await, 1);
        assert!(!jobs.exists());
        assert!(queued(dir.path()).await.is_empty());
    }

    #[tokio::test]
    async fn a_thrown_away_folder_file_joins_only_its_own_sign_ins_delete_list() {
        let dir = tempfile::tempdir().unwrap();
        let hands = test_hands(dir.path());
        // no delete runs in this test: only the list is looked at
        hands.halt_deletes.store(true, Ordering::SeqCst);
        let host = FolderHost(hands.clone());
        let (first, second) = (access_of(&hands, "first"), access_of(&hands, "second"));

        hands.state().session = Some(Session::new("first".into()));
        assert!(folders::Host::list_deletes(&host, &first, thrown("vv_a")).await);
        assert_eq!(queued(dir.path()).await, ["vv_a"]);

        // the first sign-in ended and a second began: a batch of the first
        // that is still stopping never puts its pieces on the second's list
        hands.end_sign_in().await;
        hands.halt_deletes.store(true, Ordering::SeqCst);
        hands.state().session = Some(Session::new("second".into()));
        assert!(!folders::Host::list_deletes(&host, &first, thrown("vv_b")).await);
        assert!(queued(dir.path()).await.is_empty());
        assert!(folders::Host::list_deletes(&host, &second, thrown("vv_c")).await);
        assert_eq!(queued(dir.path()).await, ["vv_c"]);
        // what went is told: it leaves the list
        let ids = thrown("vv_c").message_ids;
        folders::Host::deleted(&host, &second, "vv_c", ids).await;
        assert!(queued(dir.path()).await.is_empty());
    }

    #[tokio::test]
    async fn no_folder_batch_starts_while_signing_out() {
        let dir = tempfile::tempdir().unwrap();
        let hands = test_hands(dir.path());
        hands.state().session = Some(Session::new("first".into()));
        let host = FolderHost(hands.clone());
        hands.folder_batches.close();
        assert_eq!(
            folders::Host::access(&host).err().as_deref(),
            Some(folders::SIGNING_OUT)
        );
        hands.end_sign_in().await;
        // signed out now, and open for the next sign-in
        assert!(!hands.folder_batches.is_closed());
        assert_ne!(
            folders::Host::access(&host).err().as_deref(),
            Some(folders::SIGNING_OUT)
        );
    }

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
            server_id: None,
            folder: String::new(),
            uploader: None,
            webhook_id: None,
            can_edit: false,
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
        let rows = rows(&files, None);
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
    fn shared_server_files_keep_their_place() {
        let mut theirs = entry("t", "film.mkv", 10, PostedBy::Other, false, "2026-12-14T09:00:00Z");
        theirs.server_id = Some("sp_1".into());
        theirs.folder = "Movies/2024".into();
        theirs.uploader = Some(vault_core::api::Uploader {
            id: "2".into(),
            name: "Mira".into(),
        });
        let mut mine_old = entry("o", "old.zip", 5, PostedBy::OldVault, true, "2026-11-02T09:00:00Z");
        mine_old.uploader = Some(vault_core::api::Uploader {
            id: "1".into(),
            name: "river".into(),
        });
        mine_old.can_edit = true;
        let rows = rows(&[theirs, mine_old], Some("1"));
        assert_eq!(
            (rows[0].server.as_str(), rows[0].folder.as_str()),
            ("sp_1", "Movies/2024")
        );
        assert_eq!(rows[0].uploader.as_deref(), Some("Mira"));
        assert!(!rows[0].elsewhere, "another member's file isn't from an older channel");
        assert!(rows[1].elsewhere && rows[1].can_edit);
        assert_eq!(rows[1].server, "", "no server: the implicit one");
    }

    #[test]
    fn without_shared_servers_the_library_is_one_server() {
        let one = tiles(None, &[], true);
        assert_eq!(one.len(), 1);
        assert!(one[0].implicit && one[0].owner && one[0].can_upload);
        assert_eq!(one[0].id, "", "the id files without a server have");
        let server = Server {
            id: "sp_1".into(),
            guild_id: "701".into(),
            name: "Film club".into(),
            role: Role::Member,
            can_upload: false,
            member_count: 9,
            file_count: 40,
            total_bytes: 5,
        };
        let list = tiles(Some(std::slice::from_ref(&server)), &[], true);
        assert_eq!(
            (list[0].owner, list[0].can_upload, list[0].implicit, list[0].members),
            (false, false, false, 9)
        );
        assert!(tiles(Some(&[]), &[], true).is_empty());
        // older files of yours outside any shared server: "Other files"
        let old = entry("o", "old.zip", 5, PostedBy::OldVault, true, "2026-11-02T09:00:00Z");
        let list = tiles(Some(&[server]), &[old], true);
        assert_eq!(list.len(), 2);
        assert_eq!(
            (
                list[1].id.as_str(),
                list[1].name.as_str(),
                list[1].implicit,
                list[1].can_upload
            ),
            ("", "Other files", true, false)
        );
    }

    fn vault(guild: &str, webhook: &str) -> VaultInfo {
        VaultInfo {
            guild_id: guild.into(),
            channel_id: "1".into(),
            webhook_id: webhook.into(),
            connected_at: "2026-12-01".into(),
            server_id: None,
            webhook: None,
        }
    }

    #[test]
    fn vaults_that_go_away_are_found_once() {
        let old = [vault("701", "501"), vault("702", "502")];
        let newest = vault("702", "502");
        let gone = gone_vaults(&old, Some(&newest), &[vault("702", "502")]);
        assert_eq!(gone.len(), 1);
        assert_eq!(gone[0].webhook_id, "501");
        assert!(gone_vaults(&old, Some(&newest), &old).is_empty());
        // a changed channel in the same Discord server: the old webhook goes
        let gone = gone_vaults(&old, None, &[vault("701", "601"), vault("702", "502")]);
        assert_eq!(gone[0].webhook_id, "501");
    }

    #[test]
    fn files_of_a_server_you_left_sit_under_other_files() {
        let server = Server {
            id: "sp_1".into(),
            guild_id: "701".into(),
            name: "Film club".into(),
            role: Role::Member,
            can_upload: false,
            member_count: 9,
            file_count: 40,
            total_bytes: 5,
        };
        let mut here = entry("h", "here.mkv", 5, PostedBy::Other, false, "2026-12-01T09:00:00Z");
        here.server_id = Some("sp_1".into());
        assert_eq!(
            tiles(Some(std::slice::from_ref(&server)), &[here.clone()], true).len(),
            1
        );
        let mut left = entry("l", "left.mkv", 5, PostedBy::OldVault, true, "2026-12-01T09:00:00Z");
        left.server_id = Some("sp_gone".into());
        let list = tiles(Some(&[server]), &[here, left], true);
        assert_eq!(
            list.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            ["Film club", "Other files"]
        );
    }

    #[test]
    fn members_and_invites_read_well() {
        let members = member_rows(&[Member {
            user_id: "1".into(),
            name: "river".into(),
            avatar_url: None,
            role: Role::Owner,
            can_upload: true,
            joined_at: "2026-12-01T10:00:00Z".into(),
        }]);
        assert_eq!((members[0].owner, members[0].joined.as_str()), (true, "1 Dec 2026"));
        let invites = invite_rows(&[Invite {
            hint: "Ab3_".into(),
            created_at: String::new(),
            expires_at: Some("2026-12-23T10:00:00Z".into()),
            max_uses: None,
            uses: 2,
        }]);
        assert_eq!(invites[0].expires.as_deref(), Some("23 Dec 2026"));
        assert_eq!(
            invite_problem(ApiError::NotFound("HTTP 404 Not Found".into())),
            "This invite is invalid or has expired."
        );
        assert_eq!(
            invite_problem(ApiError::NotFound("This invite is invalid or has expired".into())),
            "This invite is invalid or has expired"
        );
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

    // ------------------------------------------------------------ servers: the pure parts

    fn server_json(id: &str, guild: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id, "guildId": guild, "name": format!("Server {id}"),
            "role": "owner", "canUpload": true, "memberCount": 2
        })
    }

    fn server_of(id: &str, guild: &str) -> Server {
        serde_json::from_value(server_json(id, guild)).unwrap()
    }

    fn hook_url(webhook: &str) -> String {
        format!("https://discord.com/api/webhooks/{webhook}/tok{webhook}")
    }

    /// A vault with its webhook, as `/vault` sends it.
    fn hooked(guild: &str, webhook: &str, server: &str) -> VaultInfo {
        VaultInfo {
            server_id: Some(server.into()),
            webhook: Some(WebhookUrl::parse(&hook_url(webhook)).unwrap()),
            ..vault(guild, webhook)
        }
    }

    #[test]
    fn an_upload_never_guesses_its_server() {
        let list = [server_of("sp_a", "701")];
        assert_eq!(guild_for(Some(&list), false, "sp_a"), Ok(Some("701".into())));
        assert!(guild_for(Some(&list), false, "sp_b").is_err());
        // not read yet, nothing from before: no guess at the newest vault
        assert_eq!(guild_for(None, false, "sp_a"), Err(SERVERS_UNKNOWN.into()));
        // an older DiscVault server has one implicit server; any other pick is stale
        assert_eq!(guild_for(None, true, ""), Ok(None));
        assert!(guild_for(None, true, "sp_b").is_err());
        assert!(guild_for(Some(&list), true, "sp_a").is_err());
    }

    #[test]
    fn one_404_from_servers_is_not_believed() {
        let mut st = State {
            servers: Some(vec![server_of("sp_a", "701")]),
            ..Default::default()
        };
        let (list, problem, again) = apply_servers(&mut st, ServersReply::Older);
        assert_eq!(list.map(|l| l.len()), Some(1), "the list stays");
        assert!(problem.is_none() && again && !st.older_server);
        // a failure in between breaks the row
        let (list, problem, again) = apply_servers(&mut st, ServersReply::Failed(ApiError::Network("offline".into())));
        assert!(list.is_some() && problem.is_some() && !again && !st.older_server);
        apply_servers(&mut st, ServersReply::Older);
        assert!(!st.older_server);
        let (list, _, again) = apply_servers(&mut st, ServersReply::Older);
        assert!(list.is_none() && !again && st.older_server, "two in a row");
        let (list, _, _) = apply_servers(&mut st, ServersReply::List(vec![server_of("sp_a", "701")]));
        assert!(list.is_some() && !st.older_server && st.older_404s == 0);
        // with nothing read before, a stray 404 leaves the servers unknown
        let mut st = State::default();
        apply_servers(&mut st, ServersReply::Older);
        assert!(servers_unknown(&st));
    }

    #[test]
    fn leaving_forgets_the_server_and_its_vaults_at_once() {
        let mut st = State {
            servers: Some(vec![server_of("sp_a", "701"), server_of("sp_b", "702")]),
            vaults: vec![hooked("701", "501", "sp_a"), hooked("702", "502", "sp_b")],
            vault: Some(hooked("702", "502", "sp_b")),
            refresh_seq: 4,
            applied_seq: 3,
            ..Default::default()
        };
        assert_eq!(forget_server(&mut st, "sp_b"), vec!["702".to_owned()]);
        assert_eq!(st.servers.as_ref().map(|l| l.len()), Some(1));
        assert_eq!(st.vaults.len(), 1);
        assert!(st.vault.is_none(), "the next read says which is newest");
        assert_eq!(st.retiring.iter().map(|h| h.id()).collect::<Vec<_>>(), ["502"]);
        // the refresh that was under way (number 4) is dropped
        assert_eq!(st.applied_seq, 5);
        assert!(guild_for(st.servers.as_deref(), false, "sp_b").is_err());
    }

    // ------------------------------------------------------------ the worker against fake servers

    use wiremock::{
        matchers::{method, path, path_regex},
        Mock, MockServer, ResponseTemplate,
    };

    struct Bench {
        hands: Arc<Hands>,
        events: mpsc::Receiver<Event>,
        server: MockServer,
        discord: MockServer,
        dir: PathBuf,
        _keep: tempfile::TempDir,
    }

    /// A worker signed in as `u_me`, talking to a fake DiscVault server and a
    /// fake Discord; its files go in a temporary folder.
    async fn bench() -> Bench {
        let server = MockServer::start().await;
        let discord = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/health"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"ok": true})))
            .mount(&server)
            .await;
        let keep = tempfile::tempdir().unwrap();
        let (out, events) = mpsc::channel();
        let hands = Arc::new(Hands::with(
            Arc::new(|| {}),
            out,
            keep.path().to_owned(),
            2,
            ApiClient::with_base(&server.uri(), Duration::from_secs(5)),
            Some(discord.uri()),
        ));
        {
            let mut st = hands.state();
            st.session = Some(Session::new("device-token".into()));
            st.user_id = Some("u_me".into());
        }
        Bench {
            hands,
            events,
            server,
            discord,
            dir: keep.path().to_owned(),
            _keep: keep,
        }
    }

    /// What a refresh reads: `me` answers after `slow`.
    async fn answers(server: &MockServer, servers: serde_json::Value, vaults: serde_json::Value, slow: Duration) {
        let ok = |body: serde_json::Value| ResponseTemplate::new(200).set_body_json(body);
        Mock::given(method("GET"))
            .and(path("/api/auth/me"))
            .respond_with(ok(serde_json::json!({"userId": "u_me", "username": "me"})).set_delay(slow))
            .mount(server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/v2/vault"))
            .respond_with(ok(serde_json::json!({
                "vault": vaults.get(0).cloned(),
                "hasBotVault": false,
                "username": "me",
                "vaults": vaults,
            })))
            .mount(server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/v2/files"))
            .respond_with(ok(serde_json::json!({"files": []})))
            .mount(server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/v2/servers"))
            .respond_with(ok(serde_json::json!({ "servers": servers })))
            .mount(server)
            .await;
    }

    fn vault_json(guild: &str, webhook: &str, server: &str) -> serde_json::Value {
        serde_json::json!({
            "guildId": guild, "channelId": "1", "webhookId": webhook,
            "connectedAt": "2026-12-01", "serverId": server, "webhookUrl": hook_url(webhook)
        })
    }

    /// Requests to this path (and method) so far.
    async fn asked(server: &MockServer, verb: &str, prefix: &str) -> Vec<wiremock::Request> {
        server
            .received_requests()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|r| r.method.as_str() == verb && r.url.path().starts_with(prefix))
            .collect()
    }

    /// A half-sent folder file's progress file, as the batch left it.
    fn leave_job(dir: &Path, job: &UploadJob) {
        let jobs = dir.join(folders::JOBS_DIR);
        std::fs::create_dir_all(&jobs).unwrap();
        std::fs::write(
            jobs.join(format!("{}.json", job.file_id)),
            serde_json::to_vec(job).unwrap(),
        )
        .unwrap();
    }

    fn posted(mut job: UploadJob) -> UploadJob {
        job.posted = Some(vault_core::upload::PostedManifest {
            message_id: "m9".into(),
            file_sha256: String::new(),
        });
        job
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn signing_out_keeps_the_pieces_of_a_file_the_drive_saved() {
        let b = bench().await;
        // its save went through, though the answer never came back
        let saved = entry("vv_saved", "Big.bin", 30, PostedBy::ThisVault, true, "2026-12-17");
        Mock::given(method("GET"))
            .and(path("/api/v2/files"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "files": [saved] })))
            .mount(&b.server)
            .await;
        leave_job(&b.dir, &posted(half_sent("vv_saved")));
        leave_job(&b.dir, &posted(half_sent("vv_lost")));
        leave_job(&b.dir, &half_sent("vv_half"));

        // the other two are counted: their pieces are nobody's file
        assert_eq!(b.hands.end_sign_in().await, 2);
        assert!(!b.dir.join(folders::JOBS_DIR).exists());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_delete_under_way_never_takes_what_signing_out_lists() {
        let b = bench().await;
        b.hands.state().vaults = vec![hooked("111", "555", "sp_1")];
        Mock::given(method("DELETE"))
            .and(path_regex(r"^/webhooks/555/tok555/messages/.+$"))
            .respond_with(ResponseTemplate::new(204).set_delay(Duration::from_millis(300)))
            .mount(&b.discord)
            .await;
        // a file of the delete list is being removed, and another round was asked for
        // (Discord message ids are digits)
        let mut listed = thrown("vv_a");
        listed.message_ids = vec!["101".into(), "102".into(), "103".into()];
        listed.total = 3;
        assert!(b.hands.queue_delete(listed).await);
        let hands = b.hands.clone();
        let running = tokio::spawn(async move { hands.run_deletes().await });
        until_asked(&b.discord, "DELETE", "/webhooks/555/", 1).await;
        b.hands.state().deletes_again = true;
        let mut half = half_sent("vv_b");
        for (n, piece) in half.done.values_mut().enumerate() {
            piece.message_id = format!("20{n}");
        }
        leave_job(&b.dir, &half);

        // the half-sent file is counted with the list, never removed
        assert_eq!(b.hands.end_sign_in().await, 2);
        running.await.unwrap();
        let gone: Vec<String> = asked(&b.discord, "DELETE", "/webhooks/555/")
            .await
            .iter()
            .map(|r| r.url.path().rsplit('/').next().unwrap_or("").to_owned())
            .collect();
        assert!(!gone.iter().any(|m| m.starts_with("20")), "{gone:?}");
    }

    async fn until_asked(server: &MockServer, verb: &str, prefix: &str, n: usize) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while asked(server, verb, prefix).await.len() < n {
            assert!(Instant::now() < deadline, "{verb} {prefix} wasn't asked {n} times");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn until(what: &str, ok: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !ok() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn saved_deletes(dir: &Path) -> Vec<PendingDelete> {
        std::fs::read(store::deletes_file(dir))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    fn save_deletes(dir: &Path, items: &[PendingDelete]) {
        std::fs::write(store::deletes_file(dir), serde_json::to_vec(items).unwrap()).unwrap();
    }

    fn pending(file_id: &str, webhook: &str, ids: &[&str]) -> PendingDelete {
        PendingDelete {
            file_id: file_id.into(),
            title: format!("{file_id}.zip"),
            webhook_id: webhook.into(),
            message_ids: ids.iter().map(|s| s.to_string()).collect(),
            total: ids.len(),
            parked: false,
        }
    }

    fn paused_upload(id: &str, guild: &str, webhook: &str, messages: &[&str]) -> UploadJob {
        UploadJob {
            file_id: id.into(),
            path: PathBuf::from("movie.mkv"),
            title: "movie.mkv".into(),
            size: 3 * vault_core::PIECE_SIZE,
            modified_secs: 0,
            mime_type: "video/x-matroska".into(),
            piece_size: vault_core::PIECE_SIZE,
            total: 3,
            webhook_id: webhook.into(),
            guild_id: guild.into(),
            channel_id: "1".into(),
            created_at: "2026-12-16".into(),
            done: messages
                .iter()
                .enumerate()
                .map(|(i, m)| {
                    (
                        i as u32,
                        upload::DonePiece {
                            message_id: m.to_string(),
                            attachment_id: format!("9{m}"),
                            sha256: String::new(),
                        },
                    )
                })
                .collect(),
            posted: None,
            owner: Some("u_me".into()),
            folder: String::new(),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn leaving_a_server_stops_its_paused_upload_without_waiting() {
        let b = bench().await;
        {
            let mut st = b.hands.state();
            st.servers = Some(vec![server_of("sp_a", "701"), server_of("sp_b", "702")]);
            st.vaults = vec![hooked("701", "501", "sp_a"), hooked("702", "502", "sp_b")];
            st.vault = Some(hooked("702", "502", "sp_b"));
            st.uploads
                .insert("f1".into(), paused_upload("f1", "702", "502", &["11", "12"]));
        }
        Mock::given(method("DELETE"))
            .and(path("/api/v2/servers/sp_b/members/u_me"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"ok": true})))
            .mount(&b.server)
            .await;
        // the refresh after leaving takes a second; Discord takes 4 a message
        answers(
            &b.server,
            serde_json::json!([server_json("sp_a", "701")]),
            serde_json::json!([vault_json("701", "501", "sp_a")]),
            Duration::from_secs(1),
        )
        .await;
        Mock::given(method("DELETE"))
            .and(path_regex(r"^/webhooks/502/tok502/messages/\d+$"))
            .respond_with(ResponseTemplate::new(204).set_delay(Duration::from_secs(4)))
            .mount(&b.discord)
            .await;
        let hands = b.hands.clone();
        let leaving = tokio::spawn(async move { hands.leave("sp_b".into()).await });

        // gone at once, before the refresh after it has read anything back
        until("the server to go", || b.hands.guild_of("sp_b").is_err()).await;
        assert!(asked(&b.server, "GET", "/api/v2/files").await.is_empty());
        assert!(b.hands.vault_for(Some("702")).is_none(), "nothing posts into it");
        assert!(b.hands.guild_of("sp_a").is_ok());

        // leaving doesn't wait for Discord: one message is still being removed
        tokio::time::timeout(Duration::from_secs(8), leaving)
            .await
            .expect("leaving waited for the deletes")
            .unwrap();
        assert!(asked(&b.discord, "DELETE", "/webhooks/").await.len() < 2);

        // then the paused upload's pieces go, and nothing of it stays
        until_asked(&b.discord, "DELETE", "/webhooks/502/", 2).await;
        until("the upload and its deletes to go", || {
            let st = b.hands.state();
            st.uploads.is_empty() && st.retiring.is_empty() && !st.deleting
        })
        .await;
        assert!(saved_deletes(&b.dir).is_empty());
        let events: Vec<Event> = b.events.try_iter().collect();
        assert!(events.contains(&Event::TransferGone("up:f1".into())));
        assert!(events
            .iter()
            .any(|e| matches!(e, Event::Servers(t) if !t.iter().any(|s| s.id == "sp_b"))));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_older_refresh_never_brings_a_server_back() {
        let b = bench().await;
        // the first read of the servers is slow and still lists sp_b
        Mock::given(method("GET"))
            .and(path("/api/v2/servers"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({
                        "servers": [server_json("sp_a", "701"), server_json("sp_b", "702")]
                    }))
                    .set_delay(Duration::from_millis(1500)),
            )
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&b.server)
            .await;
        answers(
            &b.server,
            serde_json::json!([server_json("sp_a", "701")]),
            serde_json::json!([vault_json("701", "501", "sp_a")]),
            Duration::ZERO,
        )
        .await;
        let hands = b.hands.clone();
        let first = tokio::spawn(async move { hands.refresh().await });
        until_asked(&b.server, "GET", "/api/v2/servers", 1).await;
        b.hands.refresh().await;
        first.await.unwrap();
        let ids: Vec<String> = b.hands.state().servers.iter().flatten().map(|s| s.id.clone()).collect();
        assert_eq!(ids, ["sp_a"]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_server_removes_what_an_unknown_webhook_posted() {
        let b = bench().await;
        let many: Vec<String> = (100..160).map(|n| n.to_string()).collect();
        let many: Vec<&str> = many.iter().map(String::as_str).collect();
        save_deletes(
            &b.dir,
            &[
                pending("g1", "601", &["21", "22"]),
                pending("g2", "602", &["31"]),
                pending("g3", "603", &["32"]),
                pending("g4", "604", &many),
                pending("g6", "606", &["41", "42"]),
            ],
        );
        let reply = |body: serde_json::Value| ResponseTemplate::new(200).set_body_json(body);
        let at = |id: &str| format!("/api/v2/webhooks/{id}/messages/delete");
        let none = serde_json::json!({"deleted": [], "gone": [], "failed": []});
        Mock::given(method("POST"))
            .and(path(at("601")))
            .respond_with(reply(
                serde_json::json!({"deleted": ["21"], "gone": ["22"], "failed": []}),
            ))
            .mount(&b.server)
            .await;
        Mock::given(method("POST"))
            .and(path(at("602")))
            .respond_with(ResponseTemplate::new(404).set_body_json(serde_json::json!({"error": "Webhook not found"})))
            .mount(&b.server)
            .await;
        Mock::given(method("POST"))
            .and(path(at("603")))
            .respond_with(ResponseTemplate::new(409).set_body_json(serde_json::json!({"error": "Webhook is gone"})))
            .mount(&b.server)
            .await;
        Mock::given(method("POST"))
            .and(path(at("604")))
            .respond_with(reply(none))
            .mount(&b.server)
            .await;
        Mock::given(method("POST"))
            .and(path(at("606")))
            .respond_with(reply(
                serde_json::json!({"deleted": ["42"], "gone": [], "failed": ["41"]}),
            ))
            .mount(&b.server)
            .await;

        // no vault known on this PC at all
        b.hands.run_deletes().await;

        let left = saved_deletes(&b.dir);
        assert_eq!(left.len(), 1, "{left:?}");
        assert_eq!((left[0].file_id.as_str(), left[0].parked), ("g6", true));
        assert_eq!(left[0].message_ids, ["41"]);
        let batches: Vec<usize> = asked(&b.server, "POST", &at("604"))
            .await
            .iter()
            .map(|r| {
                let body: serde_json::Value = serde_json::from_slice(&r.body).unwrap();
                body["messageIds"].as_array().unwrap().len()
            })
            .collect();
        assert_eq!(batches, [50, 10]);
        let events: Vec<Event> = b.events.try_iter().collect();
        for row in ["del:g1", "del:g2", "del:g3", "del:g4"] {
            assert!(events.contains(&Event::TransferGone(row.into())), "{row}");
        }
        let said = |part: &str| {
            events
                .iter()
                .any(|e| matches!(e, Event::Status(Status::Problem(p)) if p.contains(part)))
        };
        assert!(said(
            "g2.zip stays in Discord: the vault channel that posted it isn't yours anymore"
        ));
        assert!(said(
            "g3.zip stays in Discord: the webhook that posted it was deleted there"
        ));
        assert!(events.contains(&Event::Transfer(TransferRow {
            id: "del:g6".into(),
            name: "g6.zip".into(),
            size: 0,
            direction: Direction::Down,
            state: TransferState::RemoveFailed { left: 1 },
        })));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_server_without_that_route_keeps_them_for_later() {
        let b = bench().await;
        save_deletes(&b.dir, &[pending("h1", "605", &["51"]), pending("h2", "607", &["52"])]);
        // nothing mounted: the 404 of a server that doesn't have the route
        b.hands.run_deletes().await;
        assert_eq!(
            saved_deletes(&b.dir),
            [pending("h1", "605", &["51"]), pending("h2", "607", &["52"])]
        );
        assert_eq!(asked(&b.server, "POST", "/api/v2/webhooks/").await.len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn signing_out_drops_the_delete_list() {
        let b = bench().await;
        save_deletes(&b.dir, &[pending("k1", "608", &["61"])]);
        assert_eq!(b.hands.end_sign_in().await, 1);
        assert!(!store::deletes_file(&b.dir).exists());
        let events: Vec<Event> = b.events.try_iter().collect();
        assert!(events.contains(&Event::TransferGone("del:k1".into())));
        assert!(b.hands.state().session.is_none());
    }
}
