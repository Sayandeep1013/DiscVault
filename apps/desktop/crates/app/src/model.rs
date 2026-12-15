//! What the screens show, as plain data. Screens read the model, change only
//! view state (page, search, selection) and return [`Action`]s for the rest, so
//! every state can be drawn in a test without a network.

use std::{fmt, path::PathBuf};

use serde::{Deserialize, Serialize};
use vault_core::api::invite_code;

use crate::skin::Skin;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Page {
    #[default]
    Library,
    Transfers,
    Settings,
}

/// Before the library: signing in and choosing the vault channel (plan 4.1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Gate {
    Welcome(Step),
    ChooseChannel(Step),
    Ready,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Step {
    #[default]
    Idle,
    /// The server is starting up (free hosting sleeps).
    Waking,
    /// The browser is open; waiting for it to come back.
    WaitingForBrowser,
    /// The step finished with a problem the user can act on.
    Failed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    Image,
    Video,
    Audio,
    Document,
    Archive,
    Other,
}

impl Kind {
    pub const ALL: [Kind; 6] = [
        Kind::Image,
        Kind::Video,
        Kind::Audio,
        Kind::Document,
        Kind::Archive,
        Kind::Other,
    ];

    pub fn of(name: &str) -> Kind {
        let ext = name
            .rsplit_once('.')
            .map(|(_, e)| e.to_ascii_lowercase())
            .unwrap_or_default();
        match ext.as_str() {
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "heic" | "tif" | "tiff" | "svg" | "raw" | "psd" => {
                Kind::Image
            }
            "mp4" | "mkv" | "mov" | "avi" | "webm" | "m4v" | "wmv" | "flv" => Kind::Video,
            "mp3" | "wav" | "flac" | "ogg" | "m4a" | "aac" | "opus" | "wma" => Kind::Audio,
            "pdf" | "doc" | "docx" | "txt" | "md" | "rtf" | "odt" | "xls" | "xlsx" | "csv" | "ppt" | "pptx"
            | "epub" => Kind::Document,
            "zip" | "7z" | "rar" | "tar" | "gz" | "xz" | "bz2" | "iso" | "zst" => Kind::Archive,
            _ => Kind::Other,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Kind::Image => "Pictures",
            Kind::Video => "Videos",
            Kind::Audio => "Music and audio",
            Kind::Document => "Documents",
            Kind::Archive => "Archives",
            Kind::Other => "Other",
        }
    }
}

/// File type shown on a sheet: the extension, or "FILE".
pub fn type_tag(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() && ext.len() <= 5 => ext.to_ascii_uppercase(),
        _ => "FILE".to_owned(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRow {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub pieces: u32,
    /// Already formatted for display, e.g. "14 Dec 2026".
    pub added: String,
    pub kind: Kind,
    /// Posted through an older vault channel or by the old bot.
    pub elsewhere: bool,
    /// Only the person who uploaded a file (or its server's owner) may delete it.
    pub can_delete: bool,
    /// The shared server it is in; `""` when the server has none (one implicit server).
    pub server: String,
    /// `""` is the top level, else a path like `Movies/2024`.
    pub folder: String,
    /// Who uploaded it, when the server says.
    pub uploader: Option<String>,
    /// May be moved or renamed: by its uploader, or the server's owner.
    pub can_edit: bool,
}

impl FileRow {
    pub fn new(id: &str, name: &str, size: u64, added: &str) -> Self {
        Self {
            id: id.to_owned(),
            name: name.to_owned(),
            size,
            pieces: vault_core::manifest::piece_count(size, vault_core::PIECE_SIZE),
            added: added.to_owned(),
            kind: Kind::of(name),
            elsewhere: false,
            can_delete: true,
            server: String::new(),
            folder: String::new(),
            uploader: None,
            can_edit: false,
        }
    }

    /// The same file in a shared server's folder, uploaded by `uploader`.
    pub fn placed(mut self, server: &str, folder: &str, uploader: &str) -> Self {
        self.server = server.to_owned();
        self.folder = folder.to_owned();
        self.uploader = Some(uploader.to_owned());
        self
    }
}

/// A DiscVault server on the rail: one Discord server's files, shared with its members.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerTile {
    pub id: String,
    pub name: String,
    /// This account made it: it invites and removes members.
    pub owner: bool,
    /// This account has a vault channel in its Discord server.
    pub can_upload: bool,
    pub members: u32,
    /// The whole library on a DiscVault server without shared servers: no
    /// members or invites.
    pub implicit: bool,
}

impl ServerTile {
    pub fn new(id: &str, name: &str, owner: bool, can_upload: bool, members: u32) -> Self {
        Self {
            id: id.to_owned(),
            name: name.to_owned(),
            owner,
            can_upload,
            members,
            implicit: false,
        }
    }
}

/// "River's server" -> "RS", "Film club" -> "FC", "旅行" -> "旅": the first
/// letter of the first two words, as Discord marks a server without an icon.
pub fn initials(name: &str) -> String {
    let out: String = name
        .split_whitespace()
        .filter_map(|w| w.chars().find(|c| c.is_alphanumeric()))
        .take(2)
        .flat_map(char::to_uppercase)
        .collect();
    if out.is_empty() {
        "?".to_owned()
    } else {
        out
    }
}

/// A folder inside the folder on screen, with what is in it (all the way down).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderRow {
    /// The whole path, e.g. `Movies/2024`.
    pub path: String,
    /// The last part, e.g. `2024`.
    pub name: String,
    pub files: usize,
    pub size: u64,
}

