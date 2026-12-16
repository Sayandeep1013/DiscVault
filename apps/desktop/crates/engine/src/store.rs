//! What the app keeps on this PC, in `%APPDATA%\DiscVault`: settings, the
//! library as last seen, unfinished uploads and the delete list. The sign-in
//! itself lives in Credential Manager (`platform`), never in these files.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use vault_core::api::{LibraryFile, Server};

use crate::model::Prefs;

/// `%APPDATA%\DiscVault`, or a `DiscVault` folder here when Windows doesn't say.
/// `DISCVAULT_DATA_DIR` puts it elsewhere (a second profile, the live test).
pub fn data_dir() -> PathBuf {
    if let Some(dir) = own_data_dir() {
        return dir;
    }
    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join("DiscVault")
}

/// `DISCVAULT_DATA_DIR` when it names a folder. Unset, empty or blank
/// (`DISCVAULT_DATA_DIR=`) all count as not given.
pub fn own_data_dir() -> Option<PathBuf> {
    data_dir_from(std::env::var_os("DISCVAULT_DATA_DIR"))
}

fn data_dir_from(value: Option<std::ffi::OsString>) -> Option<PathBuf> {
    value
        .filter(|d| !d.to_string_lossy().trim().is_empty())
        .map(PathBuf::from)
}

/// Unfinished uploads, one `<fileId>.json` each.
pub fn transfers_dir(dir: &Path) -> PathBuf {
    dir.join("transfers")
}

pub fn deletes_file(dir: &Path) -> PathBuf {
    dir.join("deletes.json")
}

fn settings_file(dir: &Path) -> PathBuf {
    dir.join("settings.json")
}

fn cache_file(dir: &Path) -> PathBuf {
    dir.join("library-cache.json")
}

/// The user's Downloads folder, where downloads go unless Settings says otherwise.
pub fn downloads_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .map(|home| PathBuf::from(home).join("Downloads"))
        .unwrap_or_else(|| PathBuf::from("."))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(flatten)]
    pub prefs: Prefs,
    /// Seconds since 1970 of the last update check.
    #[serde(default)]
    pub last_update_check: u64,
}

/// `None` on the first run (no file yet) or when the file can't be read.
pub fn load_settings(dir: &Path) -> Option<Settings> {
    let text = std::fs::read_to_string(settings_file(dir)).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn save_settings(dir: &Path, s: &Settings) -> Result<(), String> {
    let text = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    write_whole(&settings_file(dir), &text)
}

/// The library as last seen, so the window opens on it at once (plan 4.2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Cache {
    pub username: String,
    pub vault: Option<String>,
    pub files: Vec<LibraryFile>,
    /// `None`: the DiscVault server had no shared servers (or an older cache).
    #[serde(default)]
    pub servers: Option<Vec<Server>>,
}

pub fn load_cache(dir: &Path) -> Option<Cache> {
    let text = std::fs::read_to_string(cache_file(dir)).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn save_cache(dir: &Path, c: &Cache) -> Result<(), String> {
    let text = serde_json::to_string(c).map_err(|e| e.to_string())?;
    write_whole(&cache_file(dir), &text)
}

pub fn forget_cache(dir: &Path) {
    let _ = std::fs::remove_file(cache_file(dir));
}

/// A download that hasn't finished. Its pieces so far are in `<dest>.part`;
/// kept here so it comes back in Transfers, ready to resume, after DiscVault
/// was closed or the PC restarted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedDownload {
    pub file_id: String,
    pub dest: PathBuf,
    /// The DiscVault account that started it, so it never comes back for another.
    pub owner: Option<String>,
}

fn downloads_file(dir: &Path) -> PathBuf {
    dir.join("downloads.json")
}

