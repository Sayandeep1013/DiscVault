//! The commands the webview may call. Each is a one-liner over the engine:
//! queries answer from what the bridge has seen, changes are sent to the
//! accounts engine, and what follows arrives as events on the `subscribe`
//! channel. They are plain (not async) and quick, so running on the main
//! thread is fine; the pickers and walking a drop run off it.
//!
//! A transfer's buttons name the account whose events it came with
//! (`account`): two accounts can both have `down:<fileId>`, and the engine
//! refuses a row it can't tell apart. The work itself is in plain functions
//! over [`Shell`], so the tests reach it without a window.

use std::{
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
};

use discvault_engine::{
    accounts::{self, UNCONFIRMED},
    model::{AccountAsk, AccountRow, FolderDownload, FolderUpload},
    tree::safe_name,
    wire::{CmdError, DriveEvent, Listing},
    worker::Cmd,
};
use serde::Serialize;
use tauri::{ipc::Channel, State, Webview};

use crate::{bridge::Catalogue, settings, Shell};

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
        // every signed-in account
        shell.engine.send(Cmd::Start);
        #[cfg(feature = "test-hooks")]
        test_upload(shell.engine.clone());
    }
}

/// CI only (the measure job, which has no debugging port): uploads
/// `DISCVAULT_TEST_UPLOAD` `DISCVAULT_TEST_UPLOAD_AFTER_SECS` after start, as
/// a drop would, to measure the app idle after an upload.
#[cfg(feature = "test-hooks")]
fn test_upload(engine: Arc<crate::EngineCell>) {
    let Some(path) = std::env::var_os("DISCVAULT_TEST_UPLOAD").map(PathBuf::from) else {
        return;
    };
    let after = std::env::var("DISCVAULT_TEST_UPLOAD_AFTER_SECS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let _ = std::thread::Builder::new().name("test-upload".into()).spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(after));
        engine.send(Cmd::Upload(vec![path]));
    });
}

