//! The window's drive actions (desktop 0.2): new folders, renames, moves,
//! stars, Trash, the Starred, Recent and Trash lists, a folder upload's plan,
//! members and invites. Each runs on the engine (`discvault_engine::actions`)
//! as `account` (the one whose row it is), else the active account; the page
//! never holds a session. They answer when the server has: the library is
//! read again after a change, and its rows come as `files` events.

use std::sync::Arc;

use discvault_engine::{
    actions::{
        Actions, BatchFile, BatchPlan, Emptied, Invite, InvitePreview, Item, Listed, ListedFile, ListedFolder, Member,
        NewInvite, Outcome, Server,
    },
    wire::CmdError,
    worker::Cmd,
};
use tauri::State;

use crate::{
    commands::{folders_of, to_account},
    Shell,
};

/// The actions of that account (checked), or the active one's.
pub fn actions_of(shell: &Shell, account: Option<&str>) -> Result<Actions, CmdError> {
    Ok(folders_of(shell, account)?.actions())
}

fn failed(message: String) -> CmdError {
    CmdError::new("drive", message)
}

/// A drive's live folders, empty ones too.
#[tauri::command]
pub async fn drive_folders(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
) -> Result<Vec<ListedFolder>, CmdError> {
    drive_folders_as(&shell, account, drive).await
}

pub async fn drive_folders_as(
    shell: &Shell,
    account: Option<String>,
    drive: String,
) -> Result<Vec<ListedFolder>, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.folders(&drive).await.map_err(failed)
}

/// A new empty folder in `parent` (a path, `""`: the top).
#[tauri::command]
pub async fn create_folder(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
    parent: String,
    name: String,
) -> Result<ListedFolder, CmdError> {
    create_folder_as(&shell, account, drive, parent, name).await
}

pub async fn create_folder_as(
    shell: &Shell,
    account: Option<String>,
    drive: String,
    parent: String,
    name: String,
) -> Result<ListedFolder, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.create_folder(&drive, &parent, &name).await.map_err(failed)
}

#[tauri::command]
pub async fn rename_item(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    item: Item,
    name: String,
) -> Result<(), CmdError> {
    rename_item_as(&shell, account, item, name).await
}

pub async fn rename_item_as(shell: &Shell, account: Option<String>, item: Item, name: String) -> Result<(), CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.rename(&item, &name).await.map_err(failed)
}

/// Into a folder of `drive` (a path, `""`: the top).
#[tauri::command]
pub async fn move_items(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    items: Vec<Item>,
    drive: String,
    to: String,
) -> Result<Outcome, CmdError> {
    move_items_as(&shell, account, items, drive, to).await
}

pub async fn move_items_as(
    shell: &Shell,
    account: Option<String>,
    items: Vec<Item>,
    drive: String,
    to: String,
) -> Result<Outcome, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.move_to(&items, &drive, &to).await.map_err(failed)
}

#[tauri::command]
pub async fn star_items(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    items: Vec<Item>,
    on: bool,
) -> Result<Outcome, CmdError> {
    star_items_as(&shell, account, items, on).await
}

pub async fn star_items_as(
    shell: &Shell,
    account: Option<String>,
    items: Vec<Item>,
    on: bool,
) -> Result<Outcome, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.star(&items, on).await.map_err(failed)
}

#[tauri::command]
pub async fn trash_items(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    items: Vec<Item>,
) -> Result<Outcome, CmdError> {
    trash_items_as(&shell, account, items).await
}

pub async fn trash_items_as(shell: &Shell, account: Option<String>, items: Vec<Item>) -> Result<Outcome, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.trash(&items).await.map_err(failed)
}

#[tauri::command]
pub async fn restore_items(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    items: Vec<Item>,
) -> Result<Outcome, CmdError> {
    restore_items_as(&shell, account, items).await
}

pub async fn restore_items_as(shell: &Shell, account: Option<String>, items: Vec<Item>) -> Result<Outcome, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.restore(&items).await.map_err(failed)
}

/// For good, from Trash: the pieces leave Discord.
#[tauri::command]
pub async fn delete_forever(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    items: Vec<Item>,
) -> Result<Outcome, CmdError> {
    delete_forever_as(&shell, account, items).await
}

pub async fn delete_forever_as(shell: &Shell, account: Option<String>, items: Vec<Item>) -> Result<Outcome, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.delete_forever(&items).await.map_err(failed)
}

/// Everything in the account's Trash, or one drive's.
#[tauri::command]
pub async fn empty_trash(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: Option<String>,
) -> Result<Emptied, CmdError> {
    empty_trash_as(&shell, account, drive).await
}

pub async fn empty_trash_as(
    shell: &Shell,
    account: Option<String>,
    drive: Option<String>,
) -> Result<Emptied, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.empty_trash(drive.as_deref()).await.map_err(failed)
}

