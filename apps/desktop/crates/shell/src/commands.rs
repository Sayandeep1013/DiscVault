//! The commands the webview may call. Each is a one-liner over the engine:
//! queries answer from what the bridge has seen, changes are sent to the
//! worker, and what follows arrives as events on the `subscribe` channel.
//! They are plain (not async) and quick, so running on the main thread is fine.

use std::{
    path::PathBuf,
    sync::{atomic::Ordering, Arc},
};

use discvault_engine::{
    wire::{CmdError, DriveEvent, Listing},
    worker::Cmd,
};
use serde::Serialize;
use tauri::{ipc::Channel, State, Webview};

use crate::Shell;

/// The one event channel: a snapshot first, then every event.
#[tauri::command]
pub fn subscribe(
    shell: State<'_, Arc<Shell>>,
    webview: Webview,
    on_event: Channel<DriveEvent>,
) -> Result<(), CmdError> {
    if shell.bridge.subscribe(webview.label(), on_event) {
        Ok(())
    } else {
        Err(CmdError::new("channel", "Couldn't reach the window."))
    }
}

/// Once per run: the saved sign-in, the cached library and unfinished work.
/// A window opened again later calls it too; then it does nothing.
#[tauri::command]
pub fn start(shell: State<'_, Arc<Shell>>) {
    if !shell.started.swap(true, Ordering::SeqCst) {
        shell.commands.send(Cmd::Start);
        #[cfg(feature = "test-hooks")]
        test_upload(&shell.commands);
    }
}

/// CI only (the measure job, which has no debugging port): uploads
/// `DISCVAULT_TEST_UPLOAD` `DISCVAULT_TEST_UPLOAD_AFTER_SECS` after start, as
/// a drop would, to measure the app idle after an upload.
#[cfg(feature = "test-hooks")]
fn test_upload(commands: &discvault_engine::worker::Commands) {
    let Some(path) = std::env::var_os("DISCVAULT_TEST_UPLOAD").map(PathBuf::from) else {
        return;
    };
    let after = std::env::var("DISCVAULT_TEST_UPLOAD_AFTER_SECS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let commands = commands.clone();
    let _ = std::thread::Builder::new().name("test-upload".into()).spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(after));
        commands.send(Cmd::Upload(vec![path]));
    });
}

/// Opens the browser for Discord sign-in (loopback + PKCE, as 0.1.x).
#[tauri::command]
pub fn sign_in(shell: State<'_, Arc<Shell>>) {
    shell.commands.send(Cmd::SignIn);
}

/// The library as last read.
#[tauri::command]
pub fn list(shell: State<'_, Arc<Shell>>) -> Listing {
    Listing {
        files: shell.bridge.files(),
    }
}

/// Uploads files by their full paths (an Explorer drop or a picker): into a
/// drive's folder when `server` is given (`folder` `""`: the top), else into
/// the newest vault at the top level. Progress arrives as `transfer` events.
#[tauri::command]
pub fn upload(
    shell: State<'_, Arc<Shell>>,
    paths: Vec<PathBuf>,
    server: Option<String>,
    folder: Option<String>,
) -> Result<(), CmdError> {
    check_paths(&paths)?;
    shell.commands.send(match server {
        Some(server) => Cmd::UploadTo {
            paths,
            server,
            folder: folder.unwrap_or_default(),
        },
        None => Cmd::Upload(paths),
    });
    Ok(())
}

/// Cancels a transfer by its row id (`up:<fileId>` or `down:<fileId>`);
/// what reached Discord is removed, then `transferGone` arrives.
#[tauri::command]
pub fn cancel(shell: State<'_, Arc<Shell>>, id: String) -> Result<(), CmdError> {
    if !(id.starts_with("up:") || id.starts_with("down:")) {
        return Err(CmdError::new("bad-id", format!("Not a transfer: {id}")));
    }
    shell.commands.send(Cmd::Cancel(id));
    Ok(())
}

/// One line from the page into `events.log` (what still animates when it
/// should be idle). Capped, and only ever written by the page's own check.
#[tauri::command]
pub fn diag(shell: State<'_, Arc<Shell>>, text: String) {
    let text: String = text.chars().take(600).filter(|c| *c != '\n' && *c != '\r').collect();
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    crate::bridge::append_capped(&shell.log, &format!("{secs} page: {text}\n"));
}

/// Which exe this is: the page shows "Preview" and the preview's texts only
/// in `DiscVaultNext.exe`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct About {
    version: &'static str,
    edition: &'static str,
}

#[tauri::command]
pub fn about() -> About {
    About {
        version: env!("CARGO_PKG_VERSION"),
        edition: match crate::edition() {
            crate::Edition::Release => "release",
            crate::Edition::Preview => "preview",
        },
    }
}

/// Opens the browser to choose the vault channel (the `chooseChannel` gate).
#[tauri::command]
pub fn pick_channel(shell: State<'_, Arc<Shell>>) {
    shell.commands.send(Cmd::PickChannel { from_settings: false });
}

/// Looks for a newer DiscVault now (Settings, Check for updates). Progress
/// comes as `update` events; an installed copy downloads it in the background.
#[tauri::command]
pub fn check_for_updates(shell: State<'_, Arc<Shell>>) {
    shell.commands.send(Cmd::CheckForUpdates { asked: true });
}

/// Installs the downloaded update: the app quits and starts again
/// (`update` `restarting`, then `lib.rs` exits).
#[tauri::command]
pub fn restart_to_update(shell: State<'_, Arc<Shell>>) {
    shell.commands.send(Cmd::RestartToUpdate);
}

/// Explorer drops as a tree (`Pickers.fromPaths` in the screens): every
/// file with its size and its path relative to the drop, and every folder,
/// empty ones too. Read off the main thread: a big folder takes a while.
#[tauri::command]
pub async fn walk_paths(paths: Vec<PathBuf>) -> Result<crate::walk::DroppedTree, CmdError> {
    check_paths(&paths)?;
    tauri::async_runtime::spawn_blocking(move || crate::walk::walk(&paths))
        .await
        .map_err(|e| CmdError::new("walk", e.to_string()))?
}

/// Only full paths come from Explorer and the pickers; anything else is a bug
/// in the page, never a file to read.
fn check_paths(paths: &[PathBuf]) -> Result<(), CmdError> {
    if paths.is_empty() {
        return Err(CmdError::new("empty", "Nothing to upload."));
    }
    match paths.iter().find(|p| !p.is_absolute()) {
        Some(p) => Err(CmdError::new(
            "not-a-full-path",
            format!("Not a full path: {}", p.display()),
        )),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_full_paths_are_uploaded() {
        assert_eq!(check_paths(&[]).unwrap_err().code, "empty");
        assert_eq!(
            check_paths(&[PathBuf::from("notes.txt")]).unwrap_err().code,
            "not-a-full-path"
        );
        #[cfg(windows)]
        assert!(check_paths(&[PathBuf::from(r"C:\Users\me\film.mkv")]).is_ok());
    }
}