/// Opens the browser for Discord sign-in (loopback + PKCE, as 0.1.x): the
/// first account, or one more (Add account).
#[tauri::command]
pub fn sign_in(shell: State<'_, Arc<Shell>>) {
    shell.engine.ask(AccountAsk::AddAccount);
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
/// the newest vault at the top level. As `account` (id or name), else the
/// active one. Progress arrives as `transfer` events.
#[tauri::command]
pub fn upload(
    shell: State<'_, Arc<Shell>>,
    paths: Vec<PathBuf>,
    server: Option<String>,
    folder: Option<String>,
    account: Option<String>,
) -> Result<(), CmdError> {
    upload_as(&shell, paths, server, folder, account)
}

pub fn upload_as(
    shell: &Shell,
    paths: Vec<PathBuf>,
    server: Option<String>,
    folder: Option<String>,
    account: Option<String>,
) -> Result<(), CmdError> {
    check_paths(&paths)?;
    let cmd = match server {
        Some(server) => Cmd::UploadTo {
            paths,
            server,
            folder: folder.unwrap_or_default(),
        },
        None => Cmd::Upload(paths),
    };
    to_account(shell, account.as_deref(), cmd)
}

/// Cancels a transfer by its row id (`up:<fileId>` or `down:<fileId>`) of
/// `account` (the one its events came tagged with); what reached Discord is
/// removed, then `transferGone` arrives.
#[tauri::command]
pub fn cancel(shell: State<'_, Arc<Shell>>, id: String, account: Option<String>) -> Result<(), CmdError> {
    row_command(&shell, account.as_deref(), &id, Cmd::Cancel(id.clone()))
}

/// A transfer's button, to the account that has the row.
pub fn row_command(shell: &Shell, account: Option<&str>, id: &str, cmd: Cmd) -> Result<(), CmdError> {
    if !(id.starts_with("up:") || id.starts_with("down:")) {
        return Err(CmdError::new("bad-id", format!("Not a transfer: {id}")));
    }
    to_account(shell, account, cmd)
}

/// To that account (checked), or with none named to the active one.
pub(crate) fn to_account(shell: &Shell, account: Option<&str>, cmd: Cmd) -> Result<(), CmdError> {
    match account {
        Some(a) => {
            check_account(a)?;
            shell.engine.send_to(a, cmd);
        }
        None => shell.engine.send(cmd),
    }
    Ok(())
}

/// An account id as the engine has them (a Discord id, or `0.1.x` until the
/// server confirms the 0.1.x sign-in).
pub(crate) fn check_account(id: &str) -> Result<(), CmdError> {
    if accounts::valid_id(id) || id == UNCONFIRMED {
        Ok(())
    } else {
        Err(CmdError::new("bad-account", format!("Not an account: {id}")))
    }
}

/* -------------------------------------------------------------- accounts */

/// The accounts signed in on this PC, the active one marked.
#[tauri::command]
pub fn accounts(shell: State<'_, Arc<Shell>>) -> Vec<AccountRow> {
    shell.engine.accounts()
}

/// Signs in one more account in the browser; `adding` events follow, then
/// `accountAdded` (and `accounts`, with it active).
#[tauri::command]
pub fn add_account(shell: State<'_, Arc<Shell>>) {
    shell.engine.ask(AccountAsk::AddAccount);
}

/// Stops waiting for the browser (`adding` goes back to idle).
#[tauri::command]
pub fn cancel_add_account(shell: State<'_, Arc<Shell>>) {
    shell.engine.ask(AccountAsk::CancelAddAccount);
}

/// Shows another signed-in account; its transfers and the others' carry on.
#[tauri::command]
pub fn switch_account(shell: State<'_, Arc<Shell>>, account: String) -> Result<(), CmdError> {
    account_ask(&shell, &account, |account| AccountAsk::SwitchAccount { account })
}

/// Signs one account out of this PC; the others stay signed in.
#[tauri::command]
pub fn sign_out_account(shell: State<'_, Arc<Shell>>, account: String) -> Result<(), CmdError> {
    account_ask(&shell, &account, |account| AccountAsk::SignOutAccount { account })
}

/// Asks about an account on this PC (by id or name); one that isn't is
/// refused here, so the page hears it at once (the same problem twice in a
/// row would change nothing on the status line, and not be sent again).
pub fn account_ask(shell: &Shell, account: &str, ask: impl FnOnce(String) -> AccountAsk) -> Result<(), CmdError> {
    check_account(account)?;
    let here = shell
        .engine
        .accounts()
        .iter()
        .any(|r| r.tag.id == account || r.tag.name == account);
    if !here {
        return Err(CmdError::new(
            "not-here",
            format!("{account} isn't signed in on this PC. Add that account first."),
        ));
    }
    shell.engine.ask(ask(account.to_owned()));
    Ok(())
}

/// Every account's drives and files as each last read them (All accounts).
#[tauri::command]
pub fn account_catalogues(shell: State<'_, Arc<Shell>>) -> Vec<Catalogue> {
    shell.bridge.catalogues()
}

/* -------------------------------------------------------------- settings */

#[tauri::command]
pub fn settings(shell: State<'_, Arc<Shell>>) -> settings::AppSettings {
    settings::load(&shell.dir)
}

/// Changes the keys given; the settings as saved come back.
#[tauri::command]
pub fn set_settings(
    shell: State<'_, Arc<Shell>>,
    patch: settings::SettingsPatch,
) -> Result<settings::AppSettings, CmdError> {
    settings::apply(&shell.dir, patch)
}

/// Windows' folder picker, opened at the download folder. `None`: cancelled.
/// The page saves the choice with `set_settings`.
#[tauri::command]
pub async fn pick_download_folder(shell: State<'_, Arc<Shell>>) -> Result<Option<String>, CmdError> {
    let start = settings::download_folder(&shell.dir);
    tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("Download folder")
            .set_directory(start)
            .pick_folder()
            .map(|p| p.display().to_string())
    })
    .await
    .map_err(|e| CmdError::new("picker", e.to_string()))
}