/// Empty when there is no file or it can't be read.
pub fn load_downloads(dir: &Path) -> Vec<SavedDownload> {
    std::fs::read_to_string(downloads_file(dir))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save_downloads(dir: &Path, list: &[SavedDownload]) -> Result<(), String> {
    if list.is_empty() {
        return match std::fs::remove_file(downloads_file(dir)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        };
    }
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    write_whole(&downloads_file(dir), &text)
}

/// Tries before a file another program holds can't be replaced.
const RENAME_TRIES: u32 = 5;

/// Writes a temporary file, flushes it to disk, and renames it over the old
/// one, so a crash or power cut never leaves half a file. A backup, sync or
/// indexing tool that has the old one open for a moment is waited for.
pub(crate) fn write_whole(path: &Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    {
        let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
    }
    let mut tries = 0;
    loop {
        match std::fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                tries += 1;
                if tries >= RENAME_TRIES {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(e.to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Skin;

    /// Another program has the old file open without delete sharing (a
    /// backup or indexing tool): the replace waits for it.
    #[cfg(windows)]
    #[test]
    fn a_file_held_for_a_moment_is_still_replaced() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "old").unwrap();
        const FILE_SHARE_READ: u32 = 1;
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&path)
            .unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(250));
            drop(held);
        });
        write_whole(&path, "new").unwrap();
        release.join().unwrap();
        assert_eq!(std::fs::read_to_string(path).unwrap(), "new");
    }

    #[test]
    fn a_blank_data_dir_counts_as_unset() {
        assert_eq!(data_dir_from(None), None);
        assert_eq!(data_dir_from(Some("".into())), None);
        assert_eq!(data_dir_from(Some("  ".into())), None);
        assert_eq!(data_dir_from(Some(" \t\r\n".into())), None);
        assert_eq!(
            data_dir_from(Some("D:\\x\\DiscVault".into())),
            Some(PathBuf::from("D:\\x\\DiscVault"))
        );
    }

    #[test]
    fn settings_survive_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load_settings(dir.path()), None, "first run");
        let mut s = Settings::default();
        s.prefs.skin = Skin::Discord;
        s.prefs.pieces_at_once = 3;
        s.prefs.reduce_motion = true;
        s.last_update_check = 1_800_000_000;
        save_settings(dir.path(), &s).unwrap();
        assert_eq!(load_settings(dir.path()), Some(s));
    }

    #[test]
    fn older_settings_files_fill_in_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("settings.json"), r#"{"skin":"Discord"}"#).unwrap();
        let s = load_settings(dir.path()).unwrap();
        assert_eq!(s.prefs.skin, Skin::Discord);
        assert_eq!(s.prefs.pieces_at_once, 2);
        assert!(s.prefs.keep_awake);
    }

    #[test]
    fn cache_round_trip_and_forget() {
        let dir = tempfile::tempdir().unwrap();
        let c = Cache {
            username: "riverstone".into(),
            vault: Some("Connected 14 Dec 2026".into()),
            files: vec![],
            servers: None,
        };
        save_cache(dir.path(), &c).unwrap();
        assert_eq!(load_cache(dir.path()), Some(c));
        // a cache from 0.1.2 has no servers, and still loads
        std::fs::write(
            cache_file(dir.path()),
            r#"{"username":"riverstone","vault":null,"files":[]}"#,
        )
        .unwrap();
        assert_eq!(load_cache(dir.path()).unwrap().servers, None);
        forget_cache(dir.path());
        assert_eq!(load_cache(dir.path()), None);
    }

    #[test]
    fn unfinished_downloads_survive_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load_downloads(dir.path()).is_empty(), "nothing saved yet");
        let list = vec![SavedDownload {
            file_id: "vv_movie".into(),
            dest: PathBuf::from("G:/Watchmen.mp4"),
            owner: Some("u1".into()),
        }];
        save_downloads(dir.path(), &list).unwrap();
        assert_eq!(load_downloads(dir.path()), list);
        // an empty list removes the file, and removing it twice is fine
        save_downloads(dir.path(), &[]).unwrap();
        save_downloads(dir.path(), &[]).unwrap();
        assert!(!dir.path().join("downloads.json").exists());
    }
}
