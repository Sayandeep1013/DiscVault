//! What the app keeps on this PC, in `%APPDATA%\DiscVault`: settings, the
//! library as last seen, unfinished uploads and the delete list. The sign-in
//! itself lives in Credential Manager (`platform`), never in these files.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use vault_core::api::LibraryFile;

use crate::model::Prefs;

/// `%APPDATA%\DiscVault`, or a `DiscVault` folder here when Windows doesn't say.
/// `DISCVAULT_DATA_DIR` puts it elsewhere (a second profile, the live test).
pub fn data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("DISCVAULT_DATA_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join("DiscVault")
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

/// Writes a temporary file and renames it over the old one, so a crash never
/// leaves half a file.
fn write_whole(path: &Path, text: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skin::Skin;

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
        };
        save_cache(dir.path(), &c).unwrap();
        assert_eq!(load_cache(dir.path()), Some(c));
        forget_cache(dir.path());
        assert_eq!(load_cache(dir.path()), None);
    }
}