/// Windows' file picker for Upload files: the files' full paths, or `None`
/// when cancelled. The page walks them (`walk_paths`) for their sizes.
#[tauri::command]
pub async fn pick_files() -> Result<Option<Vec<String>>, CmdError> {
    tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Upload files")
            .pick_files()
            .map(|paths| paths.iter().map(|p| p.display().to_string()).collect())
    })
    .await
    .map_err(|e| CmdError::new("picker", e.to_string()))
}

/// Windows' folder picker for Upload a folder: its full path, or `None` when
/// cancelled. The page walks it (`walk_paths`) into the tree it confirms.
#[tauri::command]
pub async fn pick_folder() -> Result<Option<String>, CmdError> {
    tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Upload a folder")
            .pick_folder()
            .map(|p| p.display().to_string())
    })
    .await
    .map_err(|e| CmdError::new("picker", e.to_string()))
}

/* ------------------------------------------------------------- downloads */

/// Downloads one file of `account`'s library (else the active account's)
/// into the download folder (Settings), under its own name, or
/// `name (2).ext` when that is taken. Returns the full path it gets;
/// progress arrives as `transfer` events (`down:<id>`).
#[tauri::command]
pub fn download_file(shell: State<'_, Arc<Shell>>, id: String, account: Option<String>) -> Result<String, CmdError> {
    download_file_as(&shell, &id, account.as_deref())
}

pub fn download_file_as(shell: &Shell, id: &str, account: Option<&str>) -> Result<String, CmdError> {
    if let Some(a) = account {
        check_account(a)?;
    }
    let name = shell
        .bridge
        .catalogues()
        .into_iter()
        .find(|c| match account {
            Some(a) => c.account.tag.id == a || c.account.tag.name == a,
            None => c.account.active,
        })
        .and_then(|c| c.files.into_iter().find(|f| f.id == id))
        .map(|f| f.name)
        .ok_or_else(|| CmdError::new("not-found", "That file isn't in the library any more."))?;
    let dir = settings::download_folder(&shell.dir);
    std::fs::create_dir_all(&dir)
        .map_err(|e| CmdError::new("download-folder", format!("Couldn't open {}: {e}", dir.display())))?;
    let dest = free_path(&dir, &name);
    let shown = dest.display().to_string();
    to_account(
        shell,
        account,
        Cmd::Download {
            id: id.to_owned(),
            dest,
        },
    )?;
    Ok(shown)
}

/// `dir/name` with a name Windows takes, or `name (2).ext`, `(3)` and on when
/// a file (or a download's `.part`) of that name is there already.
pub fn free_path(dir: &Path, name: &str) -> PathBuf {
    let safe = safe_name(name);
    let (stem, ext) = match safe.rfind('.') {
        Some(0) | None => (safe.as_str(), ""),
        Some(i) => (&safe[..i], &safe[i..]),
    };
    let taken = |p: &Path| {
        let mut part = p.as_os_str().to_owned();
        part.push(".part");
        p.exists() || Path::new(&part).exists()
    };
    let first = dir.join(&safe);
    if !taken(&first) {
        return first;
    }
    for n in 2..=999u32 {
        let next = dir.join(format!("{stem} ({n}){ext}"));
        if !taken(&next) {
            return next;
        }
    }
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    dir.join(format!("{stem} ({secs}){ext}"))
}

/* --------------------------------------------------------------- folders */

/// Uploads local folders (and loose files) into a drive's folder (by path,
/// `""`: the top), keeping every folder. Returns the batch id; `batch`
/// events follow.
#[tauri::command]
pub fn folder_upload(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
    folder: String,
    paths: Vec<PathBuf>,
) -> Result<String, CmdError> {
    folder_upload_as(&shell, account, drive, folder, paths)
}

