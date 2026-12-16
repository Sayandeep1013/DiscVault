//! Updates, as 0.1.x did them: Velopack, the GitHub Releases feed, a check at
//! most once a day at start, and Restart to update from the page. The engine
//! does the work (`Cmd::CheckForUpdates`, `Cmd::RestartToUpdate`); the shell
//! only decides when, and quits when the restart starts (`lib.rs`).

use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use discvault_engine::{
    platform,
    store::{self, Settings},
    worker::{Cmd, Commands},
};
use serde::Serialize;

/// At most one automatic check a day.
const UPDATE_EVERY_SECS: u64 = 24 * 60 * 60;

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Checks for a newer DiscVault if the last check was a day ago or more, and
/// notes the time in `settings.json` (the same field 0.1.x used).
pub fn check_if_due(dir: &Path, settings: Option<Settings>, commands: &Commands) {
    let mut settings = settings.unwrap_or_default();
    let now = now_secs();
    if now.saturating_sub(settings.last_update_check) < UPDATE_EVERY_SECS {
        return;
    }
    settings.last_update_check = now;
    if let Err(e) = store::save_settings(dir, &settings) {
        tracing::warn!("couldn't note the update check: {e}");
    }
    commands.send(Cmd::CheckForUpdates { asked: false });
}

/// What an installed copy would load, for CI's `migration` job: after 0.1.4
/// updates into this build, the same data folder, settings and sign-in.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SelfCheck {
    version: &'static str,
    edition: &'static str,
    exe: String,
    data_dir: String,
    settings_found: bool,
    signed_in: bool,
}

pub fn self_check(dir: &Path, out: &Path) -> Result<(), String> {
    let report = SelfCheck {
        version: env!("CARGO_PKG_VERSION"),
        edition: match crate::edition() {
            crate::Edition::Release => "release",
            crate::Edition::Preview => "preview",
        },
        exe: std::env::current_exe()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        data_dir: dir.display().to_string(),
        settings_found: store::load_settings(dir).is_some(),
        // only whether there is one: the token itself stays in Credential Manager
        signed_in: platform::read_session().is_some_and(|t| !t.is_empty()),
    };
    let text = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
    std::fs::write(out, text).map_err(|e| e.to_string())
}