/// Text shown on screen but never printed: an invite code or link.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(pub String);

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(..)")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberRow {
    pub user_id: String,
    pub name: String,
    pub owner: bool,
    pub can_upload: bool,
    /// Already formatted, e.g. "1 Dec 2026".
    pub joined: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteRow {
    /// The code's first four characters.
    pub hint: String,
    /// Already formatted; `None`: never expires.
    pub expires: Option<String>,
    pub uses: u32,
    pub max_uses: Option<u32>,
}

/// What an invite leads to, before joining.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinPreview {
    pub name: String,
    pub owner_name: String,
    pub members: u32,
    pub files: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JoinStep {
    Typing,
    Checking,
    Found { code: Secret, preview: JoinPreview },
    Joining,
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteDialog {
    pub server: String,
    /// 1, 7 or 30; `None`: never expires.
    pub days: Option<u32>,
    pub making: bool,
    /// The link just made: shown this once.
    pub link: Option<Secret>,
    pub copied: bool,
    /// The live invites; `None` while loading.
    pub invites: Option<Vec<InviteRow>>,
    pub problem: Option<String>,
}

impl InviteDialog {
    pub fn new(server: &str) -> Self {
        Self {
            server: server.to_owned(),
            days: Some(7),
            making: false,
            link: None,
            copied: false,
            invites: None,
            problem: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MembersDialog {
    pub server: String,
    /// `None` while loading.
    pub members: Option<Vec<MemberRow>>,
    /// The member the owner pressed Remove for, waiting for "Yes, remove".
    pub confirm_remove: Option<String>,
    pub problem: Option<String>,
}

/// Where new files go: which server (only those this account can upload
/// into) and which folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadDialog {
    pub paths: Vec<PathBuf>,
    pub server: String,
    pub folder: String,
    /// A new folder's name, used instead of `folder` when filled in.
    pub new_folder: String,
    pub problem: Option<String>,
}

/// Move or rename a file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditDialog {
    pub file: String,
    pub title: String,
    pub folder: String,
    pub new_folder: String,
    pub problem: Option<String>,
}

/// The owner renames a server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenameDialog {
    pub server: String,
    pub name: String,
    pub saving: bool,
    pub problem: Option<String>,
}

/// Which dialog a reply from the worker is for; a reply for a dialog that
/// has closed meanwhile is dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DialogKind {
    Join,
    Invite,
    Members,
    /// Closes when pressed: its problems go to the status line.
    Leave,
    Rename,
}

/// The one dialog open over the window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Dialog {
    Join { input: String, step: JoinStep },
    Invite(InviteDialog),
    Members(MembersDialog),
    Leave { server: String },
    Upload(UploadDialog),
    Edit(EditDialog),
    Rename(RenameDialog),
}

impl Dialog {
    pub fn join() -> Self {
        Dialog::Join {
            input: String::new(),
            step: JoinStep::Typing,
        }
    }

