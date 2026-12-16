//! What the engine tells a window, as plain data: the rows and states the
//! worker sends in its events, and the saved preferences. No view state lives
//! here (pages, dialogs, search, selection): that is the window's own.
//!
//! Each type derives `Serialize`, so a webview can be sent it later.

use std::fmt;

use serde::{Deserialize, Serialize};

/// Before the library: signing in and choosing the vault channel (plan 4.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum Gate {
    Welcome(Step),
    ChooseChannel(Step),
    Ready,
}

impl Default for Gate {
    fn default() -> Self {
        Gate::Welcome(Step::Idle)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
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

/// Text shown on screen but never printed: an invite code or link.
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct Secret(pub String);

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(..)")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberRow {
    pub user_id: String,
    pub name: String,
    pub owner: bool,
    pub can_upload: bool,
    /// Already formatted, e.g. "1 Dec 2026".
    pub joined: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteRow {
    /// The code's first four characters.
    pub hint: String,
    /// Already formatted; `None`: never expires.
    pub expires: Option<String>,
    pub uses: u32,
    pub max_uses: Option<u32>,
}

/// What an invite leads to, before joining.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinPreview {
    pub name: String,
    pub owner_name: String,
    pub members: u32,
    pub files: u32,
}

/// Which dialog a reply from the worker is for; a reply for a dialog that
/// has closed meanwhile is dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum DialogKind {
    Join,
    Invite,
    Members,
    /// Closes when pressed: its problems go to the status line.
    Leave,
    Rename,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Direction {
    Up,
    Down,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRow {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub direction: Direction,
    pub state: TransferState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub username: String,
    /// e.g. "#discvault in My Files"
    pub vault: Option<String>,
}

/// The window's look, saved in `settings.json` by name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum Skin {
    Blueprint,
    Discord,
    Midnight,
    #[default]
    Graphite,
}

impl Skin {
    /// In the order Settings shows them.
    pub const ALL: [Skin; 4] = [Skin::Graphite, Skin::Blueprint, Skin::Midnight, Skin::Discord];

    pub fn label(self) -> &'static str {
        match self {
            Skin::Blueprint => "Blueprint",
            Skin::Discord => "Discord",
            Skin::Midnight => "Midnight",
            Skin::Graphite => "Graphite",
        }
    }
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
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub enum Status {
    #[default]
    Quiet,
    Updating,
    Note(String),
    Problem(String),
}

/// A newer DiscVault, for an app installed with Setup (plan R3).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_from_older_versions_keep_their_look() {
        for (saved, skin) in [("\"Blueprint\"", Skin::Blueprint), ("\"Discord\"", Skin::Discord)] {
            assert_eq!(serde_json::from_str::<Skin>(saved).unwrap(), skin);
        }
    }
}
