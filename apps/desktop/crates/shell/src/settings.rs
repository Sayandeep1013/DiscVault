//! The app's settings as the page's Settings shows them (`AppSettings` in
//! `@discvault/drive`). Only what the engine has goes out, so Settings shows
//! only those rows: the download folder and "Keep running in the tray when
//! closed". They live in `settings.json` (0.1.x's file and names), which the
//! shell reads when it needs them (`window.rs` on close), so a change counts
//! at once.

use std::path::{Path, PathBuf};

use discvault_engine::{
    store::{self, Settings},
    wire::CmdError,
};
use serde::{Deserialize, Deserializer, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    /// Where downloads go; `None`: Windows' Downloads folder.
    pub download_folder: Option<String>,
    /// Closing the window keeps DiscVault running in the tray.
    pub close_to_tray: bool,
}

/// What `set_settings` changes: only the keys present. Others the page
/// might send (settings the desktop app doesn't have) are left alone.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    /// `null`: back to Windows' Downloads folder.
    #[serde(default, deserialize_with = "present")]
    pub download_folder: Option<Option<String>>,
    #[serde(default)]
    pub close_to_tray: Option<bool>,
}

/// A key that is there, even as `null`, is `Some`.
fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

pub fn of(s: &Settings) -> AppSettings {
    AppSettings {
        download_folder: Some(s.prefs.downloads.trim())
            .filter(|d| !d.is_empty())
            .map(str::to_owned),
        close_to_tray: !s.prefs.close_quits,
    }
}

pub fn load(dir: &Path) -> AppSettings {
    of(&store::load_settings(dir).unwrap_or_default())
}

/// Applies the patch to `settings.json` and returns the settings as saved.
pub fn apply(dir: &Path, patch: SettingsPatch) -> Result<AppSettings, CmdError> {
    let mut s = store::load_settings(dir).unwrap_or_default();
    if let Some(folder) = patch.download_folder {
        s.prefs.downloads = match folder.map(|f| f.trim().to_owned()).filter(|f| !f.is_empty()) {
            None => String::new(),
            Some(f) if Path::new(&f).is_absolute() => f,
            Some(f) => return Err(CmdError::new("not-a-full-path", format!("Not a full path: {f}"))),
        };
    }
    if let Some(tray) = patch.close_to_tray {
        s.prefs.close_quits = !tray;
    }
    store::save_settings(dir, &s).map_err(|e| CmdError::new("save", e))?;
    Ok(of(&s))
}

/// Where downloads go now: Settings' folder, else Windows' Downloads.
pub fn download_folder(dir: &Path) -> PathBuf {
    match load(dir).download_folder {
        Some(f) => PathBuf::from(f),
        None => store::downloads_dir(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn only_the_engines_settings_go_out() {
        let dir = temp();
        let json = serde_json::to_value(load(dir.path())).unwrap();
        // a first run: Downloads, and closing keeps it in the tray (0.1.x's default)
        assert_eq!(json, serde_json::json!({ "downloadFolder": null, "closeToTray": true }));
    }

    #[test]
    fn a_patch_changes_only_its_keys_and_is_saved() {
        let dir = temp();
        let full = if cfg!(windows) { r"D:\Videos" } else { "/videos" };
        let patch: SettingsPatch =
            serde_json::from_value(serde_json::json!({ "downloadFolder": full, "parallelTransfers": 4 })).unwrap();
        let saved = apply(dir.path(), patch).unwrap();
        assert_eq!(saved.download_folder.as_deref(), Some(full));
        assert!(saved.close_to_tray, "untouched");
        assert_eq!(load(dir.path()), saved, "read back from settings.json");
        assert_eq!(download_folder(dir.path()), PathBuf::from(full));

        let patch: SettingsPatch = serde_json::from_value(serde_json::json!({ "closeToTray": false })).unwrap();
        let saved = apply(dir.path(), patch).unwrap();
        assert!(!saved.close_to_tray);
        assert!(store::load_settings(dir.path()).unwrap().prefs.close_quits);
        assert_eq!(saved.download_folder.as_deref(), Some(full), "untouched");

        // null: back to Downloads
        let patch: SettingsPatch = serde_json::from_value(serde_json::json!({ "downloadFolder": null })).unwrap();
        assert_eq!(apply(dir.path(), patch).unwrap().download_folder, None);
        assert_eq!(download_folder(dir.path()), store::downloads_dir());
    }

    #[test]
    fn a_download_folder_must_be_a_full_path() {
        let dir = temp();
        let patch: SettingsPatch = serde_json::from_value(serde_json::json!({ "downloadFolder": "Videos" })).unwrap();
        assert_eq!(apply(dir.path(), patch).unwrap_err().code, "not-a-full-path");
        assert!(store::load_settings(dir.path()).is_none(), "nothing saved");
    }

    #[test]
    fn the_rest_of_settings_json_is_kept() {
        let dir = temp();
        let mut s = Settings::default();
        s.prefs.pieces_at_once = 3;
        s.last_update_check = 42;
        store::save_settings(dir.path(), &s).unwrap();
        let patch: SettingsPatch = serde_json::from_value(serde_json::json!({ "closeToTray": false })).unwrap();
        apply(dir.path(), patch).unwrap();
        let after = store::load_settings(dir.path()).unwrap();
        assert_eq!((after.prefs.pieces_at_once, after.last_update_check), (3, 42));
    }
}