    pub fn members(server: &str) -> Self {
        Dialog::Members(MembersDialog {
            server: server.to_owned(),
            members: None,
            confirm_remove: None,
            problem: None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Up,
    Down,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TransferState {
    Running {
        done: u64,
        bytes_per_sec: u64,
    },
    Paused {
        done: u64,
    },
    Failed {
        done: u64,
        message: String,
    },
    /// Can't go on (e.g. the account left that server): only Cancel, which
    /// removes what was uploaded.
    Stopped {
        done: u64,
        message: String,
    },
    /// Removing the file's messages from Discord.
    Removing {
        fraction: f32,
    },
    RemoveFailed {
        left: usize,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct TransferRow {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub direction: Direction,
    pub state: TransferState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    pub username: String,
    /// e.g. "#discvault in My Files"
    pub vault: Option<String>,
}

/// Saved in `settings.json`; anything missing from an older file takes its default.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Prefs {
    pub skin: Skin,
    pub downloads: String,
    pub pieces_at_once: u8,
    pub keep_awake: bool,
    /// Movement off (positions jump, colours still fade briefly). Starts as
    /// Windows' "Animation effects" setting says.
    pub reduce_motion: bool,
    /// Closing the window quits the app. Off: the window hides and DiscVault
    /// keeps running in the system tray, so transfers carry on.
    pub close_quits: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            skin: Skin::Graphite,
            downloads: String::new(),
            pieces_at_once: 2,
            keep_awake: true,
            reduce_motion: false,
            close_quits: false,
        }
    }
}

/// The line at the bottom of the window.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Status {
    #[default]
    Quiet,
    Updating,
    Note(String),
    Problem(String),
}

/// A newer DiscVault, for an app installed with Setup (plan R3).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum AppUpdate {
    /// Nothing known yet, or this copy wasn't installed with Setup.
    #[default]
    Idle,
    Checking,
    /// Downloading the new version, percent done.
    Downloading(u8),
    /// Downloaded: it installs the next time DiscVault starts, or now with a restart.
    Ready(String),
    /// The restart that installs it is starting: the window closes.
    Restarting,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Model {
    pub gate: Gate,
    pub page: Page,
    pub account: Option<Account>,
    pub files: Vec<FileRow>,
    pub search: String,
    pub kind: Option<Kind>,
    pub selected: Option<String>,
    /// File id waiting for the delete confirmation.
    pub confirm_delete: Option<String>,
    pub transfers: Vec<TransferRow>,
    pub prefs: Prefs,
    pub status: Status,
    pub version: String,
    /// Uploads still running when the window was asked to close (plan 4.4 step 5).
    pub quit_prompt: Option<usize>,
    /// Files are being dragged over the window.
    pub dropping: bool,
    pub update: AppUpdate,
    /// The rail's servers; on a DiscVault server without shared servers, one
    /// implicit server with the whole library.
    pub servers: Vec<ServerTile>,
    /// The servers couldn't be read yet (no list from before either): an
    /// upload would have to guess where to go, so it waits.
    pub servers_unknown: bool,
    /// The server on screen; `None`: the first.
    pub server: Option<String>,
    /// The folder on screen in that server; `""` is the top level.
    pub folder: String,
    pub dialog: Option<Dialog>,
}

impl Default for Gate {
    fn default() -> Self {
        Gate::Welcome(Step::Idle)
    }
}

impl Model {
    pub fn new() -> Self {
        Self {
            version: env!("CARGO_PKG_VERSION").to_owned(),
            ..Default::default()
        }
    }

    /// The server on screen: the chosen one, else the first. `None` before
    /// any are known (then the whole library shows, as before servers).
    pub fn current_server(&self) -> Option<&ServerTile> {
        self.server
            .as_ref()
            .and_then(|id| self.servers.iter().find(|s| &s.id == id))
            .or_else(|| self.servers.first())
    }

    /// Real shared servers, not just the implicit one.
    pub fn uses_servers(&self) -> bool {
        self.servers.iter().any(|s| !s.implicit)
    }

    /// Every file of the server on screen, in every folder. The implicit
    /// tile ("Other files", or the whole library on an older DiscVault
    /// server) holds every file whose server isn't on the rail: older files,
    /// and your own files in a server you left or were removed from.
    pub fn server_files(&self) -> Vec<&FileRow> {
        match self.current_server() {
            Some(s) if s.implicit => {
                let rail: Vec<&str> = self
                    .servers
                    .iter()
                    .filter(|t| !t.implicit)
                    .map(|t| t.id.as_str())
                    .collect();
                self.files
                    .iter()
                    .filter(|f| !rail.contains(&f.server.as_str()))
                    .collect()
            }
            Some(s) => self.files.iter().filter(|f| f.server == s.id).collect(),
            None => self.files.iter().collect(),
        }
    }

    /// An invite's preview, if it is still the one asked for: the Join
    /// dialog is open, checking, and its link still names that code.
    pub fn join_found(&mut self, code: Secret, preview: JoinPreview) {
        if let Some(Dialog::Join { input, step }) = &mut self.dialog {
            if *step == JoinStep::Checking && invite_code(input).as_deref() == Some(code.0.as_str()) {
                *step = JoinStep::Found { code, preview };
            }
        }
    }

    /// What went wrong, into the dialog it is for if that is still open and
    /// still about the same thing (`about`: the server id, or for Join the
    /// invite code); otherwise it is dropped. Leave's go to the status line.
    pub fn dialog_problem(&mut self, kind: DialogKind, about: &Secret, message: String) {
        let about = about.0.as_str();
        match (kind, &mut self.dialog) {
            (DialogKind::Leave, _) => self.status = Status::Problem(message),
            (DialogKind::Join, Some(Dialog::Join { input, step }))
                if matches!(step, JoinStep::Checking | JoinStep::Joining)
                    && invite_code(input).as_deref() == Some(about) =>
            {
                *step = JoinStep::Failed(message)
            }
            (DialogKind::Invite, Some(Dialog::Invite(d))) if d.server == about => {
                d.making = false;
                d.problem = Some(message);
            }
            (DialogKind::Members, Some(Dialog::Members(d))) if d.server == about => {
                d.confirm_remove = None;
                d.problem = Some(message);
            }
            (DialogKind::Rename, Some(Dialog::Rename(d))) if d.server == about => {
                d.saving = false;
                d.problem = Some(message);
            }
            _ => {}
        }
    }

    /// Files matching the kind filter: in the folder on screen, or, while
    /// searching, any file of the server whose name matches.
    pub fn visible_files(&self) -> Vec<&FileRow> {
        let needle = self.search.trim().to_lowercase();
        self.server_files()
            .into_iter()
            .filter(|f| self.kind.is_none_or(|k| f.kind == k))
            .filter(|f| {
                if needle.is_empty() {
                    f.folder == self.folder
                } else {
                    f.name.to_lowercase().contains(&needle)
                }
            })
            .collect()
    }

    /// The folders inside the one on screen, by name; none while searching.
    pub fn visible_folders(&self) -> Vec<FolderRow> {
        if !self.search.trim().is_empty() {
            return Vec::new();
        }
        let prefix = if self.folder.is_empty() {
            String::new()
        } else {
            format!("{}/", self.folder)
        };
        let mut out: Vec<FolderRow> = Vec::new();
        for f in self.server_files() {
            if self.kind.is_some_and(|k| f.kind != k) {
                continue;
            }
            let Some(rest) = f.folder.strip_prefix(&prefix) else {
                continue;
            };
            let Some(name) = rest.split('/').next().filter(|n| !n.is_empty()) else {
                continue;
            };
            let path = format!("{prefix}{name}");
            match out.iter_mut().find(|r| r.path == path) {
                Some(r) => {
                    r.files += 1;
                    r.size += f.size;
                }
                None => out.push(FolderRow {
                    path,
                    name: name.to_owned(),
                    files: 1,
                    size: f.size,
                }),
            }
        }
        out.sort_by_key(|r| r.name.to_lowercase());
        out
    }

    /// Every folder of a server (and each one above it), for choosing where
    /// a file goes; the top level is not in the list.
    pub fn folders_of(&self, server: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for f in self.files.iter().filter(|f| f.server == server) {
            let mut path = String::new();
            for part in f.folder.split('/').filter(|p| !p.is_empty()) {
                if !path.is_empty() {
                    path.push('/');
                }
                path.push_str(part);
                if !out.contains(&path) {
                    out.push(path.clone());
                }
            }
        }
        out.sort_by_key(|p| p.to_lowercase());
        out
    }

    pub fn count_of(&self, kind: Kind) -> usize {
        self.server_files().into_iter().filter(|f| f.kind == kind).count()
    }

    pub fn server_size(&self) -> u64 {
        self.server_files().into_iter().map(|f| f.size).sum()
    }

    pub fn total_size(&self) -> u64 {
        self.files.iter().map(|f| f.size).sum()
    }

    pub fn active_transfers(&self) -> usize {
        self.transfers
            .iter()
            .filter(|t| matches!(t.state, TransferState::Running { .. } | TransferState::Removing { .. }))
            .count()
    }
}

/// `Movies/2024` -> [("Movies", "Movies"), ("2024", "Movies/2024")]: each
/// part of a folder path with the path up to it, for the breadcrumb.
pub fn crumbs(folder: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut path = String::new();
    for part in folder.split('/').filter(|p| !p.is_empty()) {
        if !path.is_empty() {
            path.push('/');
        }
        path.push_str(part);
        out.push((part.to_owned(), path.clone()));
    }
    out
}

/// What a screen asks the app to do.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    SignIn,
    CancelWait,
    OpenDiscord,
    PickChannel,
    Upload,
    Download(String),
    Delete(String),
    Pause(String),
    Resume(String),
    Cancel(String),
    Retry(String),
    SetSkin(Skin),
    SetPiecesAtOnce(u8),
    SetKeepAwake(bool),
    SetReduceMotion(bool),
    SetCloseQuits(bool),
    ChooseDownloads,
    ChangeChannel,
    SignOut,
    CheckForUpdates,
    RestartToUpdate,
    QuitAnyway,
    KeepRunning,
    /// Upload into a server's folder (`""`: the top level).
    UploadTo {
        paths: Vec<PathBuf>,
        server: String,
        folder: String,
    },
    PreviewInvite(Secret),
    AcceptInvite(Secret),
    LoadMembers(String),
    RemoveMember {
        server: String,
        user: String,
    },
    Leave(String),
    LoadInvites(String),
    /// `days`: 1, 7 or 30; `None`: never expires.
    MakeInvite {
        server: String,
        days: Option<u32>,
    },
    RevokeInvite {
        server: String,
        hint: String,
    },
    /// Move or rename; `None` leaves that part as it is.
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

/// "1.4 GB", "820 KB", "0 bytes": decimal units, like Windows Explorer's sizes read.
pub fn human_size(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["bytes", "KB", "MB", "GB", "TB"];
    if bytes < 1000 {
        return if bytes == 1 {
            "1 byte".to_owned()
        } else {
            format!("{bytes} bytes")
        };
    }
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1000.0 && unit < UNITS.len() - 1 {
        value /= 1000.0;
        unit += 1;
    }
    if value >= 100.0 {
        format!("{value:.0} {}", UNITS[unit])
    } else if value >= 10.0 {
        format!("{value:.1} {}", UNITS[unit])
    } else {
        format!("{value:.2} {}", UNITS[unit])
    }
}

/// "3 min left", "40 s left", "2 h 5 min left".
pub fn time_left(seconds: u64) -> String {
    match seconds {
        0..=59 => format!("{seconds} s left"),
        60..=3599 => format!("{} min left", seconds.div_ceil(60)),
        _ => format!("{} h {} min left", seconds / 3600, (seconds % 3600) / 60),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tile(id: &str, implicit: bool) -> ServerTile {
        ServerTile {
            implicit,
            ..ServerTile::new(id, id, false, false, 1)
        }
    }

    #[test]
    fn other_files_holds_every_file_outside_the_rail() {
        let mut m = Model::new();
        m.servers = vec![tile("sp_a", false), tile("", true)];
        m.files = vec![
            FileRow::new("1", "a.txt", 1, "").placed("sp_a", "", "me"),
            FileRow::new("2", "old.txt", 1, ""),
            FileRow::new("3", "left.txt", 1, "").placed("sp_gone", "Movies", "me"),
        ];
        let ids = |m: &Model| m.server_files().iter().map(|f| f.id.clone()).collect::<Vec<String>>();
        assert_eq!(ids(&m), vec!["1".to_owned()]);
        m.server = Some(String::new());
        assert_eq!(ids(&m), vec!["2".to_owned(), "3".to_owned()]);
        assert_eq!(m.visible_folders().len(), 1, "a left server's folders still show");
    }

    fn join_model(input: &str, step: JoinStep) -> Model {
        Model {
            dialog: Some(Dialog::Join {
                input: input.into(),
                step,
            }),
            ..Model::new()
        }
    }

    fn preview() -> JoinPreview {
        JoinPreview {
            name: "Film night".into(),
            owner_name: "Mira".into(),
            members: 2,
            files: 3,
        }
    }

    #[test]
    fn a_stale_invite_preview_is_dropped() {
        let code = || Secret("Ab3_x-9QzPq1".into());
        let mut m = join_model("https://dv.example/join/Ab3_x-9QzPq1.", JoinStep::Checking);
        m.join_found(code(), preview());
        assert!(matches!(
            &m.dialog,
            Some(Dialog::Join {
                step: JoinStep::Found { .. },
                ..
            })
        ));
        // the link changed meanwhile, or the dialog went back to typing
        let mut m = join_model("Zz9_other000", JoinStep::Checking);
        m.join_found(code(), preview());
        assert!(matches!(
            &m.dialog,
            Some(Dialog::Join {
                step: JoinStep::Checking,
                ..
            })
        ));
        let mut m = join_model("Ab3_x-9QzPq1", JoinStep::Typing);
        m.join_found(code(), preview());
        assert!(matches!(
            &m.dialog,
            Some(Dialog::Join {
                step: JoinStep::Typing,
                ..
            })
        ));
    }

    #[test]
    fn a_problem_goes_only_to_its_dialog() {
        let about = |s: &str| Secret(s.to_owned());
        let mut m = join_model("Ab3_x-9QzPq1", JoinStep::Checking);
        m.dialog_problem(DialogKind::Members, &about("sp_a"), "late".into());
        assert!(matches!(
            &m.dialog,
            Some(Dialog::Join {
                step: JoinStep::Checking,
                ..
            })
        ));
        assert_eq!(m.status, Status::Quiet);
        // the answer for a code typed before this one
        m.dialog_problem(DialogKind::Join, &about("Old0Code1234"), "Expired".into());
        assert!(matches!(
            &m.dialog,
            Some(Dialog::Join {
                step: JoinStep::Checking,
                ..
            })
        ));
        m.dialog_problem(
            DialogKind::Join,
            &about("Ab3_x-9QzPq1"),
            "This invite is invalid or has expired".into(),
        );
        assert!(matches!(
            &m.dialog,
            Some(Dialog::Join {
                step: JoinStep::Failed(_),
                ..
            })
        ));
        m.dialog_problem(
            DialogKind::Leave,
            &about("sp_a"),
            "The owner can't leave their own server".into(),
        );
        assert_eq!(
            m.status,
            Status::Problem("The owner can't leave their own server".into())
        );
        let mut m = Model {
            dialog: Some(Dialog::Rename(RenameDialog {
                server: "sp_a".into(),
                name: String::new(),
                saving: true,
                problem: None,
            })),
            ..Model::new()
        };
        // a rename of another server, answered late
        m.dialog_problem(DialogKind::Rename, &about("sp_b"), "Not allowed".into());
        assert!(matches!(&m.dialog, Some(Dialog::Rename(d)) if d.saving && d.problem.is_none()));
        m.dialog_problem(
            DialogKind::Rename,
            &about("sp_a"),
            "A server name is 1 to 60 characters".into(),
        );
        assert!(matches!(&m.dialog, Some(Dialog::Rename(d)) if !d.saving && d.problem.is_some()));
        m.dialog = None;
        m.dialog_problem(DialogKind::Invite, &about("sp_a"), "late".into());
        assert_eq!(m.dialog, None);
    }

    #[test]
    fn sizes_read_like_explorer() {
        assert_eq!(human_size(0), "0 bytes");
        assert_eq!(human_size(1), "1 byte");
        assert_eq!(human_size(999), "999 bytes");
        assert_eq!(human_size(1_420_000_000), "1.42 GB");
        assert_eq!(human_size(30_000_000), "30.0 MB");
        assert_eq!(human_size(820_000), "820 KB");
    }

    #[test]
    fn kinds_and_tags() {
        assert_eq!(Kind::of("Holiday.MP4"), Kind::Video);
        assert_eq!(Kind::of("taxes 2026.pdf"), Kind::Document);
        assert_eq!(Kind::of("no-extension"), Kind::Other);
        assert_eq!(type_tag("photo.jpeg"), "JPEG");
        assert_eq!(type_tag(".bashrc"), "FILE");
        assert_eq!(type_tag("archive.tar.gz"), "GZ");
    }

    #[test]
    fn search_and_filter() {
        let mut m = Model::new();
        m.files = vec![
            FileRow::new("1", "Holiday.mp4", 10, "1 Dec 2026"),
            FileRow::new("2", "holiday notes.txt", 10, "1 Dec 2026"),
            FileRow::new("3", "旅行の写真.jpg", 10, "1 Dec 2026"),
        ];
        m.search = "HOLIDAY".into();
        assert_eq!(m.visible_files().len(), 2);
        m.kind = Some(Kind::Video);
        assert_eq!(m.visible_files().len(), 1);
        m.search = "写真".into();
        m.kind = None;
        assert_eq!(m.visible_files()[0].id, "3");
    }

    fn shared() -> Model {
        let mut m = Model::new();
        m.servers = vec![
            ServerTile::new("sp_1", "River's server", true, true, 3),
            ServerTile::new("sp_2", "Film club", false, false, 9),
        ];
        m.files = vec![
            FileRow::new("1", "Goa.mp4", 10, "1 Dec 2026").placed("sp_1", "Movies/2024", "river"),
            FileRow::new("2", "Old.mp4", 5, "1 Dec 2026").placed("sp_1", "Movies", "Mira"),
            FileRow::new("3", "cat.jpg", 1, "1 Dec 2026").placed("sp_1", "", "river"),
            FileRow::new("4", "notes.txt", 1, "1 Dec 2026").placed("sp_1", "Photos", "river"),
            FileRow::new("5", "Heat.mkv", 7, "1 Dec 2026").placed("sp_2", "", "Mira"),
        ];
        m
    }

    #[test]
    fn a_server_shows_its_folders_then_files() {
        let mut m = shared();
        assert_eq!(m.current_server().unwrap().id, "sp_1", "the first, until one is chosen");
        let folders = m.visible_folders();
        assert_eq!(
            folders
                .iter()
                .map(|f| (f.name.as_str(), f.files, f.size))
                .collect::<Vec<(&str, usize, u64)>>(),
            vec![("Movies", 2, 15), ("Photos", 1, 1)]
        );
        assert_eq!(m.visible_files().len(), 1, "only the top level's own files");
        m.folder = "Movies".into();
        assert_eq!(m.visible_folders()[0].path, "Movies/2024");
        assert_eq!(m.visible_files()[0].id, "2");
        // searching looks in every folder, and shows no folders
        m.search = "goa".into();
        assert!(m.visible_folders().is_empty());
        assert_eq!(m.visible_files()[0].id, "1");
        m.server = Some("sp_2".into());
        m.search.clear();
        m.folder.clear();
        assert_eq!(m.visible_files()[0].id, "5");
        assert_eq!(m.count_of(Kind::Video), 1);
        assert_eq!(m.folders_of("sp_1"), ["Movies", "Movies/2024", "Photos"]);
    }

    #[test]
    fn breadcrumbs_and_initials() {
        assert_eq!(
            crumbs("Movies/2024"),
            vec![
                ("Movies".to_owned(), "Movies".to_owned()),
                ("2024".to_owned(), "Movies/2024".to_owned())
            ]
        );
        assert!(crumbs("").is_empty());
        assert_eq!(initials("River's server"), "RS");
        assert_eq!(initials("film"), "F");
        assert_eq!(initials("旅行 仲間"), "旅仲");
        assert_eq!(initials("  "), "?");
    }

    #[test]
    fn secrets_never_print() {
        let s = Secret("https://dv.example/join/Ab3_x-9QzPq1".into());
        assert_eq!(format!("{s:?}"), "Secret(..)");
        let a = Action::AcceptInvite(s);
        assert!(!format!("{a:?}").contains("Ab3_"));
    }

    #[test]
    fn time_left_reads_well() {
        assert_eq!(time_left(40), "40 s left");
        assert_eq!(time_left(170), "3 min left");
        assert_eq!(time_left(7500), "2 h 5 min left");
    }
}
