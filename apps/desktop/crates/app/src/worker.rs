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
    model::{
        Account, AppUpdate, DialogKind, Direction, FileRow, Gate, InviteRow, JoinPreview, MemberRow, Secret,
        ServerTile, Status, Step, TransferRow, TransferState,
    },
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
    /// What went wrong, for the dialog that asked (dropped if it closed).
    DialogProblem {
        kind: DialogKind,
        message: String,
    },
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
    /// The newest vault (the only one before shared servers).
    vault: Option<VaultInfo>,
    /// Every active vault, one per Discord server.
    vaults: Vec<VaultInfo>,
    /// The servers as last read; `None` before the first read and on a
    /// DiscVault server without shared servers.
    servers: Option<Vec<Server>>,
    /// The DiscVault server has no shared servers (its `/servers` is a 404):
    /// one vault, one implicit server. Set only from that answer.
    older_server: bool,
    /// Webhooks of vaults this account no longer has (it left that Discord
    /// server, was removed, or changed channel), kept in memory only until
    /// what they posted for cancelled uploads is removed.
    retiring: Vec<WebhookUrl>,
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

    /// The Discord server to upload into for a DiscVault server; `Ok(None)`
    /// without shared servers.
    fn guild_of(&self, server: &str) -> Result<Option<String>, String> {
        let st = self.state();
        if st.older_server {
            return Ok(None);
        }
        let list = st.servers.as_deref().unwrap_or_default();
        match list.iter().find(|s| s.id == server) {
            Some(s) if s.can_upload => Ok(Some(s.guild_id.clone())),
            Some(s) => Err(format!(
                "You can't upload into {} yet: pick a channel in its Discord server first (Settings, Vault channel).",
                s.name
            )),
            None => Err("That server isn't in your list anymore.".to_owned()),
        }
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
        let epoch = self.state().epoch;
        let fresh = fresh.await;
        if self.state().epoch != epoch {
            return;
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
        let (gate_now, servers, servers_problem, gone, stop) = {
            let mut st = self.state();
            let (servers, servers_problem) = match servers_reply {
                ServersReply::List(list) => {
                    st.older_server = false;
                    (Some(list), None)
                }
                ServersReply::Older => {
                    st.older_server = true;
                    (None, None)
                }
                ServersReply::Failed(e) if st.older_server => (None, Some(e)),
                // never None here: that would mean "an older server" to vault_for
                ServersReply::Failed(e) => (Some(st.servers.clone().unwrap_or_default()), Some(e)),
            };
            // vaults about to disappear (left, removed, or a changed channel):
            // their webhooks stay known in memory until their pieces are removed
            let gone = gone_vaults(&st.vaults, st.vault.as_ref(), &vaults);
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
            (st.gate.clone(), servers, servers_problem, gone, stop)
        };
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
        self.send(Event::Files(rows(&files, Some(&me.user_id))));
        match servers_problem {
            Some(e) => self.problem(format!("Couldn't read your servers: {e}")),
            None => self.status(Status::Quiet),
        }
        self.retire(gone, stop).await;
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
        self.send(Event::Servers(Vec::new()));
        self.send(Event::Files(Vec::new()));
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

    /// Vaults this account no longer has: their webhooks are kept (in memory
    /// only) until what they posted is removed, uploads into the Discord
    /// servers in `stop` are cancelled (which removes their pieces), and the
    /// queued deletes run while the webhooks are still known.
    async fn retire(self: &Arc<Self>, gone: Vec<VaultInfo>, stop: Vec<String>) {
        if gone.is_empty() && stop.is_empty() {
            return;
        }
        let cancel: Vec<(String, String)> = {
            let mut st = self.state();
            for hook in gone.iter().filter_map(|v| v.webhook.clone()) {
                if !st.retiring.iter().any(|h| h.id() == hook.id()) {
                    st.retiring.push(hook);
                }
            }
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
        let (file, session, newest, mine, me) = {
            let st = self.state();
            (
                st.library.iter().find(|f| f.manifest.file_id == id).cloned(),
                st.session.clone(),
                st.vault.as_ref().map(|v| v.webhook_id.clone()),
                st.vaults.iter().map(|v| v.webhook_id.clone()).collect::<Vec<_>>(),
                st.user_id.clone(),
            )
        };
        let (Some(file), Some(session)) = (file, session) else {
            return;
        };
        let name = file.manifest.title.clone();
        // when the server leaves the pieces to the app, they go through the
        // webhook that posted them if it is one of this account's vaults; an
        // older server sends no webhookId and means the newest vault
        let hook_id = match &file.webhook_id {
            Some(w) => mine.contains(w).then(|| w.clone()),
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

    /// Removes queued messages from Discord, one file at a time, until the
    /// queue for this channel is empty or something fails.
    async fn run_deletes(self: &Arc<Self>) {
        // each vault channel removes what it posted
        let hooks: Vec<WebhookUrl> = {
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
            hooks
        };
        if hooks.is_empty() {
            return;
        }
        {
            let mut st = self.state();
            if st.deleting {
                return;
            }
            st.deleting = true;
        }
        let client = self.hooks();
        let mut q = self.deletes.lock().await;
        if q.is_none() {
            *q = Some(DeleteQueue::load(&store::deletes_file(&self.dir)).await);
        }
        let Some(queue) = q.as_mut() else {
            self.state().deleting = false;
            return;
        };
        for hook in &hooks {
            self.run_deletes_with(queue, &client, hook).await;
        }
        {
            // a retired webhook is forgotten once nothing of it is left to remove
            let mut st = self.state();
            let State { retiring, uploads, .. } = &mut *st;
            retiring.retain(|h| {
                queue.items.iter().any(|i| i.webhook_id == h.id()) || uploads.values().any(|j| j.webhook_id == h.id())
            });
        }
        drop(q);
        self.state().deleting = false;
    }

    /// Removes the queued messages one vault channel posted.
    async fn run_deletes_with(&self, queue: &mut DeleteQueue, client: &WebhookClient, hook: &WebhookUrl) {
        let never = AtomicBool::new(false);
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
            match queue.run_next(client, hook, &never, &progress).await {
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
    async fn dialog_problem(self: &Arc<Self>, kind: DialogKind, e: ApiError) {
        if e == ApiError::SignedOut {
            self.end_sign_in().await;
            self.gate(Gate::Welcome(Step::Failed(
                "Your sign-in on this PC ended. Sign in again.".into(),
            )));
        } else {
            self.send(Event::DialogProblem {
                kind,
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
            Err(e) => self.dialog_problem(DialogKind::Members, e).await,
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
            Err(e) => self.dialog_problem(DialogKind::Members, e).await,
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
                // server: stop uploads into it and remove what they posted
                // while their webhooks are still known
                let (gone, guild) = {
                    let st = self.state();
                    let guild = st
                        .servers
                        .as_ref()
                        .and_then(|list| list.iter().find(|s| s.id == server))
                        .map(|s| s.guild_id.clone());
                    let gone: Vec<VaultInfo> = match &guild {
                        Some(g) => st.vaults.iter().filter(|v| &v.guild_id == g).cloned().collect(),
                        None => Vec::new(),
                    };
                    (gone, guild)
                };
                self.retire(gone, guild.into_iter().collect()).await;
                self.refresh().await;
            }
            Err(e) => self.dialog_problem(DialogKind::Leave, e).await,
        }
    }

    async fn invites(self: &Arc<Self>, server: String) {
        let Some(s) = self.session() else { return };
        match self.api.invites(&s, &server).await {
            Ok(list) => self.send(Event::Invites {
                server,
                invites: invite_rows(&list),
            }),
            Err(e) => self.dialog_problem(DialogKind::Invite, e).await,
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
            Err(e) => self.dialog_problem(DialogKind::Invite, e).await,
        }
    }

    async fn revoke_invite(self: &Arc<Self>, server: String, hint: String) {
        let Some(s) = self.session() else { return };
        match self.api.revoke_invite(&s, &server, &hint).await {
            Ok(()) => {
                self.note("Invite turned off. Its link no longer works.");
                self.invites(server).await;
            }
            Err(e) => self.dialog_problem(DialogKind::Invite, e).await,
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
            Err(ApiError::SignedOut) => self.dialog_problem(DialogKind::Join, ApiError::SignedOut).await,
            Err(e) => self.send(Event::DialogProblem {
                kind: DialogKind::Join,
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
            Err(ApiError::SignedOut) => self.dialog_problem(DialogKind::Rename, ApiError::SignedOut).await,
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
            Err(e) => self.dialog_problem(DialogKind::Rename, e).await,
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
}
