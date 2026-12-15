//! The window. Draws the model each frame, hands network and disk work to the
//! worker, and applies what comes back. Native dialogs (pick files, save as,
//! choose a folder) open here, over the window.

use std::{
    path::PathBuf,
    sync::{
        mpsc::{self, Receiver},
        Arc, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use eframe::egui;

use crate::{
    graphics,
    model::{Action, AppUpdate, Dialog, Direction, Gate, JoinStep, Model, Page, Status, TransferState, UploadDialog},
    platform,
    skin::{self, Skin},
    store::{self, Settings},
    tray::{self, Ask, Tray},
    view,
    worker::{Cmd, Event, Worker},
};

/// Look for a new version at most once a day (plan A8).
const UPDATE_EVERY_SECS: u64 = 24 * 60 * 60;

pub fn run() -> eframe::Result {
    // Opening DiscVault while it runs in the tray brings that copy's window
    // back; this second process ends here without opening one of its own.
    let (asks_tx, asks) = mpsc::channel::<Ask>();
    let wake: Arc<OnceLock<egui::Context>> = Arc::default();
    let (tx, waker) = (asks_tx.clone(), wake.clone());
    let first = platform::single_instance(move || {
        let _ = tx.send(Ask::Open);
        if let Some(ctx) = waker.get() {
            ctx.request_repaint();
        }
    });
    if !first {
        return Ok(());
    }

    let options = eframe::NativeOptions {
        renderer: eframe::Renderer::Wgpu,
        wgpu_options: graphics::wgpu_options(),
        viewport: egui::ViewportBuilder::default()
            .with_title("DiscVault")
            .with_inner_size([1040.0, 680.0])
            .with_min_inner_size([760.0, 520.0])
            .with_drag_and_drop(true)
            // only for the flicker tests: DirectComposition needs a see-through window
            .with_transparent(graphics::switches().composed)
            .with_icon(std::sync::Arc::new(egui::IconData {
                rgba: include_bytes!("../assets/icon/window-64.rgba").to_vec(),
                width: 64,
                height: 64,
            })),
        ..Default::default()
    };
    eframe::run_native(
        "DiscVault",
        options,
        Box::new(move |cc| {
            let _ = wake.set(cc.egui_ctx.clone());
            graphics::record(&store::data_dir(), cc.wgpu_render_state.as_ref());
            let mut window = Window::new(&cc.egui_ctx, &asks_tx, asks)?;
            // Fonts set during a frame only arrive in the next one, and the first
            // frame already draws with the look's named families: set them now.
            skin::apply(&cc.egui_ctx, window.model.prefs.skin);
            window.applied = Some(window.model.prefs.skin);
            Ok(Box::new(window))
        }),
    )
}

struct Window {
    model: Model,
    /// The look the context currently has; fonts are only rebuilt when it changes.
    applied: Option<Skin>,
    worker: Worker,
    dir: PathBuf,
    last_update_check: u64,
    /// The PC is being kept awake for a transfer.
    awake: bool,
    /// The user said quit, uploads or not.
    quitting: bool,
    /// The icon by the clock; `None` if Windows wouldn't add it, and then
    /// closing the window quits as it did before 0.1.2.
    tray: Option<Tray>,
    /// From the tray menu, and from a second launch of DiscVault.
    asks: Receiver<Ask>,
}

impl Window {
    fn new(
        ctx: &egui::Context,
        asks_tx: &mpsc::Sender<Ask>,
        asks: Receiver<Ask>,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let dir = store::data_dir();
        let mut model = Model::new();
        let saved = store::load_settings(&dir);
        match &saved {
            Some(s) => model.prefs = s.prefs.clone(),
            // first run: motion follows Windows' own setting
            None => model.prefs.reduce_motion = !platform::windows_animates(),
        }
        let worker = Worker::start(ctx.clone(), dir.clone(), model.prefs.pieces_at_once)?;
        worker.send(Cmd::Start);
        let last_update_check = saved.map(|s| s.last_update_check).unwrap_or(0);
        let mut window = Self {
            model,
            applied: None,
            worker,
            dir,
            last_update_check,
            awake: false,
            quitting: false,
            tray: Tray::new(ctx, asks_tx),
            asks,
        };
        if now_secs().saturating_sub(window.last_update_check) >= UPDATE_EVERY_SECS {
            window.check_for_updates(false);
        }
        Ok(window)
    }

    fn save_settings(&mut self) {
        let settings = Settings {
            prefs: self.model.prefs.clone(),
            last_update_check: self.last_update_check,
        };
        if let Err(e) = store::save_settings(&self.dir, &settings) {
            self.model.status = Status::Problem(format!("Couldn't save your settings: {e}"));
        }
    }

    fn check_for_updates(&mut self, asked: bool) {
        self.last_update_check = now_secs();
        self.save_settings();
        self.worker.send(Cmd::CheckForUpdates { asked });
    }

    fn apply(&mut self, event: Event) {
        let m = &mut self.model;
        match event {
            Event::Gate(g) => {
                if matches!(g, Gate::Welcome(_)) {
                    // signed out: nothing of the account stays open
                    m.dialog = None;
                }
                m.gate = g;
            }
            Event::Account(a) => m.account = a,
            Event::Files(files) => {
                if m.selected.as_ref().is_some_and(|id| !files.iter().any(|f| &f.id == id)) {
                    m.selected = None;
                }
                m.files = files;
            }
            Event::Transfer(row) => match m.transfers.iter_mut().find(|t| t.id == row.id) {
                Some(t) => *t = row,
                None => m.transfers.push(row),
            },
            Event::TransferGone(id) => m.transfers.retain(|t| t.id != id),
            Event::Status(s) => m.status = s,
            Event::Update(u) => {
                if u == AppUpdate::Restarting {
                    // the installer waits for this window to close
                    self.quitting = true;
                }
                m.update = u;
            }
            Event::Servers(list) => {
                if m.server.as_ref().is_some_and(|id| !list.iter().any(|s| &s.id == id)) {
                    m.server = None;
                    m.folder.clear();
                }
                m.servers = list;
            }
            Event::Members { server, members } => {
                if let Some(Dialog::Members(d)) = &mut m.dialog {
                    if d.server == server {
                        d.members = Some(members);
                        d.confirm_remove = None;
                        d.problem = None;
                    }
                }
            }
            Event::Invites { server, invites } => {
                if let Some(Dialog::Invite(d)) = &mut m.dialog {
                    if d.server == server {
                        d.invites = Some(invites);
                    }
                }
            }
            Event::InviteMade { server, link } => {
                if let Some(Dialog::Invite(d)) = &mut m.dialog {
                    if d.server == server {
                        d.link = Some(link);
                        d.making = false;
                        d.copied = false;
                        d.problem = None;
                    }
                }
            }
            Event::JoinFound { code, preview } => {
                if let Some(Dialog::Join { step, .. }) = &mut m.dialog {
                    *step = JoinStep::Found { code, preview };
                }
            }
            Event::Joined(server) => {
                if matches!(m.dialog, Some(Dialog::Join { .. })) {
                    m.dialog = None;
                }
                m.server = Some(server);
                m.folder.clear();
                m.selected = None;
                m.page = Page::Library;
            }
            Event::Left(server) => {
                if matches!(&m.dialog, Some(Dialog::Leave { server: s }) if *s == server) {
                    m.dialog = None;
                }
                if m.server.as_ref() == Some(&server) {
                    m.server = None;
                    m.folder.clear();
                    m.selected = None;
                }
            }
            Event::DialogProblem(message) => {
                if matches!(m.dialog, Some(Dialog::Leave { .. }) | None) {
                    // no dialog to show it in: the status line says it
                    m.dialog = None;
                    m.status = Status::Problem(message);
                    return;
                }
                match &mut m.dialog {
                    Some(Dialog::Join { step, .. }) => *step = JoinStep::Failed(message),
                    Some(Dialog::Invite(d)) => {
                        d.making = false;
                        d.problem = Some(message);
                    }
                    Some(Dialog::Members(d)) => {
                        d.confirm_remove = None;
                        d.problem = Some(message);
                    }
                    Some(Dialog::Upload(d)) => d.problem = Some(message),
                    Some(Dialog::Edit(d)) => d.problem = Some(message),
                    Some(Dialog::Leave { .. }) | None => {}
                }
            }
        }
    }

    fn handle(&mut self, action: Action, frame: &eframe::Frame) {
        match action {
            Action::SignIn => self.worker.send(Cmd::SignIn),
            Action::CancelWait => self.worker.send(Cmd::CancelWait),
            Action::OpenDiscord => {
                let _ = open::that_detached("https://discord.com/app");
            }
            Action::PickChannel => self.worker.send(Cmd::PickChannel { from_settings: false }),
            Action::ChangeChannel => self.worker.send(Cmd::PickChannel { from_settings: true }),
            Action::Upload => {
                let picked = rfd::FileDialog::new()
                    .set_title("Upload files")
                    .set_parent(frame)
                    .pick_files();
                if let Some(paths) = picked.filter(|p| !p.is_empty()) {
                    self.upload(paths);
                }
            }
            Action::Download(id) => {
                let Some(name) = self.model.files.iter().find(|f| f.id == id).map(|f| f.name.clone()) else {
                    return;
                };
                let folder = if self.model.prefs.downloads.is_empty() {
                    store::downloads_dir()
                } else {
                    PathBuf::from(&self.model.prefs.downloads)
                };
                let dest = rfd::FileDialog::new()
                    .set_title("Download")
                    .set_directory(folder)
                    .set_file_name(name)
                    .set_parent(frame)
                    .save_file();
                if let Some(dest) = dest {
                    self.worker.send(Cmd::Download { id, dest });
                    self.model.page = Page::Transfers;
                }
            }
            Action::Delete(id) => self.worker.send(Cmd::Delete(id)),
            Action::Pause(id) => self.worker.send(Cmd::Pause(id)),
            Action::Resume(id) => self.worker.send(Cmd::Resume(id)),
            Action::Cancel(id) => self.worker.send(Cmd::Cancel(id)),
            Action::Retry(id) => self.worker.send(Cmd::Retry(id)),
            Action::SetSkin(skin) => {
                self.model.prefs.skin = skin;
                self.save_settings();
            }
            Action::SetPiecesAtOnce(n) => {
                self.model.prefs.pieces_at_once = n;
                self.save_settings();
                self.worker.send(Cmd::SetPiecesAtOnce(n));
            }
            Action::SetKeepAwake(on) => {
                self.model.prefs.keep_awake = on;
                self.save_settings();
            }
            Action::SetReduceMotion(on) => {
                self.model.prefs.reduce_motion = on;
                self.save_settings();
            }
            Action::SetCloseQuits(on) => {
                self.model.prefs.close_quits = on;
                self.save_settings();
            }
            Action::ChooseDownloads => {
                let picked = rfd::FileDialog::new()
                    .set_title("Downloads folder")
                    .set_parent(frame)
                    .pick_folder();
                if let Some(folder) = picked {
                    self.model.prefs.downloads = folder.display().to_string();
                    self.save_settings();
                }
            }
            Action::SignOut => {
                self.model.transfers.clear();
                self.worker.send(Cmd::SignOut);
            }
            Action::CheckForUpdates => self.check_for_updates(true),
            Action::RestartToUpdate => self.worker.send(Cmd::RestartToUpdate),
            Action::QuitAnyway => {
                self.quitting = true;
                self.model.quit_prompt = None;
            }
            Action::KeepRunning => self.model.quit_prompt = None,
            Action::UploadTo { paths, server, folder } => {
                self.model.page = Page::Transfers;
                self.worker.send(Cmd::UploadTo { paths, server, folder });
            }
            Action::PreviewInvite(code) => self.worker.send(Cmd::PreviewInvite(code)),
            Action::AcceptInvite(code) => self.worker.send(Cmd::AcceptInvite(code)),
            Action::LoadMembers(server) => self.worker.send(Cmd::Members(server)),
            Action::RemoveMember { server, user } => self.worker.send(Cmd::RemoveMember { server, user }),
            Action::Leave(server) => self.worker.send(Cmd::Leave(server)),
            Action::LoadInvites(server) => self.worker.send(Cmd::Invites(server)),
            Action::MakeInvite { server, days } => self.worker.send(Cmd::MakeInvite { server, days }),
            Action::RevokeInvite { server, hint } => self.worker.send(Cmd::RevokeInvite { server, hint }),
            Action::EditFile { id, title, folder } => self.worker.send(Cmd::EditFile { id, title, folder }),
        }
    }

    /// Files picked or dropped. With shared servers it first asks which
    /// server and folder they go into (plan A4); without, they go straight in.
    fn upload(&mut self, paths: Vec<PathBuf>) {
        let m = &mut self.model;
        if m.gate != Gate::Ready {
            m.status = Status::Problem("Choose a vault channel first: Settings, Vault channel.".into());
            return;
        }
        if m.uses_servers() {
            let current = m.current_server().filter(|s| s.can_upload).map(|s| s.id.clone());
            let Some(server) = current.or_else(|| m.servers.iter().find(|s| s.can_upload).map(|s| s.id.clone())) else {
                m.status = Status::Problem(
                    "None of your servers takes uploads from you yet. Pick a channel in a Discord server you can post in: Settings, Vault channel."
                        .into(),
                );
                return;
            };
            let here = m.current_server().is_some_and(|s| s.id == server);
            m.dialog = Some(Dialog::Upload(UploadDialog {
                paths,
                folder: if here { m.folder.clone() } else { String::new() },
                server,
                new_folder: String::new(),
                problem: None,
            }));
            return;
        }
        if !m.account.as_ref().is_some_and(|a| a.vault.is_some()) {
            m.status = Status::Problem("Choose a vault channel first: Settings, Vault channel.".into());
            return;
        }
        m.page = Page::Transfers;
        self.worker.send(Cmd::Upload(paths));
    }

    /// Brings the window back from the tray, or from the taskbar.
    fn show_window(&self, ctx: &egui::Context) {
        ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true));
        if ctx.input(|i| i.viewport().minimized == Some(true)) {
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
        }
        ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
    }

    fn running_uploads(&self) -> usize {
        self.model
            .transfers
            .iter()
            .filter(|t| t.direction == Direction::Up && matches!(t.state, TransferState::Running { .. }))
            .count()
    }
}