pub fn folder_upload_as(
    shell: &Shell,
    account: Option<String>,
    drive: String,
    folder: String,
    paths: Vec<PathBuf>,
) -> Result<String, CmdError> {
    check_paths(&paths)?;
    let folders = folders_of(shell, account.as_deref())?;
    Ok(folders.upload(FolderUpload {
        paths,
        drive,
        parent_id: None,
        folder,
        skip_existing: true,
        files_at_once: None,
    }))
}

/// Downloads a drive's folder (by path, `""`: the whole drive) as the same
/// tree, into `dest` or else the download folder. Returns the batch id.
#[tauri::command]
pub fn folder_download(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
    folder: String,
    dest: Option<PathBuf>,
) -> Result<String, CmdError> {
    folder_download_as(&shell, account, drive, folder, dest)
}

pub fn folder_download_as(
    shell: &Shell,
    account: Option<String>,
    drive: String,
    folder: String,
    dest: Option<PathBuf>,
) -> Result<String, CmdError> {
    let dest = match dest {
        Some(d) => {
            check_paths(std::slice::from_ref(&d))?;
            d
        }
        None => settings::download_folder(&shell.dir),
    };
    let folders = folders_of(shell, account.as_deref())?;
    Ok(folders.download(FolderDownload {
        drive,
        folder_id: None,
        folder,
        dest,
        files_at_once: None,
    }))
}

/// Stops a folder batch and removes what its half-sent files left.
#[tauri::command]
pub fn folder_cancel(shell: State<'_, Arc<Shell>>, account: Option<String>, id: String) -> Result<(), CmdError> {
    folder_cancel_as(&shell, account, &id)
}

pub fn folder_cancel_as(shell: &Shell, account: Option<String>, id: &str) -> Result<(), CmdError> {
    if folders_of(shell, account.as_deref())?.cancel(id) {
        Ok(())
    } else {
        Err(CmdError::new("bad-id", format!("Not a folder transfer: {id}")))
    }
}

pub(crate) fn folders_of(shell: &Shell, account: Option<&str>) -> Result<discvault_engine::folders::Folders, CmdError> {
    if let Some(a) = account {
        check_account(a)?;
    }
    shell.engine.folders(account).ok_or_else(|| {
        CmdError::new(
            "no-account",
            match account {
                Some(a) => format!("{a} isn't signed in on this PC."),
                None => "Sign in first.".to_owned(),
            },
        )
    })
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
    /// The website (the DiscVault server), for Copy link.
    site: String,
}

#[tauri::command]
pub fn about(shell: State<'_, Arc<Shell>>) -> About {
    About {
        version: env!("CARGO_PKG_VERSION"),
        edition: match crate::edition() {
            crate::Edition::Release => "release",
            crate::Edition::Preview => "preview",
        },
        site: shell.engine.site(),
    }
}

/// Opens the browser to choose the vault channel (the `chooseChannel` gate).
#[tauri::command]
pub fn pick_channel(shell: State<'_, Arc<Shell>>) {
    shell.engine.send(Cmd::PickChannel { from_settings: false });
}

/// Looks for a newer DiscVault now (Settings, Check for updates). Progress
/// comes as `update` events; an installed copy downloads it in the background.
#[tauri::command]
pub fn check_for_updates(shell: State<'_, Arc<Shell>>) {
    shell.engine.send(Cmd::CheckForUpdates { asked: true });
}