#[tauri::command]
pub async fn trash_list(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: Option<String>,
) -> Result<Listed, CmdError> {
    trash_list_as(&shell, account, drive).await
}

pub async fn trash_list_as(shell: &Shell, account: Option<String>, drive: Option<String>) -> Result<Listed, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.trash_list(drive.as_deref()).await.map_err(failed)
}

#[tauri::command]
pub async fn starred(shell: State<'_, Arc<Shell>>, account: Option<String>) -> Result<Listed, CmdError> {
    starred_as(&shell, account).await
}

pub async fn starred_as(shell: &Shell, account: Option<String>) -> Result<Listed, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.starred().await.map_err(failed)
}

#[tauri::command]
pub async fn recent(shell: State<'_, Arc<Shell>>, account: Option<String>) -> Result<Vec<ListedFile>, CmdError> {
    recent_as(&shell, account).await
}

pub async fn recent_as(shell: &Shell, account: Option<String>) -> Result<Vec<ListedFile>, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.recent().await.map_err(failed)
}

/// Announces a folder upload into `folder` (a path, `""`: the top): every
/// folder on the way is made, the empty ones in `folders` too.
#[tauri::command]
pub async fn plan_upload(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
    folder: String,
    files: Vec<BatchFile>,
    folders: Vec<String>,
) -> Result<BatchPlan, CmdError> {
    plan_upload_as(&shell, account, drive, folder, files, folders).await
}

pub async fn plan_upload_as(
    shell: &Shell,
    account: Option<String>,
    drive: String,
    folder: String,
    files: Vec<BatchFile>,
    folders: Vec<String>,
) -> Result<BatchPlan, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.plan_upload(&drive, &folder, &files, &folders).await.map_err(failed)
}

#[tauri::command]
pub async fn members(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
) -> Result<Vec<Member>, CmdError> {
    members_as(&shell, account, drive).await
}

pub async fn members_as(shell: &Shell, account: Option<String>, drive: String) -> Result<Vec<Member>, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.members(&drive).await.map_err(failed)
}

#[tauri::command]
pub async fn invites(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
) -> Result<Vec<Invite>, CmdError> {
    invites_as(&shell, account, drive).await
}

pub async fn invites_as(shell: &Shell, account: Option<String>, drive: String) -> Result<Vec<Invite>, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.invites(&drive).await.map_err(failed)
}

/// `days` 1, 7 or 30 (`None`: never ends); `maxUses` 1-100 (`None`: no limit).
#[tauri::command]
pub async fn make_invite(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
    days: Option<u32>,
    max_uses: Option<u32>,
) -> Result<NewInvite, CmdError> {
    make_invite_as(&shell, account, drive, days, max_uses).await
}

pub async fn make_invite_as(
    shell: &Shell,
    account: Option<String>,
    drive: String,
    days: Option<u32>,
    max_uses: Option<u32>,
) -> Result<NewInvite, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.make_invite(&drive, days, max_uses).await.map_err(failed)
}

#[tauri::command]
pub async fn revoke_invite(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
    hint: String,
) -> Result<(), CmdError> {
    revoke_invite_as(&shell, account, drive, hint).await
}

pub async fn revoke_invite_as(
    shell: &Shell,
    account: Option<String>,
    drive: String,
    hint: String,
) -> Result<(), CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.revoke_invite(&drive, &hint).await.map_err(failed)
}

/// Removes someone (the owner), or leaves (the account's own id). The
/// account's drives are read again.
#[tauri::command]
pub async fn remove_member(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    drive: String,
    user: String,
) -> Result<(), CmdError> {
    remove_member_as(&shell, account, drive, user).await
}

pub async fn remove_member_as(
    shell: &Shell,
    account: Option<String>,
    drive: String,
    user: String,
) -> Result<(), CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.remove_member(&drive, &user).await.map_err(failed)?;
    to_account(shell, account.as_deref(), Cmd::Refresh)
}

/// What an invite (a website link or its code) leads to.
#[tauri::command]
pub async fn preview_invite(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    code: String,
) -> Result<InvitePreview, CmdError> {
    preview_invite_as(&shell, account, code).await
}

pub async fn preview_invite_as(
    shell: &Shell,
    account: Option<String>,
    code: String,
) -> Result<InvitePreview, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    a.preview_invite(&code).await.map_err(failed)
}

/// Joins the drive an invite leads to; the account's drives are read again.
#[tauri::command]
pub async fn accept_invite(
    shell: State<'_, Arc<Shell>>,
    account: Option<String>,
    code: String,
) -> Result<Server, CmdError> {
    accept_invite_as(&shell, account, code).await
}

pub async fn accept_invite_as(shell: &Shell, account: Option<String>, code: String) -> Result<Server, CmdError> {
    let a = actions_of(shell, account.as_deref())?;
    let joined = a.accept_invite(&code).await.map_err(failed)?;
    to_account(shell, account.as_deref(), Cmd::Refresh)?;
    Ok(joined)
}