impl eframe::App for Window {
    /// Runs before every frame, and also while the window is hidden in the
    /// tray (then without drawing), whenever the worker or the tray wakes it.
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        while let Ok(event) = self.worker.events.try_recv() {
            self.apply(event);
        }

        // keep the PC awake while anything moves (plan 4.4 step 6)
        let want_awake = self.model.prefs.keep_awake && self.model.active_transfers() > 0;
        if want_awake != self.awake {
            platform::keep_awake(want_awake);
            self.awake = want_awake;
        }

        let active = self.model.active_transfers();
        if let Some(tray) = &mut self.tray {
            tray.set_tooltip(tray::tooltip(active));
        }

        while let Ok(ask) = self.asks.try_recv() {
            match ask {
                Ask::Open => self.show_window(ctx),
                // quitting from the tray mid-upload asks first, in the window
                Ask::Quit => match self.running_uploads() {
                    0 => {
                        self.quitting = true;
                        ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                    }
                    n => {
                        self.show_window(ctx);
                        self.model.quit_prompt = Some(n);
                    }
                },
            }
        }

        // Closing the window hides it in the tray, where transfers carry on.
        // With "Quit DiscVault when the window closes" on (or no tray), closing
        // mid-upload asks first; the upload resumes next time. Handled here, not
        // in `ui`: a minimized window can be closed from the taskbar, and then
        // eframe runs only `logic`.
        if ctx.input(|i| i.viewport().close_requested()) && !self.quitting {
            if self.tray.is_some() && !self.model.prefs.close_quits {
                ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
                ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
            } else {
                let n = self.running_uploads();
                if n > 0 {
                    ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
                    self.show_window(ctx);
                    self.model.quit_prompt = Some(n);
                }
            }
        }