/// Installs the downloaded update: the app quits and starts again
/// (`update` `restarting`, then `lib.rs` exits).
#[tauri::command]
pub fn restart_to_update(shell: State<'_, Arc<Shell>>) {
    shell.engine.send(Cmd::RestartToUpdate);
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

/// Tries a failed transfer again (`up:<fileId>` or `down:<fileId>`) of
/// `account`, the one its events came tagged with.
#[tauri::command]
pub fn retry(shell: State<'_, Arc<Shell>>, id: String, account: Option<String>) -> Result<(), CmdError> {
    row_command(&shell, account.as_deref(), &id, Cmd::Retry(id.clone()))
}

/// Carries on an interrupted upload or download (`paused`): what it sent, or
/// the checked pieces it saved, is kept.
#[tauri::command]
pub fn resume(shell: State<'_, Arc<Shell>>, id: String, account: Option<String>) -> Result<(), CmdError> {
    row_command(&shell, account.as_deref(), &id, Cmd::Resume(id.clone()))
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
    use std::{
        sync::{atomic::AtomicBool, mpsc},
        time::Duration,
    };

    use discvault_engine::{
        accounts::{AccountStore, Engine, Out},
        model::AccountsEvent,
        platform::MemoryCredentials,
    };
    use vault_core::api::ApiClient;

    use super::*;

    /// A shell on a PC with no account, against a server that isn't there.
    struct Test {
        shell: Shell,
        events: mpsc::Receiver<Out>,
        _dir: tempfile::TempDir,
    }

    fn shell() -> Test {
        let dir = tempfile::tempdir().unwrap();
        let store = AccountStore::new(dir.path().to_owned(), None, Arc::new(MemoryCredentials::default()));
        let api = ApiClient::with_base("http://127.0.0.1:9", Duration::from_secs(1));
        let engine = Engine::with(Arc::new(|| {}), store, api, None, 2).unwrap();
        let (engine, events) = crate::EngineCell::split(engine);
        Test {
            shell: Shell {
                engine: Arc::new(engine),
                bridge: Arc::default(),
                started: AtomicBool::new(false),
                log: dir.path().join("events.log"),
                dir: dir.path().to_owned(),
            },
            events,
            _dir: dir,
        }
    }

    impl Test {
        /// The next problem the engine reports.
        fn problem(&self) -> String {
            loop {
                match self.events.recv_timeout(Duration::from_secs(5)) {
                    Ok(Out::Accounts(AccountsEvent::Problem(p))) => return p,
                    Ok(_) => {}
                    Err(e) => panic!("no problem reported: {e}"),
                }
            }
        }
    }

    fn full(name: &str) -> PathBuf {
        if cfg!(windows) {
            PathBuf::from(format!(r"C:\Users\me\{name}"))
        } else {
            PathBuf::from(format!("/home/me/{name}"))
        }
    }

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

    #[test]
    fn an_upload_goes_to_the_account_named() {
        let t = shell();
        let err = upload_as(&t.shell, vec![full("a.bin")], None, None, Some("../x".into())).unwrap_err();
        assert_eq!(err.code, "bad-account");
        upload_as(
            &t.shell,
            vec![full("a.bin")],
            Some("s1".into()),
            None,
            Some("222".into()),
        )
        .unwrap();
        assert!(t.problem().starts_with("222 isn't signed in"));
        // none named: the active one, and there is none yet
        upload_as(&t.shell, vec![full("a.bin")], None, None, None).unwrap();
        assert_eq!(t.problem(), "Add an account first.");
    }

    /// Cancel (and #68's Retry) name the account the row came tagged with.
    #[test]
    fn a_transfers_button_reaches_its_account() {
        let t = shell();
        let err = row_command(&t.shell, None, "del:1", Cmd::Cancel("del:1".into())).unwrap_err();
        assert_eq!(err.code, "bad-id");
        row_command(&t.shell, Some("222"), "down:f", Cmd::Cancel("down:f".into())).unwrap();
        assert!(t.problem().starts_with("222 isn't signed in"));
        // Retry (#68) the same way
        let err = row_command(&t.shell, Some("222"), "batch:1", Cmd::Retry("batch:1".into())).unwrap_err();
        assert_eq!(err.code, "bad-id");
        row_command(&t.shell, Some("222"), "up:f", Cmd::Retry("up:f".into())).unwrap();
        assert!(t.problem().starts_with("222 isn't signed in"));
        // the 0.1.x account's stand-in id is an account too
        assert!(row_command(&t.shell, Some(UNCONFIRMED), "up:f", Cmd::Cancel("up:f".into())).is_ok());
    }

    #[test]
    fn switch_and_sign_out_name_an_account() {
        let t = shell();
        let bad = account_ask(&t.shell, "a b", |account| AccountAsk::SwitchAccount { account });
        assert_eq!(bad.unwrap_err().code, "bad-account");
        // refused at once, every time
        for _ in 0..2 {
            let err = account_ask(&t.shell, "333", |account| AccountAsk::SwitchAccount { account }).unwrap_err();
            assert_eq!(err.code, "not-here");
            assert!(err.message.starts_with("333 isn't signed in"));
            let err = account_ask(&t.shell, "333", |account| AccountAsk::SignOutAccount { account }).unwrap_err();
            assert_eq!(err.code, "not-here");
        }
    }

    #[test]
    fn accounts_and_catalogues_of_an_empty_pc() {
        let t = shell();
        assert!(t.shell.engine.accounts().is_empty());
        assert!(t.shell.bridge.catalogues().is_empty());
        // Add account's cancel with nothing to cancel is harmless
        t.shell.engine.ask(AccountAsk::CancelAddAccount);
        std::thread::sleep(Duration::from_millis(100));
        assert!(t.shell.engine.accounts().is_empty());
    }

    #[test]
    fn a_download_never_takes_a_name_in_use() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        assert_eq!(free_path(d, "film.mkv"), d.join("film.mkv"));
        std::fs::write(d.join("film.mkv"), b"x").unwrap();
        assert_eq!(free_path(d, "film.mkv"), d.join("film (2).mkv"));
        // a download of that name under way
        std::fs::write(d.join("film (2).mkv.part"), b"x").unwrap();
        assert_eq!(free_path(d, "film.mkv"), d.join("film (3).mkv"));
        // a name from the server never leaves the folder
        assert_eq!(free_path(d, "../a:b?.txt"), d.join(".._a_b_.txt"));
        assert_eq!(free_path(d, ".hidden"), d.join(".hidden"));
    }

    #[test]
    fn a_file_download_needs_the_file_in_the_library() {
        let t = shell();
        let err = download_file_as(&t.shell, "f1", Some("../x")).unwrap_err();
        assert_eq!(err.code, "bad-account");
        let err = download_file_as(&t.shell, "f1", None).unwrap_err();
        assert_eq!(err.code, "not-found");
        let err = download_file_as(&t.shell, "f1", Some("222")).unwrap_err();
        assert_eq!(err.code, "not-found");
    }

    #[test]
    fn folders_need_a_signed_in_account() {
        let t = shell();
        let up = folder_upload_as(&t.shell, None, "s1".into(), "".into(), vec![full("Series")]);
        assert_eq!(up.unwrap_err().code, "no-account");
        let up = folder_upload_as(
            &t.shell,
            Some("222".into()),
            "s1".into(),
            "".into(),
            vec![full("Series")],
        );
        assert_eq!(up.unwrap_err().message, "222 isn't signed in on this PC.");
        let up = folder_upload_as(&t.shell, None, "s1".into(), "".into(), vec![PathBuf::from("Series")]);
        assert_eq!(up.unwrap_err().code, "not-a-full-path");

        let down = folder_download_as(&t.shell, None, "s1".into(), "Book 1".into(), Some(PathBuf::from("rel")));
        assert_eq!(down.unwrap_err().code, "not-a-full-path");
        let down = folder_download_as(&t.shell, Some("222".into()), "s1".into(), "".into(), None);
        assert_eq!(down.unwrap_err().code, "no-account");

        let cancel = folder_cancel_as(&t.shell, Some("x y".into()), "fu-1");
        assert_eq!(cancel.unwrap_err().code, "bad-account");
        let cancel = folder_cancel_as(&t.shell, None, "fu-1");
        assert_eq!(cancel.unwrap_err().code, "no-account");
    }
}