#[cfg(test)]
mod tests {
    use std::{future::Future, sync::atomic::AtomicBool, time::Duration};

    use discvault_engine::{
        accounts::{AccountStore, Engine},
        platform::MemoryCredentials,
    };
    use vault_core::api::ApiClient;

    use super::*;

    /// A shell on a PC with no account, against a server that isn't there.
    fn shell() -> (Shell, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let store = AccountStore::new(dir.path().to_owned(), None, Arc::new(MemoryCredentials::default()));
        let api = ApiClient::with_base("http://127.0.0.1:9", Duration::from_secs(1));
        let engine = Engine::with(Arc::new(|| {}), store, api, None, 2).unwrap();
        let (engine, _events) = crate::EngineCell::split(engine);
        let shell = Shell {
            engine: Arc::new(engine),
            bridge: Arc::default(),
            started: AtomicBool::new(false),
            log: dir.path().join("events.log"),
            dir: dir.path().to_owned(),
        };
        (shell, dir)
    }

    fn run<T>(shell: &Shell, f: impl Future<Output = Result<T, CmdError>>) -> CmdError {
        match shell.engine.handle().block_on(f) {
            Ok(_) => panic!("it ran without an account"),
            Err(e) => e,
        }
    }

    /// Every action names an account, and goes nowhere without one: not to
    /// another account, never on a made-up id.
    fn refused<T, F: Future<Output = Result<T, CmdError>>>(shell: &Shell, call: impl Fn(Option<String>) -> F) {
        assert_eq!(run(shell, call(Some("../x".into()))).code, "bad-account");
        let other = run(shell, call(Some("222".into())));
        assert_eq!(
            (other.code.as_str(), other.message.as_str()),
            ("no-account", "222 isn't signed in on this PC.")
        );
        assert_eq!(run(shell, call(None)).code, "no-account");
    }

    fn file() -> Vec<Item> {
        vec![Item::File {
            id: "vv_1".into(),
            name: String::new(),
        }]
    }

    #[test]
    fn the_site_is_the_engines_server() {
        let (s, _dir) = shell();
        assert_eq!(s.engine.site(), "http://127.0.0.1:9");
    }

    #[test]
    fn folder_actions_name_an_account() {
        let (s, _dir) = shell();
        refused(&s, |a| drive_folders_as(&s, a, "sp_1".into()));
        refused(&s, |a| {
            create_folder_as(&s, a, "sp_1".into(), "".into(), "Book 1".into())
        });
        refused(&s, |a| {
            let item = Item::Folder {
                id: None,
                drive: "sp_1".into(),
                path: "Book 1".into(),
            };
            rename_item_as(&s, a, item, "Book 2".into())
        });
        refused(&s, |a| move_items_as(&s, a, file(), "sp_1".into(), "Book 1".into()));
        refused(&s, |a| {
            plan_upload_as(&s, a, "sp_1".into(), "".into(), Vec::new(), vec!["Empty".into()])
        });
    }

    #[test]
    fn stars_and_trash_name_an_account() {
        let (s, _dir) = shell();
        refused(&s, |a| star_items_as(&s, a, file(), true));
        refused(&s, |a| trash_items_as(&s, a, file()));
        refused(&s, |a| restore_items_as(&s, a, file()));
        refused(&s, |a| delete_forever_as(&s, a, file()));
        refused(&s, |a| empty_trash_as(&s, a, None));
        refused(&s, |a| trash_list_as(&s, a, Some("sp_1".into())));
        refused(&s, |a| starred_as(&s, a));
        refused(&s, |a| recent_as(&s, a));
    }

    #[test]
    fn sharing_names_an_account() {
        let (s, _dir) = shell();
        refused(&s, |a| members_as(&s, a, "sp_1".into()));
        refused(&s, |a| invites_as(&s, a, "sp_1".into()));
        refused(&s, |a| make_invite_as(&s, a, "sp_1".into(), Some(7), None));
        refused(&s, |a| revoke_invite_as(&s, a, "sp_1".into(), "AbCd".into()));
        refused(&s, |a| remove_member_as(&s, a, "sp_1".into(), "u2".into()));
        refused(&s, |a| preview_invite_as(&s, a, "AbCd12345678".into()));
        refused(&s, |a| accept_invite_as(&s, a, "AbCd12345678".into()));
    }

    #[test]
    fn items_come_from_the_page_as_it_sends_them() {
        let items: Vec<Item> = serde_json::from_str(
            r#"[{"kind":"file","id":"vv_1","name":"a.bin"},{"kind":"folder","drive":"sp_1","path":"A/B"},{"kind":"folder","id":"fo_1"}]"#,
        )
        .unwrap();
        assert_eq!(items.len(), 3);
        assert!(serde_json::from_str::<Vec<Item>>(r#"[{"kind":"drive","id":"x"}]"#).is_err());
    }
}
