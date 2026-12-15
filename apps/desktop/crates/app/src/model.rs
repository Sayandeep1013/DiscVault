//! What the screens show, as plain data. Screens read the model, change only
//! view state (page, search, selection) and return [`Action`]s for the rest, so
//! every state can be drawn in a test without a network.

use serde::{Deserialize, Serialize};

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
    /// Only the person who uploaded a file may delete it.
    pub can_delete: bool,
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
        }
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
            skin: Skin::Blueprint,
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

    /// Files matching the search box and the kind filter, in library order.
    pub fn visible_files(&self) -> Vec<&FileRow> {
        let needle = self.search.trim().to_lowercase();
        self.files
            .iter()
            .filter(|f| self.kind.is_none_or(|k| f.kind == k))
            .filter(|f| needle.is_empty() || f.name.to_lowercase().contains(&needle))
            .collect()
    }

    pub fn count_of(&self, kind: Kind) -> usize {
        self.files.iter().filter(|f| f.kind == kind).count()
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

    #[test]
    fn time_left_reads_well() {
        assert_eq!(time_left(40), "40 s left");
        assert_eq!(time_left(170), "3 min left");
        assert_eq!(time_left(7500), "2 h 5 min left");
    }
}