        if self.model.update == AppUpdate::Restarting {
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
        }
    }

    /// Opaque, also when the flicker tests make the window see-through.
    fn clear_color(&self, visuals: &egui::Visuals) -> [f32; 4] {
        visuals.panel_fill.to_normalized_gamma_f32()
    }

    fn ui(&mut self, ui: &mut egui::Ui, frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        if let Some(fps) = graphics::switches().steady_fps {
            ctx.request_repaint_after(std::time::Duration::from_secs_f32(1.0 / fps));
        }
        if self.applied != Some(self.model.prefs.skin) {
            skin::apply(&ctx, self.model.prefs.skin);
            self.applied = Some(self.model.prefs.skin);
        }

        // files dropped anywhere on the window are uploaded (plan 4.4)
        let (hovering, dropped) = ctx.input(|i| {
            (
                !i.raw.hovered_files.is_empty(),
                i.raw
                    .dropped_files
                    .iter()
                    .map(|f| f.path().to_path_buf())
                    .collect::<Vec<_>>(),
            )
        });
        self.model.dropping = hovering && self.model.gate == Gate::Ready && self.model.dialog.is_none();
        if !dropped.is_empty() {
            self.upload(dropped);
        }

        for action in view::draw(ui, &mut self.model) {
            let quit = action == Action::QuitAnyway;
            self.handle(action, frame);
            if quit {
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            }
        }
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
