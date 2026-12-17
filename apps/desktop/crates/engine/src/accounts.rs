//! Several Discord accounts on one PC (ARCHITECTURE §3.4 and §7, plan T4).
//!
//! Each account's sign-in is its own credential in Windows Credential
//! Manager; `accounts.json` lists them and holds no secrets. Layout, without a
//! profile (`DISCVAULT_PROFILE`):
//!
//! ```text
//! Credential Manager
//!   DiscVault/session              the 0.1.x account: never renamed or moved
//!   DiscVault/account/<userId>     each account added since 0.2
//! %APPDATA%\DiscVault\
//!   accounts.json                  the list, the active account, no secrets
//!   library-cache.json, transfers\, downloads.json, deletes.json
//!                                  the 0.1.x account's files, where 0.1.x left them
//!   accounts\<userId>\             each added account's own files (same names)
//! ```
//!
//! With a profile `p`, the credentials are `DiscVault/session/p` and
//! `DiscVault/p/account/<userId>`, and the list and added accounts' folders sit
//! in `profiles\p\`, so a test profile never sees the real accounts. A profile
//! with a data folder of its own (`DISCVAULT_DATA_DIR`, as the Tauri preview's
//! `next` has) keeps them straight in it.
//!
//! The 0.1.x sign-in becomes the first account in place: its credential and
//! files stay exactly where they are, so an update never signs anyone out and
//! a 0.1.x copy still works. It goes by [`UNCONFIRMED`] until the server says
//! who it is ([`AccountStore::confirm`]). If that sign-in had ended, the
//! next sign-in takes its place ([`AccountStore::add`]).
//!
//! `accounts.json` is written whole (a temporary file renamed over it), and
//! the list before each save is kept as `accounts.json.bak`. A list that
//! can't be read is never saved over, and no account's folder is swept away
//! on its word ([`AccountStore::open`]).
//!
//! [`Engine`] runs every signed-in account at once: one worker per account,
//! each with its own session, files and transfers. So a request always goes
//! out with its own account's token, a transfer stays with the account that
//! started it whatever the window shows, and one account's file names never
//! show under another. Its events come tagged with their account.

use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        mpsc, Arc, Mutex, MutexGuard, Weak,
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};
use vault_core::{
    api::{ApiClient, Session},
    browser::{self, FlowError, BROWSER_WAIT},
};

use crate::{
    folders::Folders,
    model::{
        AccountAsk, AccountRow, AccountTag, AccountsEvent, AllDrive, AllFile, AllListing, FileRow, Gate, ServerTile,
        Step,
    },
    platform::{self, CredentialStore, SessionSlot},
    store,
    worker::{open_in_browser, Cmd, Event, FolderHost, Hands, Sink, Waker},
};

/// The id the 0.1.x account goes by until the server says who it is. Never a
/// real id: it has a dot, which [`valid_id`] refuses.
pub const UNCONFIRMED: &str = "0.1.x";

/// `accounts.json`'s note that the 0.1.x sign-in was brought in.
pub const MIGRATED_FROM: &str = "0.1.x";

/// A Discord user id as the server sends it, safe in a credential name and as
/// a folder name: letters, digits, `-` and `_`, at most 64.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Who a session belongs to, as the server said.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Who {
    pub id: String,
    pub name: String,
    pub avatar: Option<String>,
}

/// One account in `accounts.json`. No secrets: the sign-in is in the
/// credential named by `target`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRecord {
    /// The Discord user id ([`UNCONFIRMED`] for the 0.1.x account until confirmed).
    pub id: String,
    /// The Discord username, as last seen.
    #[serde(default)]
    pub name: String,
    /// The avatar's address, when the server sent one.
    #[serde(default)]
    pub avatar: Option<String>,
    /// Its credential in Credential Manager.
    pub target: String,
    /// Its files, relative to the data folder with `/`; `""`: the data folder
    /// itself (the 0.1.x account).
    #[serde(default)]
    pub folder: String,
    /// Seconds since 1970.
    #[serde(default)]
    pub added_at: u64,
    /// Seconds since 1970 it was last made the active account (or added).
    #[serde(default)]
    pub last_used: u64,
}

impl AccountRecord {
    /// The account brought in from 0.1.x: its files are the data folder's own.
    pub fn is_legacy(&self) -> bool {
        self.folder.is_empty()
    }

    pub fn confirmed(&self) -> bool {
        self.id != UNCONFIRMED
    }
}

/// `accounts.json`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountIndex {
    /// In the order they were added; the 0.1.x account first.
    pub accounts: Vec<AccountRecord>,
    /// The account the window shows; `None` when there are none.
    pub active: Option<String>,
    /// `"0.1.x"` once the 0.1.x sign-in was brought in.
    pub migrated_from: Option<String>,
}

impl AccountIndex {
    pub fn get(&self, id: &str) -> Option<&AccountRecord> {
        self.accounts.iter().find(|a| a.id == id)
    }

    /// By id, else by name (any case): `saiyaan1013` works as well as its id.
    pub fn find(&self, id_or_name: &str) -> Option<&AccountRecord> {
        let key = id_or_name.trim();
        self.get(key).or_else(|| {
            self.accounts
                .iter()
                .find(|a| !a.name.is_empty() && a.name.eq_ignore_ascii_case(key))
        })
    }

    pub fn active(&self) -> Option<&AccountRecord> {
        self.active.as_deref().and_then(|id| self.get(id))
    }

    /// The active account stays unless it is no longer listed, or it is
    /// known to be signed out while another is known to be signed in: then
    /// the first signed-in account is shown (else the first, or none).
    /// `signed_in`: `None` when its sign-in couldn't be read, which never
    /// counts as signed out.
    fn settle_active(&mut self, signed_in: impl Fn(&AccountRecord) -> Option<bool>) {
        if self.active().is_some_and(|a| signed_in(a) != Some(false)) {
            return;
        }
        let next = self
            .accounts
            .iter()
            .find(|a| signed_in(a) == Some(true))
            .or_else(|| self.active())
            .or_else(|| self.accounts.first())
            .map(|a| a.id.clone());
        self.active = next;
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// How `accounts.json` was read at launch.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ListState {
    /// Not read yet: saved as usual.
    Unread,
    /// Read as saved, or there was none yet: saved as usual, swept at launch.
    Clean,
    /// It was damaged (or gone while its backup wasn't): the damaged file was
    /// set aside and the list started again from the backup, or afresh. Saved
    /// as usual, but nothing is swept this run.
    Recovered(String),
    /// It couldn't be read (another program had it open): nothing is saved
    /// over it and nothing swept until DiscVault starts again.
    Held(String),
}

/// `accounts.json` (or its backup) as read from disk.
enum Read {
    Missing,
    List(AccountIndex),
    Damaged(String),
    Unreadable(String),
}

/// Tries before a list another program holds counts as unreadable.
const READ_TRIES: u32 = 5;

fn read_list(path: &Path) -> Read {
    let mut tries = 0;
    loop {
        match std::fs::read(path) {
            Ok(bytes) => {
                return match serde_json::from_slice::<AccountIndex>(&bytes) {
                    Ok(index) => Read::List(index),
                    Err(e) => Read::Damaged(e.to_string()),
                };
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Read::Missing,
            Err(e) => {
                // an antivirus scan or a backup tool can hold it for a moment
                tries += 1;
                if tries >= READ_TRIES {
                    return Read::Unreadable(e.to_string());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// A profile's name as a folder name.
fn folder_safe(p: &str) -> String {
    p.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// The accounts on this PC: `accounts.json`, their credentials and folders.
/// Every change is written at once.
pub struct AccountStore {
    data: PathBuf,
    profile: Option<String>,
    creds: Arc<dyn CredentialStore>,
    /// The profile's list and folders sit in `profiles\<p>` of the data
    /// folder; false when the data folder is the profile's own already.
    nested: bool,
    state: Mutex<ListState>,
}

impl AccountStore {
    /// `data`: the data folder (`store::data_dir()`); `profile`:
    /// `DISCVAULT_PROFILE`; `creds`: where sign-ins are kept.
    pub fn new(data: PathBuf, profile: Option<String>, creds: Arc<dyn CredentialStore>) -> Self {
        let nested = profile.is_some();
        Self {
            data,
            profile,
            creds,
            nested,
            state: Mutex::new(ListState::Unread),
        }
    }

    /// The data folder is this profile's alone (`DISCVAULT_DATA_DIR` was
    /// given, as the Tauri preview and the drivers do): the list and the
    /// folders go straight in it.
    pub fn in_own_folder(mut self) -> Self {
        self.nested = false;
        self
    }

    /// The app's: `%APPDATA%\DiscVault` (or `DISCVAULT_DATA_DIR`),
    /// `DISCVAULT_PROFILE` and Credential Manager.
    pub fn system() -> Self {
        let own = store::own_data_dir().is_some();
        let s = Self::new(
            store::data_dir(),
            platform::profile(),
            Arc::new(platform::SystemCredentials),
        );
        if own {
            s.in_own_folder()
        } else {
            s
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data
    }

    pub fn profile(&self) -> Option<&str> {
        self.profile.as_deref()
    }

    /// Where `accounts.json` and the added accounts' folders are: the data
    /// folder, or `profiles\<p>` in it for a profile sharing the data folder.
    pub fn home(&self) -> PathBuf {
        match &self.profile {
            Some(p) if self.nested => self.data.join("profiles").join(folder_safe(p)),
            _ => self.data.clone(),
        }
    }

    fn index_file(&self) -> PathBuf {
        self.home().join("accounts.json")
    }

    fn backup_file(&self) -> PathBuf {
        self.home().join("accounts.json.bak")
    }

    fn accounts_root(&self) -> PathBuf {
        self.home().join("accounts")
    }

    /// `folder` as stored for a new account: relative to the data folder.
    fn folder_for(&self, id: &str) -> String {
        match &self.profile {
            Some(p) if self.nested => format!("profiles/{}/accounts/{id}", folder_safe(p)),
            _ => format!("accounts/{id}"),
        }
    }

    /// The folder an account's files live in. The 0.1.x sign-in's are the
    /// data folder's own; a profile sharing the data folder keeps its own in
    /// `profiles\<p>`, never the real account's.
    pub fn dir_of(&self, rec: &AccountRecord) -> PathBuf {
        if rec.is_legacy() {
            return self.home();
        }
        let rel = Path::new(&rec.folder);
        if rel.components().all(|c| matches!(c, Component::Normal(_))) {
            self.data.join(rel)
        } else {
            // a hand-edited folder never points outside: fall back to the usual place
            self.accounts_root().join(&rec.id)
        }
    }

    /// An account's saved sign-in.
    pub fn slot(&self, rec: &AccountRecord) -> SessionSlot {
        SessionSlot::new(self.creds.clone(), rec.target.clone())
    }

    /// Whether the account has a saved sign-in (one the server ended is gone).
    /// False too when it couldn't be read: for showing, not for deciding.
    pub fn signed_in(&self, rec: &AccountRecord) -> bool {
        self.creds.read(&rec.target).is_some()
    }

    /// Whether the account has a saved sign-in; `None` when Credential
    /// Manager couldn't say. Only `Some(false)` means signed out: nothing is
    /// replaced, swept or switched away from on a failed read.
    pub fn sign_in_known(&self, rec: &AccountRecord) -> Option<bool> {
        self.creds.lookup(&rec.target).ok().map(|t| t.is_some())
    }

    /// `accounts.json` as saved; empty when there is none yet. An error when
    /// it can't be read or is damaged: that is never "no accounts".
    pub fn load(&self) -> Result<AccountIndex, String> {
        match read_list(&self.index_file()) {
            Read::Missing => Ok(AccountIndex::default()),
            Read::List(index) => Ok(index),
            Read::Damaged(e) => Err(format!("accounts.json is damaged ({e})")),
            Read::Unreadable(e) => Err(format!("accounts.json can't be read ({e})")),
        }
    }

    /// What went wrong reading the list at launch, to tell the user.
    pub fn trouble(&self) -> Option<String> {
        match &*lock(&self.state) {
            ListState::Recovered(why) | ListState::Held(why) => Some(why.clone()),
            ListState::Unread | ListState::Clean => None,
        }
    }

    fn set_state(&self, state: ListState) {
        *lock(&self.state) = state;
    }

    /// Writes the list whole. The list it replaces, if it reads, is kept as
    /// `accounts.json.bak` first. Refused while the list on disk couldn't be
    /// read at launch.
    pub fn save(&self, index: &AccountIndex) -> Result<(), String> {
        if let ListState::Held(why) = &*lock(&self.state) {
            return Err(why.clone());
        }
        let text = serde_json::to_string_pretty(index).map_err(|e| e.to_string())?;
        let file = self.index_file();
        if let Ok(old) = std::fs::read_to_string(&file) {
            if serde_json::from_str::<AccountIndex>(&old).is_ok() {
                if let Err(e) = store::write_whole(&self.backup_file(), &old) {
                    tracing::warn!("couldn't keep a backup of the account list: {e}");
                }
            }
        }
        store::write_whole(&file, &text)
    }

    fn save_or_warn(&self, index: &AccountIndex) {
        if let Err(e) = self.save(index) {
            tracing::warn!("couldn't save the account list: {e}");
        }
    }

    /// The backup of the list, when it reads.
    fn backup(&self) -> Option<AccountIndex> {
        match read_list(&self.backup_file()) {
            Read::List(index) => Some(index),
            _ => None,
        }
    }

    /// `accounts.json` at launch, never taken for "no accounts" when it
    /// can't be read:
    /// - can't be read (held by another program): the backup (or nothing)
    ///   is used for this run, and nothing is saved over the list or swept;
    /// - damaged: it is set aside as `accounts.json.broken-<time>`, and the
    ///   list starts again from the backup (or afresh), but isn't swept.
    fn read_at_launch(&self) -> AccountIndex {
        let file = self.index_file();
        let (mut index, state) = match read_list(&file) {
            Read::List(index) => (index, ListState::Clean),
            Read::Missing => match self.backup() {
                Some(index) => (
                    index,
                    ListState::Recovered(
                        "DiscVault's list of accounts was missing, so it was restored from its backup.".into(),
                    ),
                ),
                None => (AccountIndex::default(), ListState::Clean),
            },
            Read::Unreadable(e) => (
                self.backup().unwrap_or_default(),
                ListState::Held(format!(
                    "DiscVault couldn't read its list of accounts ({e}), so it won't change it until it's \
                     started again."
                )),
            ),
            Read::Damaged(e) => {
                let aside = self.home().join(format!("accounts.json.broken-{}", now_secs()));
                match std::fs::rename(&file, &aside) {
                    Ok(()) => {
                        let backup = self.backup();
                        let from = if backup.is_some() { "from its backup" } else { "afresh" };
                        (
                            backup.unwrap_or_default(),
                            ListState::Recovered(format!(
                                "DiscVault's list of accounts was damaged ({e}). It was kept as {} and started \
                                 again {from}: add any account that's missing.",
                                aside.display()
                            )),
                        )
                    }
                    Err(err) => (
                        self.backup().unwrap_or_default(),
                        ListState::Held(format!(
                            "DiscVault's list of accounts is damaged ({e}) and couldn't be set aside ({err}), so \
                             it won't change it until it's started again."
                        )),
                    ),
                }
            }
        };
        if let ListState::Recovered(why) | ListState::Held(why) = &state {
            tracing::warn!("{why}");
            self.rebuild(&mut index);
        }
        let restored = matches!(state, ListState::Recovered(_));
        self.set_state(state);
        if restored {
            self.save_or_warn(&index);
        }
        index
    }

    /// A list taken from its backup (or started afresh) lacks the accounts
    /// added since: each added account's credential (`DiscVault/account/<id>`)
    /// brings its entry back, with its usual folder. Its name comes when the
    /// server says who it is.
    fn rebuild(&self, index: &mut AccountIndex) {
        let prefix = platform::account_target(self.profile(), "");
        let targets = match self.creds.targets_with_prefix(&prefix) {
            Ok(targets) => targets,
            Err(e) => {
                tracing::warn!("couldn't list the saved sign-ins: {e}");
                return;
            }
        };
        for target in targets {
            let Some(id) = target.strip_prefix(&prefix) else {
                continue;
            };
            if !valid_id(id) || index.accounts.iter().any(|a| a.id == id || a.target == target) {
                continue;
            }
            tracing::warn!("account {id} brought back from its saved sign-in");
            let now = now_secs();
            index.accounts.push(AccountRecord {
                id: id.to_owned(),
                name: String::new(),
                avatar: None,
                target: target.clone(),
                folder: self.folder_for(id),
                added_at: now,
                last_used: now,
            });
        }
    }

    /// The accounts at launch. The first time, the 0.1.x sign-in becomes the
    /// first account, in place: its credential and files are neither moved
    /// nor deleted. Safe to run at every launch.
    pub fn open(&self) -> AccountIndex {
        let mut index = self.read_at_launch();
        let legacy = platform::legacy_target(self.profile());
        let adopted = index.accounts.iter().any(|a| a.target == legacy);
        if !adopted && self.creds.read(&legacy).is_some() {
            let now = now_secs();
            // the name it had, from the library as last seen, until the server says
            let name = store::load_cache(&self.home()).map(|c| c.username).unwrap_or_default();
            index.accounts.insert(
                0,
                AccountRecord {
                    id: UNCONFIRMED.to_owned(),
                    name,
                    avatar: None,
                    target: legacy,
                    folder: String::new(),
                    added_at: now,
                    last_used: now,
                },
            );
            if index.migrated_from.is_none() {
                index.migrated_from = Some(MIGRATED_FROM.to_owned());
            }
            index.settle_active(|r| self.sign_in_known(r));
            self.save_or_warn(&index);
            return index;
        }
        let before = index.active.clone();
        index.settle_active(|r| self.sign_in_known(r));
        if index.active != before {
            self.save_or_warn(&index);
        }
        index
    }

    /// A new sign-in, saved in the account's own credential. An account
    /// already here keeps its place and files and gets the new session.
    ///
    /// The 0.1.x sign-in, never confirmed, whose session has ended (its
    /// credential is gone) is a stand-in for whoever signs in next: that
    /// account takes its place, its credential and its files (what 0.1.x did
    /// at a new sign-in), or, when that account is listed already, the
    /// stand-in just goes.
    ///
    /// The account signed in becomes the active one when the active one is
    /// signed out (or there is none).
    pub fn add(&self, index: &mut AccountIndex, who: &Who, token: &str) -> Result<AccountRecord, String> {
        if !valid_id(&who.id) {
            return Err("The DiscVault server sent an account id this app can't use.".into());
        }
        let now = now_secs();
        let known = index.get(&who.id).cloned();
        let ghost = index
            .accounts
            .iter()
            .find(|a| !a.confirmed() && self.sign_in_known(a) == Some(false))
            .cloned();
        let rec = match (&known, &ghost) {
            (Some(known), _) => AccountRecord {
                name: who.name.clone(),
                avatar: who.avatar.clone().or_else(|| known.avatar.clone()),
                last_used: now,
                ..known.clone()
            },
            (None, Some(ghost)) => AccountRecord {
                id: who.id.clone(),
                name: who.name.clone(),
                avatar: who.avatar.clone(),
                last_used: now,
                ..ghost.clone()
            },
            (None, None) => AccountRecord {
                id: who.id.clone(),
                name: who.name.clone(),
                avatar: who.avatar.clone(),
                target: platform::account_target(self.profile(), &who.id),
                folder: self.folder_for(&who.id),
                added_at: now,
                last_used: now,
            },
        };
        let show_it = index
            .active()
            .is_none_or(|a| self.sign_in_known(a) == Some(false) || ghost.as_ref().is_some_and(|g| g.id == a.id));
        // can't tell: as if it was, so a failed save never deletes one
        let had_credential = !matches!(self.creds.lookup(&rec.target), Ok(None));
        self.creds.write(&rec.target, token)?;
        let mut next = index.clone();
        match (&known, &ghost) {
            (None, Some(ghost)) => {
                if let Some(slot) = next.accounts.iter_mut().find(|a| a.id == ghost.id) {
                    *slot = rec.clone();
                }
            }
            _ => {
                if let Some(ghost) = &ghost {
                    next.accounts.retain(|a| a.id != ghost.id);
                }
                match next.accounts.iter_mut().find(|a| a.id == rec.id) {
                    Some(known) => *known = rec.clone(),
                    None => next.accounts.push(rec.clone()),
                }
            }
        }
        if show_it {
            next.active = Some(rec.id.clone());
        }
        next.settle_active(|r| self.sign_in_known(r));
        if let Err(e) = self.save(&next) {
            // not listed, so not kept: a credential that wasn't there goes again
            if !had_credential {
                self.creds.delete(&rec.target);
            }
            return Err(format!("Signed in, but DiscVault couldn't remember the account ({e})."));
        }
        *index = next;
        Ok(rec)
    }

    /// The server said who account `old_id` is: its id (the 0.1.x account's
    /// first), name and avatar are brought up to date. When the same Discord
    /// account had also been added again meanwhile, that second entry is
    /// dropped from the list and returned: the caller ends its session and
    /// then [`discard`](Self::discard)s it. Returns `None` when nothing changed too.
    pub fn confirm(&self, index: &mut AccountIndex, old_id: &str, who: &Who) -> Option<AccountRecord> {
        if !valid_id(&who.id) || index.get(old_id).is_none() {
            return None;
        }
        let duplicate = if old_id != who.id {
            index
                .accounts
                .iter()
                .position(|a| a.id == who.id)
                .map(|i| index.accounts.remove(i))
        } else {
            None
        };
        let rec = index.accounts.iter_mut().find(|a| a.id == old_id)?;
        if let Some(dup) = duplicate.as_ref().filter(|d| d.target != rec.target) {
            // its sign-in goes before the list forgets it, so none is ever left
            // that no listed account owns
            self.creds.delete(&dup.target);
        }
        let changed = rec.id != who.id
            || rec.name != who.name
            || (who.avatar.is_some() && rec.avatar != who.avatar)
            || duplicate.is_some();
        rec.id = who.id.clone();
        rec.name = who.name.clone();
        if who.avatar.is_some() {
            rec.avatar = who.avatar.clone();
        }
        let renamed = |a: &Option<String>| {
            a.as_deref()
                .is_some_and(|a| a == old_id || duplicate.as_ref().is_some_and(|d| d.id == a))
        };
        if renamed(&index.active) {
            index.active = Some(who.id.clone());
        }
        index.settle_active(|r| self.sign_in_known(r));
        if changed {
            self.save_or_warn(index);
        }
        duplicate
    }

    /// Makes `id` the active account. False when there is no such account.
    pub fn switch(&self, index: &mut AccountIndex, id: &str) -> bool {
        let Some(rec) = index.accounts.iter_mut().find(|a| a.id == id) else {
            return false;
        };
        rec.last_used = now_secs();
        index.active = Some(id.to_owned());
        self.save_or_warn(index);
        true
    }

    /// Takes an account off this PC: its entry, its credential and its
    /// folder. The other accounts are untouched. The 0.1.x account's files
    /// are the data folder's own, which is never removed (its sign-out has
    /// emptied them already). The active account moves to the first left.
    pub fn remove(&self, index: &mut AccountIndex, id: &str) -> Option<AccountRecord> {
        let i = index.accounts.iter().position(|a| a.id == id)?;
        let rec = index.accounts.remove(i);
        self.discard(&rec);
        index.settle_active(|r| self.sign_in_known(r));
        self.save_or_warn(index);
        Some(rec)
    }

    /// An account's credential and folder go (it is no longer listed).
    pub fn discard(&self, rec: &AccountRecord) {
        self.creds.delete(&rec.target);
        if rec.is_legacy() {
            return;
        }
        let dir = self.dir_of(rec);
        // only ever a folder under accounts\, never the data folder itself
        if dir.starts_with(self.accounts_root()) && dir != self.accounts_root() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// Folders under `accounts\` that are proven orphans: no listed account
    /// owns them, they are named for an account, and that account's sign-in
    /// is gone too. What work that ended after a sign-out wrote. Removed at
    /// launch, and only when the list read as saved.
    pub fn sweep(&self, index: &AccountIndex) {
        if *lock(&self.state) != ListState::Clean {
            return;
        }
        let Ok(entries) = std::fs::read_dir(self.accounts_root()) else {
            return;
        };
        let owned: Vec<PathBuf> = index.accounts.iter().map(|a| self.dir_of(a)).collect();
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() || owned.contains(&path) {
                continue;
            }
            let Some(id) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            // its sign-in known to be gone: a failed read keeps the folder
            let gone = || {
                matches!(
                    self.creds.lookup(&platform::account_target(self.profile(), id)),
                    Ok(None)
                )
            };
            if valid_id(id) && gone() {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }
}

// ------------------------------------------------------------------ the engine

/// What the accounts engine sends a window.
#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    /// One account's worker event, tagged with that account's id.
    Account { account: String, event: Event },
    /// The app's own (updates), whichever account is shown.
    App(Event),
    /// About the accounts themselves.
    Accounts(AccountsEvent),
}

/// A `discvault://` link the engine acts on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Link {
    /// `discvault://open?account=<id or name>&drive=<id>`: show that drive as
    /// that account ("Open as…"), for testing sharing with two accounts.
    Open { account: String, drive: String },
}

/// Ids and names in a link: letters, digits, `-`, `_` and `.`, at most 128.
fn link_part_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Reads a `discvault://open?account=…&drive=…` link (any case for the
/// scheme, with or without `//`). `None` for anything else.
pub fn parse_link(url: &str) -> Option<Link> {
    let url = url.trim();
    let scheme = url.get(..10)?;
    if !scheme.eq_ignore_ascii_case("discvault:") {
        return None;
    }
    let rest = url[10..].trim_start_matches('/');
    let rest = rest.split('#').next().unwrap_or_default();
    let (what, query) = rest.split_once('?')?;
    if !what.trim_end_matches('/').eq_ignore_ascii_case("open") {
        return None;
    }
    let (mut account, mut drive) = (None, None);
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        match key {
            "account" => account = Some(percent_decode(value)?),
            "drive" => drive = Some(percent_decode(value)?),
            _ => {}
        }
    }
    let (account, drive) = (account?, drive?);
    (link_part_ok(&account) && link_part_ok(&drive)).then_some(Link::Open { account, drive })
}

/// What a launch was asked to open: a `discvault://` link among its
/// arguments, or `--open-as <account> --drive <drive>`.
pub fn link_from_args(args: &[String]) -> Option<Link> {
    if let Some(link) = args.iter().find_map(|a| parse_link(a.as_str())) {
        return Some(link);
    }
    let value = |flag: &str| {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let (account, drive) = (value("--open-as")?, value("--drive")?);
    (link_part_ok(&account) && link_part_ok(&drive)).then_some(Link::Open { account, drive })
}

/// One account's catalogue, for [`merge`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Part {
    pub account: AccountTag,
    pub drives: Vec<ServerTile>,
    pub files: Vec<FileRow>,
}

fn drive_rank(d: &ServerTile) -> u8 {
    u8::from(d.owner) * 2 + u8::from(d.can_upload)
}

fn file_rank(f: &FileRow) -> u8 {
    u8::from(f.can_edit) * 2 + u8::from(f.can_delete)
}

fn push_unique(list: &mut Vec<String>, id: &str) {
    if !list.iter().any(|x| x == id) {
        list.push(id.to_owned());
    }
}

/// The "All accounts" view: every account's drives and files, each tagged
/// with its account. A drive (or a file in it) that several accounts see is
/// listed once, under the account with the most rights on it; on a tie, the
/// earlier part (put the active account first). A drive without an id of its
/// own (an older server's whole library, "Other files") is its account's alone.
pub fn merge(parts: Vec<Part>) -> AllListing {
    let mut out = AllListing::default();
    let mut drive_at: HashMap<String, usize> = HashMap::new();
    let mut file_at: HashMap<(String, String), usize> = HashMap::new();
    for part in parts {
        let own = |id: &str| format!("{}\u{0}{id}", part.account.id);
        for d in part.drives {
            let key = if d.implicit || d.id.is_empty() {
                own(&d.id)
            } else {
                d.id.clone()
            };
            match drive_at.get(&key) {
                Some(&i) => {
                    let e = &mut out.drives[i];
                    push_unique(&mut e.via_accounts, &part.account.id);
                    if drive_rank(&d) > drive_rank(&e.drive) {
                        e.drive = d;
                        e.account = part.account.clone();
                    }
                }
                None => {
                    drive_at.insert(key, out.drives.len());
                    out.drives.push(AllDrive {
                        drive: d,
                        account: part.account.clone(),
                        via_accounts: vec![part.account.id.clone()],
                    });
                }
            }
        }
        for f in part.files {
            let drive = if f.server.is_empty() { own("") } else { f.server.clone() };
            let key = (drive, f.id.clone());
            match file_at.get(&key) {
                Some(&i) => {
                    let e = &mut out.files[i];
                    push_unique(&mut e.via_accounts, &part.account.id);
                    if file_rank(&f) > file_rank(&e.file) {
                        e.file = f;
                        e.account = part.account.clone();
                    }
                }
                None => {
                    file_at.insert(key, out.files.len());
                    out.files.push(AllFile {
                        file: f,
                        account: part.account.clone(),
                        via_accounts: vec![part.account.id.clone()],
                    });
                }
            }
        }
    }
    out
}

fn tag_of(rec: &AccountRecord) -> AccountTag {
    AccountTag {
        id: rec.id.clone(),
        name: rec.name.clone(),
        avatar: rec.avatar.clone(),
    }
}

fn gate_signed_in(g: &Gate) -> bool {
    !matches!(g, Gate::Welcome(_))
}

fn not_here(account: &str) -> String {
    format!("{account} isn't signed in on this PC. Add that account first.")
}

/// How long a link opened as an account waits for its drives to be read.
const OPEN_AS_WAIT: Duration = Duration::from_secs(30);

/// What an account's worker last said: for the switcher, the "All
/// accounts" view, and so Pause and Cancel reach a transfer after a switch.
#[derive(Default)]
struct Seen {
    gate: Option<Gate>,
    files: Vec<FileRow>,
    drives: Vec<ServerTile>,
    /// Its drives were read (or came from its cache): `drives` is a list,
    /// not "not yet".
    drives_read: bool,
    rows: HashSet<String>,
}

/// A running account.
#[derive(Clone)]
struct Live {
    hands: Arc<Hands>,
    /// Its whole-folder uploads and downloads: on its own sign-in, delete
    /// list and data folder; its sign-out cancels them.
    folders: Folders,
    /// The id its events go out under: the 0.1.x account's changes once, and
    /// `""` silences a worker that is being let go.
    key: Arc<Mutex<String>>,
    seen: Arc<Mutex<Seen>>,
}

/// Work an event leads to, done off the worker's path.
enum Follow {
    List,
    Learn,
}

pub(crate) struct Hub {
    wake: Waker,
    out: Mutex<mpsc::Sender<Out>>,
    store: AccountStore,
    index: Mutex<AccountIndex>,
    api: Arc<ApiClient>,
    discord_api: Option<String>,
    pieces_at_once: AtomicU8,
    live: Mutex<HashMap<String, Live>>,
    /// Updates are the app's, not an account's.
    app: Arc<Hands>,
    /// The add-account browser wait, to cancel it.
    adding: Mutex<Option<Arc<AtomicBool>>>,
    started: AtomicBool,
}

/// An account worker's events: noted, then sent on tagged with its account.
fn sink_for(hub: Weak<Hub>, key: Arc<Mutex<String>>, seen: Arc<Mutex<Seen>>) -> Sink {
    Box::new(move |event: Event| {
        let Some(hub) = hub.upgrade() else {
            return false;
        };
        let account = lock(&key).clone();
        if account.is_empty() {
            return true;
        }
        let mut follow = None;
        {
            let mut s = lock(&seen);
            match &event {
                Event::Gate(g) => {
                    let was = s.gate.as_ref().map(gate_signed_in);
                    if was != Some(gate_signed_in(g)) {
                        follow = Some(Follow::List);
                    }
                    s.gate = Some(g.clone());
                }
                Event::Account(Some(_)) => follow = Some(Follow::Learn),
                Event::Files(files) => s.files = files.clone(),
                Event::Servers(drives) => {
                    s.drives = drives.clone();
                    s.drives_read = true;
                }
                Event::Transfer(t) => {
                    s.rows.insert(t.id.clone());
                }
                Event::TransferGone(id) => {
                    s.rows.remove(id);
                }
                _ => {}
            }
        }
        let sent = hub.emit(Out::Account {
            account: account.clone(),
            event,
        });
        if let (Some(f), Ok(rt)) = (follow, tokio::runtime::Handle::try_current()) {
            rt.spawn(async move { hub.follow(account, f).await });
        }
        sent
    })
}

impl Hub {
    pub(crate) fn new(
        wake: Waker,
        out: mpsc::Sender<Out>,
        store: AccountStore,
        api: Arc<ApiClient>,
        discord_api: Option<String>,
        pieces_at_once: u8,
    ) -> Arc<Self> {
        let pieces = pieces_at_once.clamp(1, 3);
        let data = store.data_dir().to_owned();
        Arc::new_cyclic(|hub: &Weak<Hub>| {
            let to_hub = hub.clone();
            let app_sink: Sink = Box::new(move |e| to_hub.upgrade().is_some_and(|h| h.emit(Out::App(e))));
            let app = Arc::new(Hands::for_account(
                app_sink,
                data,
                pieces,
                api.clone(),
                None,
                discord_api.clone(),
            ));
            Hub {
                wake,
                out: Mutex::new(out),
                store,
                index: Mutex::new(AccountIndex::default()),
                api,
                discord_api,
                pieces_at_once: AtomicU8::new(pieces),
                live: Mutex::new(HashMap::new()),
                app,
                adding: Mutex::new(None),
                started: AtomicBool::new(false),
            }
        })
    }

    fn emit(&self, o: Out) -> bool {
        let sent = lock(&self.out).send(o).is_ok();
        if sent {
            (self.wake)();
        }
        sent
    }

    fn tell(&self, e: AccountsEvent) {
        self.emit(Out::Accounts(e));
    }

    fn problem(&self, s: impl Into<String>) {
        self.tell(AccountsEvent::Problem(s.into()));
    }

    pub(crate) fn index(&self) -> AccountIndex {
        lock(&self.index).clone()
    }

    fn active_id(&self) -> Option<String> {
        lock(&self.index).active.clone()
    }

    fn signed_in_now(&self, rec: &AccountRecord, live: Option<&Live>) -> bool {
        match live.and_then(|l| lock(&l.seen).gate.clone()) {
            Some(g) => gate_signed_in(&g),
            // still starting: as its saved sign-in says
            None => self.store.signed_in(rec),
        }
    }

    /// The switcher's list.
    pub(crate) fn rows(&self) -> Vec<AccountRow> {
        let index = self.index();
        let live = lock(&self.live).clone();
        index
            .accounts
            .iter()
            .map(|rec| AccountRow {
                tag: tag_of(rec),
                active: index.active.as_deref() == Some(rec.id.as_str()),
                signed_in: self.signed_in_now(rec, live.get(&rec.id)),
            })
            .collect()
    }

    fn list(&self) {
        self.tell(AccountsEvent::Accounts(self.rows()));
    }

    /// Every account's drives and files together, from what each last read.
    pub(crate) fn all(&self) -> AllListing {
        let index = self.index();
        let live = lock(&self.live).clone();
        let mut order: Vec<&AccountRecord> = index.accounts.iter().collect();
        // the active account first: it wins a tie
        order.sort_by_key(|rec| index.active.as_deref() != Some(rec.id.as_str()));
        let parts = order
            .into_iter()
            .filter_map(|rec| {
                let l = live.get(&rec.id)?;
                let s = lock(&l.seen);
                Some(Part {
                    account: tag_of(rec),
                    drives: s.drives.clone(),
                    files: s.files.clone(),
                })
            })
            .collect();
        merge(parts)
    }

    /// The running account named by `to` (id or name), else the active one.
    fn target(&self, to: Option<&str>) -> Option<Live> {
        let id = match to {
            Some(account) => self.index().find(account).map(|r| r.id.clone())?,
            None => self.active_id()?,
        };
        lock(&self.live).get(&id).cloned()
    }

    /// The accounts that have a transfer row, by id. Two accounts can both
    /// have `down:<fileId>` (a file in a drive they share), so a row id alone
    /// doesn't say whose it is.
    fn owners_of_row(&self, row: &str) -> Vec<(String, Live)> {
        let live = lock(&self.live).clone();
        let mut owners: Vec<(String, Live)> = live
            .into_iter()
            .filter(|(_, l)| lock(&l.seen).rows.contains(row))
            .collect();
        owners.sort_by(|(a, _), (b, _)| a.cmp(b));
        owners
    }

    /// Starts an account's worker; it signs in from its own credential.
    fn go_live(self: &Arc<Self>, rec: &AccountRecord) {
        let key = Arc::new(Mutex::new(rec.id.clone()));
        let seen = Arc::new(Mutex::new(Seen::default()));
        let hands = Arc::new(Hands::for_account(
            sink_for(Arc::downgrade(self), key.clone(), seen.clone()),
            self.store.dir_of(rec),
            self.pieces_at_once.load(Ordering::SeqCst),
            self.api.clone(),
            Some(self.store.slot(rec)),
            self.discord_api.clone(),
        ));
        let old = lock(&self.live).insert(
            rec.id.clone(),
            Live {
                hands: hands.clone(),
                folders: Folders::new(Arc::new(FolderHost(hands.clone())), tokio::runtime::Handle::current()),
                key,
                seen,
            },
        );
        if let Some(old) = old {
            // signed in again after the server ended it: the old worker is idle
            *lock(&old.key) = String::new();
        }
        tokio::spawn(async move { hands.handle(Cmd::Start).await });
    }

    async fn follow(self: &Arc<Self>, key: String, f: Follow) {
        match f {
            Follow::List => self.list(),
            Follow::Learn => self.learn(&key).await,
        }
    }

    /// An account's worker heard from the server who it is: its name and
    /// picture are kept, and the 0.1.x account gets its real id.
    async fn learn(self: &Arc<Self>, key: &str) {
        let live = lock(&self.live).get(key).cloned();
        let Some((id, name, avatar)) = live.and_then(|l| l.hands.who()) else {
            return;
        };
        let who = Who { id, name, avatar };
        let (changed, duplicate, dup_live) = {
            let mut index = lock(&self.index);
            let before = index.clone();
            let duplicate = self.store.confirm(&mut index, key, &who);
            let changed = *index != before;
            let mut dup_live = None;
            if changed && key != who.id {
                // index, then live: the one order both are ever held in
                let mut live = lock(&self.live);
                dup_live = live.remove(&who.id);
                if let Some(me) = live.remove(key) {
                    *lock(&me.key) = who.id.clone();
                    live.insert(who.id.clone(), me);
                }
            }
            (changed, duplicate, dup_live)
        };
        if !changed {
            return;
        }
        if key != who.id {
            self.tell(AccountsEvent::AccountConfirmed {
                from: key.to_owned(),
                to: who.id.clone(),
            });
        }
        if let Some(dup) = duplicate {
            // the same Discord account was added again before it was confirmed:
            // that second session ends, and the 0.1.x one (with its files) stays
            if let Some(d) = dup_live {
                *lock(&d.key) = String::new();
                d.hands.clone().handle(Cmd::SignOut).await;
            }
            self.store.discard(&dup);
        }
        self.list();
    }

    /// Once, at launch: the accounts (the 0.1.x sign-in becomes the first),
    /// each one's worker, and the switcher's list.
    async fn start(self: &Arc<Self>) {
        if self.started.swap(true, Ordering::SeqCst) {
            self.list();
            return;
        }
        let index = self.store.open();
        if let Some(trouble) = self.store.trouble() {
            self.problem(trouble);
        }
        // only when the list read as saved, and only proven orphans
        self.store.sweep(&index);
        *lock(&self.index) = index.clone();
        for rec in &index.accounts {
            self.go_live(rec);
        }
        self.list();
        if index.accounts.is_empty() {
            // wake the free server while the welcome screen is read
            let api = self.api.clone();
            tokio::spawn(async move {
                let _ = api.wake().await;
            });
        }
    }

    /// Add account: the browser sign-in, as today, then the account's own
    /// credential and worker.
    async fn add_account(self: &Arc<Self>) {
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut adding = lock(&self.adding);
            if adding.is_some() {
                return;
            }
            *adding = Some(cancel.clone());
        }
        self.tell(AccountsEvent::Adding(Step::Waking));
        let me = self.clone();
        let open = move |url: &str| {
            me.tell(AccountsEvent::Adding(Step::WaitingForBrowser));
            open_in_browser(url);
        };
        let result = browser::sign_in(&self.api, &open, &platform::device_name(), BROWSER_WAIT, cancel).await;
        *lock(&self.adding) = None;
        let session = match result {
            Ok(session) => session,
            Err(FlowError::Cancelled) => {
                self.tell(AccountsEvent::Adding(Step::Idle));
                return;
            }
            Err(e) => {
                self.tell(AccountsEvent::Adding(Step::Failed(e.to_string())));
                return;
            }
        };
        match self.api.me(&session).await {
            Ok(me) => {
                let who = Who {
                    id: me.user_id,
                    name: me.username,
                    avatar: me.avatar_url,
                };
                self.signed_in_as(session, who).await;
            }
            Err(e) => {
                let _ = self.api.sign_out(&session).await;
                self.tell(AccountsEvent::Adding(Step::Failed(format!(
                    "Signed in, but DiscVault couldn't tell which account it was: {e}"
                ))));
            }
        }
    }

    fn cancel_adding(&self) {
        if let Some(cancel) = lock(&self.adding).as_ref() {
            cancel.store(true, Ordering::SeqCst);
        }
    }

    /// `id` is listed, running, and signed in: its saved sign-in is there
    /// and its worker isn't on the welcome screen. An account whose sign-in
    /// ended is not, so signing in as it again goes ahead.
    fn signed_in_here(&self, id: &str) -> bool {
        let rec = self.index().get(id).cloned();
        let live = lock(&self.live).get(id).cloned();
        match (rec, live) {
            (Some(rec), Some(live)) => {
                // a sign-in that can't be read isn't taken for ended
                self.store.sign_in_known(&rec) != Some(false) && self.signed_in_now(&rec, Some(&live))
            }
            _ => false,
        }
    }

    /// After the browser: `session` is `who`'s.
    pub(crate) async fn signed_in_as(self: &Arc<Self>, session: Session, who: Who) {
        if self.signed_in_here(&who.id) {
            // the browser was still signed in to Discord as that account
            let _ = self.api.sign_out(&session).await;
            self.switch(&who.id);
            self.tell(AccountsEvent::Adding(Step::Failed(format!(
                "That was {}, who is already signed in here. To add another account, sign in to Discord in \
                 your browser as that account first (or press \u{201c}Not you?\u{201d} on Discord's screen), \
                 then try again.",
                who.name
            ))));
            return;
        }
        let (added, gone) = {
            let mut index = lock(&self.index);
            let before = index.accounts.clone();
            let added = self.store.add(&mut index, &who, session.secret());
            // the 0.1.x stand-in whose sign-in had ended: replaced, or dropped
            let gone: Vec<AccountRecord> = before.into_iter().filter(|a| index.get(&a.id).is_none()).collect();
            (added, gone)
        };
        match added {
            Ok(rec) => {
                for old in &gone {
                    let idle = lock(&self.live).remove(&old.id);
                    if let Some(l) = idle {
                        // its worker is on the welcome screen; it says nothing more
                        *lock(&l.key) = String::new();
                    }
                    if old.target == rec.target {
                        self.tell(AccountsEvent::AccountConfirmed {
                            from: old.id.clone(),
                            to: rec.id.clone(),
                        });
                    } else {
                        self.tell(AccountsEvent::AccountSignedOut(old.id.clone()));
                    }
                }
                self.go_live(&rec);
                self.tell(AccountsEvent::Adding(Step::Idle));
                self.tell(AccountsEvent::AccountAdded(tag_of(&rec)));
                self.list();
            }
            Err(e) => {
                let _ = self.api.sign_out(&session).await;
                self.tell(AccountsEvent::Adding(Step::Failed(e)));
            }
        }
    }

    fn switch(&self, account: &str) {
        let id = self.index().find(account).map(|r| r.id.clone());
        let switched = id.is_some_and(|id| {
            let mut index = lock(&self.index);
            self.store.switch(&mut index, &id)
        });
        if switched {
            self.list();
        } else {
            self.problem(not_here(account));
        }
    }

    /// Signs one account out of this PC: its session ends on the server, its
    /// transfers stop, and its credential, folder and entry go. The other
    /// accounts carry on.
    async fn sign_out_account(self: &Arc<Self>, account: &str) {
        let Some(rec) = self.index().find(account).cloned() else {
            self.problem(not_here(account));
            return;
        };
        let live = lock(&self.live).remove(&rec.id);
        if let Some(live) = live {
            live.hands.clone().handle(Cmd::SignOut).await;
        }
        {
            let mut index = lock(&self.index);
            self.store.remove(&mut index, &rec.id);
        }
        self.tell(AccountsEvent::AccountSignedOut(rec.id.clone()));
        self.list();
    }

    /// Shows a drive as an account without switching ("Open as…"). A link
    /// opened at launch waits (a while) for that account's drives to be
    /// read, so it is checked against the real list.
    async fn open_as(&self, account: &str, drive: &str) {
        let Some(rec) = self.index().find(account).cloned() else {
            self.problem(format!(
                "{account} isn't signed in on this PC. Add that account, then open the link again."
            ));
            return;
        };
        let deadline = tokio::time::Instant::now() + OPEN_AS_WAIT;
        let drives = loop {
            let live = lock(&self.live).get(&rec.id).cloned();
            if !self.signed_in_now(&rec, live.as_ref()) {
                self.problem(format!(
                    "{} is signed out on this PC. Sign in again with Add account, then open the link again.",
                    rec.name
                ));
                return;
            }
            let read = live.as_ref().and_then(|l| {
                let s = lock(&l.seen);
                if s.drives_read {
                    Some(s.drives.clone())
                } else {
                    None
                }
            });
            if let Some(drives) = read {
                break drives;
            }
            if tokio::time::Instant::now() >= deadline {
                self.problem(format!(
                    "DiscVault couldn't read {}'s drives yet. Open the link again in a moment.",
                    rec.name
                ));
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        if !drives.iter().any(|d| d.id == drive) {
            self.problem(format!(
                "{} isn't a member of that drive. Ask its owner for an invite.",
                rec.name
            ));
            return;
        }
        self.tell(AccountsEvent::OpenDrive {
            account: tag_of(&rec),
            drive: drive.to_owned(),
        });
    }

    pub(crate) async fn ask(self: &Arc<Self>, ask: AccountAsk) {
        match ask {
            AccountAsk::ListAccounts => self.list(),
            AccountAsk::AddAccount => self.add_account().await,
            AccountAsk::CancelAddAccount => self.cancel_adding(),
            AccountAsk::SwitchAccount { account } => self.switch(&account),
            AccountAsk::SignOutAccount { account } => self.sign_out_account(&account).await,
            AccountAsk::ListAll => self.tell(AccountsEvent::AllAccounts(self.all())),
            AccountAsk::OpenAs { account, drive } => self.open_as(&account, &drive).await,
            AccountAsk::OpenLink { url } => match parse_link(&url) {
                Some(Link::Open { account, drive }) => self.open_as(&account, &drive).await,
                None => self.problem("DiscVault can't open that link."),
            },
        }
    }

    /// A worker command, for account `to` (id or name) or the active one.
    pub(crate) async fn command(self: &Arc<Self>, to: Option<String>, cmd: Cmd) {
        let row = match &cmd {
            Cmd::Pause(row) | Cmd::Resume(row) | Cmd::Cancel(row) | Cmd::Retry(row) => Some(row.clone()),
            _ => None,
        };
        if let (None, Some(row)) = (&to, row) {
            // a transfer's buttons reach the account that started it, whichever
            // is shown; a row two accounts have needs its account named
            // (`send_to`, the account its events came tagged with)
            let mut owners = self.owners_of_row(&row);
            match owners.len() {
                0 => {
                    if let Some(live) = self.target(None) {
                        live.hands.handle(cmd).await;
                    }
                }
                1 => owners.remove(0).1.hands.handle(cmd).await,
                _ => {
                    let ids: Vec<String> = owners.into_iter().map(|(id, _)| id).collect();
                    tracing::warn!("{row} is a transfer of {ids:?}: not sent without its account");
                    self.problem(
                        "More than one account has that transfer, so DiscVault didn't touch it. Try again from \
                         the account's own transfers.",
                    );
                }
            }
            return;
        }
        match cmd {
            Cmd::Start => self.start().await,
            Cmd::SignIn => self.add_account().await,
            Cmd::SignOut => {
                if let Some(account) = to.or_else(|| self.active_id()) {
                    self.sign_out_account(&account).await;
                }
            }
            Cmd::CancelWait => {
                self.cancel_adding();
                if let Some(live) = self.target(to.as_deref()) {
                    live.hands.handle(Cmd::CancelWait).await;
                }
            }
            Cmd::SetPiecesAtOnce(n) => {
                self.pieces_at_once.store(n.clamp(1, 3), Ordering::SeqCst);
                let all: Vec<Arc<Hands>> = lock(&self.live).values().map(|l| l.hands.clone()).collect();
                for hands in all {
                    hands.handle(Cmd::SetPiecesAtOnce(n)).await;
                }
                self.app.clone().handle(Cmd::SetPiecesAtOnce(n)).await;
            }
            Cmd::CheckForUpdates { .. } | Cmd::RestartToUpdate => self.app.clone().handle(cmd).await,
            other => match self.target(to.as_deref()) {
                Some(live) => live.hands.handle(other).await,
                None => match to {
                    Some(account) => self.problem(not_here(&account)),
                    None => self.problem("Add an account first."),
                },
            },
        }
    }
}

/// The window's end of the accounts engine: every signed-in account at once,
/// on one small runtime. Worker commands go to the active account (or one
/// named), account asks to the engine; events come back tagged ([`Out`]).
pub struct Engine {
    hub: Arc<Hub>,
    pub events: mpsc::Receiver<Out>,
    runtime: tokio::runtime::Runtime,
}

/// CI only: with `DISCVAULT_TEST_SESSION`, the sign-ins are kept in memory
/// and the 0.1.x one holds that session, so the e2e-ui job starts signed in
/// without touching the runner's Credential Manager.
#[cfg(feature = "test-hooks")]
fn test_store() -> AccountStore {
    let Some(token) = crate::worker::test_hooks::session() else {
        return AccountStore::system();
    };
    let creds = Arc::new(platform::MemoryCredentials::default());
    let profile = platform::profile();
    let _ = creds.write(&platform::legacy_target(profile.as_deref()), &token);
    let s = AccountStore::new(store::data_dir(), profile, creds);
    if store::own_data_dir().is_some() {
        s.in_own_folder()
    } else {
        s
    }
}

impl Engine {
    /// The app's: `%APPDATA%\DiscVault`, Credential Manager, the real server.
    pub fn start(wake: Waker, pieces_at_once: u8) -> std::io::Result<Self> {
        // CI only: the fake server and Discord of the e2e-ui job
        #[cfg(feature = "test-hooks")]
        if let Some(server) = crate::worker::test_hooks::server() {
            let api = ApiClient::with_base(&server, std::time::Duration::from_secs(10));
            let discord = crate::worker::test_hooks::discord_api();
            return Self::with(wake, test_store(), api, discord, pieces_at_once);
        }
        Self::with(wake, AccountStore::system(), ApiClient::new(), None, pieces_at_once)
    }

    /// Another store or server (drivers, tests); `discord_api`: another
    /// Discord API base.
    pub fn with(
        wake: Waker,
        store: AccountStore,
        api: ApiClient,
        discord_api: Option<String>,
        pieces_at_once: u8,
    ) -> std::io::Result<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("discvault-engine")
            .enable_all()
            .build()?;
        let (out, events) = mpsc::channel();
        let hub = Hub::new(wake, out, store, Arc::new(api), discord_api, pieces_at_once);
        Ok(Self { hub, events, runtime })
    }

    /// To the active account; a transfer's Pause, Resume, Cancel and Retry
    /// go to the account that has it. When two accounts have the same row
    /// (`down:<fileId>` of a shared file), it goes to neither: use
    /// [`send_to`](Self::send_to) with the account its events came tagged
    /// with. `Cmd::Start` starts every account.
    pub fn send(&self, cmd: Cmd) {
        let hub = self.hub.clone();
        self.runtime.spawn(async move { hub.command(None, cmd).await });
    }

    /// To one account, by id or name, whichever is shown.
    pub fn send_to(&self, account: &str, cmd: Cmd) {
        let (hub, to) = (self.hub.clone(), account.to_owned());
        self.runtime.spawn(async move { hub.command(Some(to), cmd).await });
    }

    pub fn ask(&self, ask: AccountAsk) {
        let hub = self.hub.clone();
        self.runtime.spawn(async move { hub.ask(ask).await });
    }

    /// Whole-folder uploads and downloads of one running account (by id or
    /// name; `None`: the active one). Their events come tagged with it.
    pub fn folders(&self, account: Option<&str>) -> Option<Folders> {
        self.hub.target(account).map(|live| live.folders)
    }

    /// The switcher's list now.
    pub fn accounts(&self) -> Vec<AccountRow> {
        self.hub.rows()
    }

    /// Every account's drives and files together, now.
    pub fn all(&self) -> AllListing {
        self.hub.all()
    }

    /// The engine's runtime, for a host that wants to share it.
    pub fn handle(&self) -> tokio::runtime::Handle {
        self.runtime.handle().clone()
    }

    /// The DiscVault server's address, which is the website's too (Copy link).
    pub fn site(&self) -> String {
        self.hub.api.base().to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::MemoryCredentials;

    struct Pc {
        creds: Arc<MemoryCredentials>,
        data: tempfile::TempDir,
    }

    impl Pc {
        fn new() -> Self {
            Self {
                creds: Arc::new(MemoryCredentials::default()),
                data: tempfile::tempdir().unwrap(),
            }
        }

        fn store(&self, profile: Option<&str>) -> AccountStore {
            AccountStore::new(
                self.data.path().to_owned(),
                profile.map(str::to_owned),
                self.creds.clone(),
            )
        }

        /// What 0.1.x left: its sign-in, its library as last seen, an unfinished upload.
        fn as_0_1_x_left_it(&self, profile: Option<&str>) {
            self.creds
                .write(&platform::legacy_target(profile), "legacy-token")
                .unwrap();
            store::save_cache(
                self.data.path(),
                &store::Cache {
                    username: "rein1013".into(),
                    vault: None,
                    files: vec![],
                    servers: None,
                },
            )
            .unwrap();
            let transfers = store::transfers_dir(self.data.path());
            std::fs::create_dir_all(&transfers).unwrap();
            std::fs::write(transfers.join("f1.json"), "{}").unwrap();
        }
    }

    fn who(id: &str, name: &str) -> Who {
        Who {
            id: id.into(),
            name: name.into(),
            avatar: Some(format!("https://cdn.discordapp.com/embed/avatars/{}.png", id.len() % 5)),
        }
    }

    #[test]
    fn credential_names_never_clash() {
        assert_eq!(platform::legacy_target(None), "DiscVault/session");
        assert_eq!(platform::legacy_target(Some("e2e")), "DiscVault/session/e2e");
        assert_eq!(platform::account_target(None, "111"), "DiscVault/account/111");
        assert_eq!(
            platform::account_target(Some("e2e"), "111"),
            "DiscVault/e2e/account/111"
        );
    }

    #[test]
    fn ids_that_could_escape_are_refused() {
        assert!(valid_id("398151520193052672"));
        let long = "9".repeat(65);
        for bad in ["", "..", "../x", "a/b", "a\\b", "0.1.x", "C:", long.as_str()] {
            assert!(!valid_id(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_new_pc_has_no_accounts_and_writes_nothing() {
        let pc = Pc::new();
        let index = pc.store(None).open();
        assert_eq!(index, AccountIndex::default());
        assert!(!pc.data.path().join("accounts.json").exists());
    }

    #[test]
    fn the_0_1_x_sign_in_becomes_the_first_account_in_place() {
        let pc = Pc::new();
        pc.as_0_1_x_left_it(None);
        let s = pc.store(None);
        let index = s.open();
        assert_eq!(index.accounts.len(), 1);
        let first = &index.accounts[0];
        assert_eq!(first.id, UNCONFIRMED);
        assert_eq!(first.name, "rein1013", "named from the cached library");
        assert_eq!(first.target, "DiscVault/session");
        assert!(first.is_legacy());
        assert_eq!(index.active.as_deref(), Some(UNCONFIRMED));
        assert_eq!(index.migrated_from.as_deref(), Some("0.1.x"));
        // nothing moved: still signed in, the same files where 0.1.x keeps them
        assert_eq!(s.dir_of(first), pc.data.path());
        assert_eq!(s.slot(first).read().as_deref(), Some("legacy-token"));
        assert!(store::load_cache(pc.data.path()).is_some());
        assert!(store::transfers_dir(pc.data.path()).join("f1.json").exists());
        assert_eq!(pc.creds.targets(), vec!["DiscVault/session".to_owned()]);
        // saved, and the next launch neither adds it twice nor changes it
        assert_eq!(s.load().unwrap(), index);
        assert_eq!(s.open(), index);
    }

    #[test]
    fn the_server_confirms_who_the_0_1_x_account_is() {
        let pc = Pc::new();
        pc.as_0_1_x_left_it(None);
        let s = pc.store(None);
        let mut index = s.open();
        assert_eq!(s.confirm(&mut index, UNCONFIRMED, &who("111", "rein1013")), None);
        let first = &index.accounts[0];
        assert_eq!(first.id, "111");
        assert!(first.avatar.is_some());
        assert_eq!(first.target, "DiscVault/session", "the credential keeps its name");
        assert_eq!(index.active.as_deref(), Some("111"));
        assert_eq!(s.load().unwrap(), index);
        assert_eq!(s.open(), index, "not adopted a second time");
        // an unknown account or an unusable id changes nothing
        assert_eq!(s.confirm(&mut index, "nobody", &who("5", "x")), None);
        assert_eq!(s.confirm(&mut index, "111", &who("../x", "x")), None);
        assert_eq!(s.load().unwrap(), index);
    }

    #[test]
    fn a_second_account_gets_its_own_credential_and_folder() {
        let pc = Pc::new();
        pc.as_0_1_x_left_it(None);
        let s = pc.store(None);
        let mut index = s.open();
        s.confirm(&mut index, UNCONFIRMED, &who("111", "rein1013"));
        let added = s.add(&mut index, &who("222", "saiyaan1013"), "token-b").unwrap();
        assert_eq!(added.target, "DiscVault/account/222");
        assert_eq!(s.dir_of(&added), pc.data.path().join("accounts").join("222"));
        assert_eq!(index.active.as_deref(), Some("111"), "adding doesn't switch");
        assert_eq!(
            pc.creds.targets(),
            vec!["DiscVault/account/222".to_owned(), "DiscVault/session".to_owned()]
        );
        assert_eq!(s.slot(&index.accounts[0]).read().as_deref(), Some("legacy-token"));
        assert_eq!(s.slot(&added).read().as_deref(), Some("token-b"));
        // signing in again as the same account replaces its session only
        let again = s.add(&mut index, &who("222", "saiyaan1013"), "token-b2").unwrap();
        assert_eq!(again.added_at, added.added_at);
        assert_eq!(index.accounts.len(), 2);
        assert_eq!(s.slot(&again).read().as_deref(), Some("token-b2"));
        assert_eq!(s.load().unwrap(), index);
        // the account found by name as well as by id
        assert_eq!(index.find("SAIYAAN1013").map(|a| a.id.as_str()), Some("222"));
        assert_eq!(index.find("111").map(|a| a.name.as_str()), Some("rein1013"));
    }

    #[test]
    fn the_first_account_on_a_new_pc_is_the_active_one() {
        let pc = Pc::new();
        let s = pc.store(None);
        let mut index = s.open();
        s.add(&mut index, &who("222", "saiyaan1013"), "token-b").unwrap();
        assert_eq!(index.active.as_deref(), Some("222"));
        assert_eq!(index.migrated_from, None);
        assert!(s.switch(&mut index, "222"));
        assert!(!s.switch(&mut index, "999"));
        assert_eq!(index.active.as_deref(), Some("222"));
    }

    #[test]
    fn an_unusable_id_saves_nothing() {
        let pc = Pc::new();
        let s = pc.store(None);
        let mut index = s.open();
        assert!(s.add(&mut index, &who("../../evil", "x"), "t").is_err());
        assert!(pc.creds.targets().is_empty());
        assert!(index.accounts.is_empty());
    }

    #[test]
    fn signing_out_of_one_account_leaves_the_others() {
        let pc = Pc::new();
        pc.as_0_1_x_left_it(None);
        let s = pc.store(None);
        let mut index = s.open();
        s.confirm(&mut index, UNCONFIRMED, &who("111", "rein1013"));
        let b = s.add(&mut index, &who("222", "saiyaan1013"), "token-b").unwrap();
        std::fs::create_dir_all(s.dir_of(&b)).unwrap();
        std::fs::write(s.dir_of(&b).join("library-cache.json"), "{}").unwrap();
        s.switch(&mut index, "222");

        let gone = s.remove(&mut index, "222").unwrap();
        assert_eq!(gone.id, "222");
        assert!(!s.dir_of(&b).exists());
        assert_eq!(pc.creds.targets(), vec!["DiscVault/session".to_owned()]);
        assert_eq!(
            index.active.as_deref(),
            Some("111"),
            "the active account moves to one left"
        );
        assert_eq!(s.load().unwrap(), index);

        // the 0.1.x account: its credential goes, the data folder stays
        std::fs::write(pc.data.path().join("settings.json"), "{}").unwrap();
        s.remove(&mut index, "111").unwrap();
        assert!(pc.creds.targets().is_empty());
        assert!(pc.data.path().join("settings.json").exists());
        assert_eq!(index.active, None);
        assert!(s.remove(&mut index, "111").is_none());
        // and it isn't brought back as 0.1.x's at the next launch
        assert!(s.open().accounts.is_empty());
    }

    #[test]
    fn the_same_account_added_twice_before_it_was_confirmed() {
        let pc = Pc::new();
        pc.as_0_1_x_left_it(None);
        let s = pc.store(None);
        let mut index = s.open();
        // offline at first, so the 0.1.x account was never confirmed; then
        // the same Discord account signed in again with Add account
        s.add(&mut index, &who("111", "rein1013"), "token-a2").unwrap();
        s.switch(&mut index, "111");
        let dup = s.confirm(&mut index, UNCONFIRMED, &who("111", "rein1013")).unwrap();
        assert_eq!(dup.target, "DiscVault/account/111");
        // its sign-in went before the list was saved without it
        assert_eq!(pc.creds.targets(), vec!["DiscVault/session".to_owned()]);
        assert_eq!(s.load().unwrap().accounts.len(), 1);
        s.discard(&dup);
        assert_eq!(index.accounts.len(), 1);
        assert_eq!(
            index.accounts[0].target, "DiscVault/session",
            "the one with the 0.1.x files stays"
        );
        assert_eq!(index.active.as_deref(), Some("111"));
        assert_eq!(pc.creds.targets(), vec!["DiscVault/session".to_owned()]);
        assert_eq!(s.load().unwrap(), index);
    }

    #[test]
    fn profiles_keep_every_entry_apart() {
        let pc = Pc::new();
        pc.as_0_1_x_left_it(None);
        let real = pc.store(None);
        let test = pc.store(Some("e2e"));
        // the real sign-in isn't the test profile's
        assert!(test.open().accounts.is_empty());
        let mut t = test.open();
        let b = test.add(&mut t, &who("222", "saiyaan1013"), "token-b").unwrap();
        assert_eq!(b.target, "DiscVault/e2e/account/222");
        assert_eq!(
            test.dir_of(&b),
            pc.data.path().join("profiles").join("e2e").join("accounts").join("222")
        );
        assert!(pc
            .data
            .path()
            .join("profiles")
            .join("e2e")
            .join("accounts.json")
            .exists());
        // and the real list doesn't see the test account
        let r = real.open();
        assert_eq!(r.accounts.len(), 1);
        assert_eq!(r.accounts[0].target, "DiscVault/session");
        // a profile's own 0.1.x sign-in is its own
        pc.creds.write("DiscVault/session/e2e", "legacy-e2e").unwrap();
        let t = test.open();
        assert_eq!(t.accounts[0].target, "DiscVault/session/e2e");
        assert_eq!(test.slot(&t.accounts[0]).read().as_deref(), Some("legacy-e2e"));
        // and its files are the profile's, never the real account's
        assert_eq!(test.dir_of(&t.accounts[0]), pc.data.path().join("profiles").join("e2e"));
        assert_eq!(t.accounts[0].name, "", "not named from the real account's library");
        // a profile name with odd characters still stays inside its folder
        assert_eq!(
            pc.store(Some("../x")).home(),
            pc.data.path().join("profiles").join("___x")
        );
    }

    #[test]
    fn a_profile_with_its_own_data_folder_keeps_it_flat() {
        // the Tauri preview: DISCVAULT_PROFILE=next, DISCVAULT_DATA_DIR=<data>\profiles\next
        let pc = Pc::new();
        let own = pc.data.path().join("profiles").join("next");
        let s = AccountStore::new(own.clone(), Some("next".into()), pc.creds.clone()).in_own_folder();
        pc.creds.write("DiscVault/session/next", "next-token").unwrap();
        let mut index = s.open();
        assert_eq!(index.accounts[0].target, "DiscVault/session/next");
        assert_eq!(
            s.dir_of(&index.accounts[0]),
            own,
            "the preview's sign-in keeps its files"
        );
        assert!(own.join("accounts.json").exists());
        let b = s.add(&mut index, &who("222", "saiyaan1013"), "token-b").unwrap();
        assert_eq!(b.target, "DiscVault/next/account/222");
        assert_eq!(s.dir_of(&b), own.join("accounts").join("222"));
    }

    #[test]
    fn folders_no_account_owns_are_swept() {
        let pc = Pc::new();
        let s = pc.store(None);
        let mut index = s.open();
        let b = s.add(&mut index, &who("222", "saiyaan1013"), "token-b").unwrap();
        std::fs::create_dir_all(s.dir_of(&b)).unwrap();
        let stray = pc.data.path().join("accounts").join("999");
        std::fs::create_dir_all(stray.join("transfers")).unwrap();
        // not proven orphans: an account whose sign-in is still here, and a
        // folder no account would have
        pc.creds.write("DiscVault/account/333", "token-c").unwrap();
        let signed_in = pc.data.path().join("accounts").join("333");
        std::fs::create_dir_all(&signed_in).unwrap();
        let other = pc.data.path().join("accounts").join("my files");
        std::fs::create_dir_all(&other).unwrap();
        s.sweep(&index);
        assert!(!stray.exists());
        assert!(s.dir_of(&b).exists());
        assert!(signed_in.exists());
        assert!(other.exists());
    }

    /// rein1013 on 0.1.x and saiyaan1013 added since, each with files.
    fn two_accounts(pc: &Pc) -> (AccountStore, AccountIndex) {
        pc.as_0_1_x_left_it(None);
        let s = pc.store(None);
        let mut index = s.open();
        s.confirm(&mut index, UNCONFIRMED, &who("111", "rein1013"));
        let b = s.add(&mut index, &who("222", "saiyaan1013"), "token-b").unwrap();
        std::fs::create_dir_all(s.dir_of(&b)).unwrap();
        std::fs::write(s.dir_of(&b).join("library-cache.json"), "{}").unwrap();
        s.switch(&mut index, "222");
        // saved again as it is, so the backup is the same list
        s.save(&index).unwrap();
        (s, index)
    }

    #[test]
    fn an_unreadable_list_is_never_saved_over_or_swept() {
        let pc = Pc::new();
        let (_, before) = two_accounts(&pc);
        let list = pc.data.path().join("accounts.json");
        let saved = std::fs::read_to_string(&list).unwrap();
        // another program has it: here a folder in its place, which can't be read either
        std::fs::rename(&list, pc.data.path().join("held")).unwrap();
        std::fs::create_dir(&list).unwrap();
        let b_dir = pc.data.path().join("accounts").join("222");

        let s = pc.store(None);
        assert!(s.load().is_err(), "unreadable is not \"no accounts\"");
        let mut index = s.open();
        assert!(s.trouble().is_some_and(|t| t.contains("couldn't read")));
        // this run goes on from the backup, which had both
        assert_eq!(index.accounts, before.accounts);
        s.sweep(&index);
        assert!(b_dir.join("library-cache.json").exists(), "no account's folder swept");
        assert!(s.save(&index).is_err(), "nothing saved over it");
        assert!(s.add(&mut index, &who("333", "third"), "token-c").is_err());
        assert!(!pc.creds.targets().contains(&"DiscVault/account/333".to_owned()));
        assert_eq!(pc.creds.read("DiscVault/account/222").as_deref(), Some("token-b"));

        // the next launch, the list readable again: as it was
        std::fs::remove_dir(&list).unwrap();
        std::fs::rename(pc.data.path().join("held"), &list).unwrap();
        assert_eq!(std::fs::read_to_string(list).unwrap(), saved);
        let s = pc.store(None);
        assert_eq!(s.open(), before);
        assert_eq!(s.trouble(), None);
    }

    #[test]
    fn a_damaged_list_is_set_aside_and_restored_from_its_backup() {
        let pc = Pc::new();
        let (_, before) = two_accounts(&pc);
        // one more save, so the backup has both accounts as well
        let s = pc.store(None);
        let mut index = s.open();
        s.switch(&mut index, "111");
        assert_eq!(
            pc.store(None).backup().map(|b| b.accounts),
            Some(before.accounts.clone()),
            "the list before the last save is kept"
        );
        let list = pc.data.path().join("accounts.json");
        std::fs::write(list, "{\"accounts\": [{\"id\": ").unwrap();
        let stray = pc.data.path().join("accounts").join("999");
        std::fs::create_dir_all(&stray).unwrap();

        let s = pc.store(None);
        assert!(s.load().is_err());
        let index = s.open();
        assert_eq!(index.accounts, before.accounts, "not re-adopted as 0.1.x alone");
        assert!(s.trouble().is_some_and(|t| t.contains("damaged")));
        // the damaged file is kept, and the list is whole again
        let aside: Vec<String> = std::fs::read_dir(pc.data.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("accounts.json.broken-"))
            .collect();
        assert_eq!(aside.len(), 1);
        assert_eq!(s.load().unwrap(), index);
        // and nothing is swept on its word this run
        s.sweep(&index);
        assert!(stray.exists());
        assert!(pc.data.path().join("accounts").join("222").exists());
    }

    #[test]
    fn an_ended_0_1_x_sign_in_is_replaced_by_the_next_sign_in() {
        // the 3 who use 0.1.x today: the update adopts their sign-in, then the
        // server says it had ended (the worker forgets it), and they sign in again
        let pc = Pc::new();
        pc.as_0_1_x_left_it(None);
        let s = pc.store(None);
        let mut index = s.open();
        assert_eq!(index.active.as_deref(), Some(UNCONFIRMED));
        pc.creds.delete("DiscVault/session");

        let rec = s.add(&mut index, &who("111", "rein1013"), "token-new").unwrap();
        assert_eq!(rec.id, "111");
        assert_eq!(rec.target, "DiscVault/session", "its place: the 0.1.x credential");
        assert!(rec.is_legacy(), "and the 0.1.x files");
        assert_eq!(index.accounts, vec![rec.clone()], "no stand-in left behind");
        assert_eq!(index.active.as_deref(), Some("111"));
        assert_eq!(s.slot(&rec).read().as_deref(), Some("token-new"));
        assert_eq!(pc.creds.targets(), vec!["DiscVault/session".to_owned()]);
        assert_eq!(s.load().unwrap(), index);
        assert_eq!(s.open(), index, "and the next launch keeps it");
    }

    #[test]
    fn an_ended_0_1_x_sign_in_goes_when_a_listed_account_signs_in() {
        let pc = Pc::new();
        pc.as_0_1_x_left_it(None);
        let s = pc.store(None);
        let mut index = s.open();
        // added while offline, before the 0.1.x one was confirmed
        s.add(&mut index, &who("222", "saiyaan1013"), "token-b").unwrap();
        pc.creds.delete("DiscVault/session");
        // the next launch shows the account that is still signed in
        let mut index = s.open();
        assert_eq!(index.active.as_deref(), Some("222"), "not the signed-out stand-in");
        let rec = s.add(&mut index, &who("222", "saiyaan1013"), "token-b2").unwrap();
        assert_eq!(rec.target, "DiscVault/account/222");
        assert_eq!(index.accounts, vec![rec]);
        assert_eq!(index.active.as_deref(), Some("222"));
        assert_eq!(pc.creds.targets(), vec!["DiscVault/account/222".to_owned()]);
    }

    #[test]
    fn a_sign_in_from_a_signed_out_account_is_shown() {
        let pc = Pc::new();
        let s = pc.store(None);
        let mut index = s.open();
        s.add(&mut index, &who("111", "rein1013"), "token-a").unwrap();
        s.add(&mut index, &who("222", "saiyaan1013"), "token-b").unwrap();
        assert_eq!(index.active.as_deref(), Some("111"));
        // rein1013's session ended; its window's Sign in signs in a third account
        pc.creds.delete("DiscVault/account/111");
        s.add(&mut index, &who("333", "third"), "token-c").unwrap();
        assert_eq!(index.active.as_deref(), Some("333"));
        assert_eq!(index.accounts.len(), 3, "a confirmed account stays listed");
    }

    #[test]
    fn a_sign_in_that_cant_be_read_is_never_taken_for_signed_out() {
        // first launch of 0.2: the 0.1.x account isn't confirmed yet (the
        // server is waking) and Credential Manager fails a read meanwhile
        let pc = Pc::new();
        pc.as_0_1_x_left_it(None);
        let s = pc.store(None);
        let mut index = s.open();
        let stray = pc.data.path().join("accounts").join("999");
        std::fs::create_dir_all(&stray).unwrap();
        pc.creds.fail_reads(true);
        let b = s.add(&mut index, &who("222", "saiyaan1013"), "token-b").unwrap();
        assert_eq!(b.target, "DiscVault/account/222", "not the 0.1.x sign-in's place");
        assert_eq!(index.accounts.len(), 2);
        assert_eq!(
            index.active.as_deref(),
            Some(UNCONFIRMED),
            "not switched away on a failed read"
        );
        let index = s.open();
        assert_eq!(index.active.as_deref(), Some(UNCONFIRMED));
        s.sweep(&index);
        assert!(stray.exists(), "not swept on a failed read");
        pc.creds.fail_reads(false);
        assert_eq!(pc.creds.read("DiscVault/session").as_deref(), Some("legacy-token"));
        assert_eq!(index.accounts[0].target, "DiscVault/session");
        // once reads work, a real orphan goes
        s.sweep(&index);
        assert!(!stray.exists());
    }

    #[test]
    fn a_list_from_its_backup_gets_back_the_accounts_added_since() {
        let pc = Pc::new();
        let (_, before) = two_accounts(&pc);
        // the last save added a third account; the backup is the list before it
        let s = pc.store(None);
        let mut index = s.open();
        s.add(&mut index, &who("333", "third"), "token-c").unwrap();
        std::fs::write(pc.data.path().join("accounts.json"), "not json").unwrap();

        let s = pc.store(None);
        let index = s.open();
        assert_eq!(index.accounts[..2], before.accounts[..]);
        let third = index.get("333").expect("brought back from its credential");
        assert_eq!(third.target, "DiscVault/account/333");
        assert_eq!(s.dir_of(third), pc.data.path().join("accounts").join("333"));
        assert_eq!(s.slot(third).read().as_deref(), Some("token-c"));
        assert_eq!(s.load().unwrap(), index, "and saved");
    }

    #[test]
    fn test_credentials_never_print_a_sign_in() {
        let creds = MemoryCredentials::default();
        creds.write("DiscVault/account/111", "token-secret").unwrap();
        let shown = format!("{creds:?}");
        assert!(shown.contains("DiscVault/account/111"), "{shown}");
        assert!(!shown.contains("token-secret"), "{shown}");
    }

    #[test]
    fn older_or_odd_lists_still_load() {
        let pc = Pc::new();
        let s = pc.store(None);
        std::fs::write(
            pc.data.path().join("accounts.json"),
            r#"{"accounts":[{"id":"222","target":"DiscVault/account/222","folder":"../../outside","later":1}],"active":"gone"}"#,
        )
        .unwrap();
        let index = s.open();
        assert_eq!(index.accounts[0].name, "");
        assert_eq!(
            index.active.as_deref(),
            Some("222"),
            "an active account that's gone falls back"
        );
        // a folder that would point outside is ignored
        assert_eq!(
            s.dir_of(&index.accounts[0]),
            pc.data.path().join("accounts").join("222")
        );
    }
}

/// The engine with two accounts against a fake DiscVault server and a fake
/// Discord: rein1013 (`111`, token-a) and saiyaan1013 (`222`, token-b). Each
/// owns a drive of its own; both see the shared drive `drv_s`, which
/// rein1013 owns.
#[cfg(test)]
mod engine_tests {
    use std::time::{Duration, Instant};

    use serde_json::{json, Value};
    use wiremock::{
        matchers::{header, method, path},
        Mock, MockServer, ResponseTemplate,
    };

    use super::*;
    use crate::platform::MemoryCredentials;

    struct Two {
        hub: Arc<Hub>,
        events: mpsc::Receiver<Out>,
        seen: Vec<Out>,
        server: MockServer,
        creds: Arc<MemoryCredentials>,
        data: tempfile::TempDir,
    }

    /// (token, user id, name, own drive, own file)
    const A: (&str, &str, &str, &str, &str) = ("token-a", "111", "rein1013", "drv_a", "fa");
    const B: (&str, &str, &str, &str, &str) = ("token-b", "222", "saiyaan1013", "drv_b", "fb");

    const PIECE: &[u8] = b"hello";

    fn file_json(id: &str, drive: &str, can_edit: bool) -> Value {
        json!({
            "manifest": {
                "version": 1, "fileId": id, "title": format!("{id}.txt"),
                "originalFilename": format!("{id}.txt"), "size": PIECE.len(), "mimeType": "text/plain",
                "chunkSize": vault_core::PIECE_SIZE, "totalChunks": 1, "fileSha256": "",
                "createdAt": "2026-12-16T10:00:00Z",
                "chunks": [{
                    "index": 0, "discordGuildId": "g", "discordChannelId": "1", "discordMessageId": "m1",
                    "attachmentName": format!("{id}.part0"),
                    "chunkSha256": vault_core::hash::sha256_hex(PIECE)
                }]
            },
            "postedBy": "bot", "canDelete": can_edit, "addedAt": "2026-12-16T10:00:00Z",
            "serverId": drive, "folder": "", "canEdit": can_edit
        })
    }

    fn drive_json(id: &str, name: &str, owner: bool) -> Value {
        json!({
            "id": id, "guildId": format!("g_{id}"), "name": name,
            "role": if owner { "owner" } else { "member" }, "canUpload": false, "memberCount": 2
        })
    }

    /// What the fake server answers one account: only with its own token.
    async fn answers(server: &MockServer, discord: &MockServer, who: (&str, &str, &str, &str, &str)) {
        let (token, id, name, drive, file) = who;
        let ok = |body: Value| ResponseTemplate::new(200).set_body_json(body);
        let bearer = format!("Bearer {token}");
        let get = |p: String| {
            Mock::given(method("GET"))
                .and(path(p))
                .and(header("authorization", bearer.as_str()))
        };
        let owner = id == A.1;
        get("/api/auth/me".into())
            .respond_with(ok(json!({
                "userId": id, "username": name, "avatarUrl": format!("https://cdn.example/{id}.png")
            })))
            .mount(server)
            .await;
        get("/api/v2/vault".into())
            .respond_with(ok(
                json!({"vault": null, "hasBotVault": false, "username": name, "vaults": []}),
            ))
            .mount(server)
            .await;
        get("/api/v2/files".into())
            .respond_with(ok(
                json!({"files": [file_json(file, drive, true), file_json("fs", "drv_s", owner)]}),
            ))
            .mount(server)
            .await;
        // the drives come last and take a moment, so a link can be opened before
        get("/api/v2/servers".into())
            .respond_with(
                ok(json!({"servers": [
                    drive_json(drive, &format!("{name}'s drive"), true),
                    drive_json("drv_s", "Shared", owner)
                ]}))
                .set_delay(Duration::from_millis(300)),
            )
            .mount(server)
            .await;
        get(format!("/api/v2/files/{file}/links"))
            .respond_with(ok(
                json!({"links": [{"index": 0, "url": format!("{}/pieces/{file}", discord.uri())}]}),
            ))
            .mount(server)
            .await;
        get(format!("/api/v2/servers/{drive}/members"))
            .respond_with(ok(json!({"members": [
                {"userId": id, "name": name, "role": "owner", "canUpload": false, "joinedAt": "2026-12-01"}
            ]})))
            .mount(server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/auth/logout"))
            .and(header("authorization", bearer.as_str()))
            .respond_with(ok(json!({"ok": true})))
            .mount(server)
            .await;
        // a piece takes a moment, so a switch can happen while it downloads
        Mock::given(method("GET"))
            .and(path(format!("/pieces/{file}")))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_bytes(PIECE)
                    .set_delay(Duration::from_millis(800)),
            )
            .mount(discord)
            .await;
    }

    /// `legacy`: the PC had 0.1.x signed in as rein1013 (its credential and
    /// cached library); else it starts with no accounts.
    async fn two(legacy: bool) -> (Two, MockServer) {
        let server = MockServer::start().await;
        let discord = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/health"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
            .mount(&server)
            .await;
        answers(&server, &discord, A).await;
        answers(&server, &discord, B).await;
        let creds = Arc::new(MemoryCredentials::default());
        let data = tempfile::tempdir().unwrap();
        if legacy {
            creds.write("DiscVault/session", A.0).unwrap();
            store::save_cache(
                data.path(),
                &store::Cache {
                    username: A.2.into(),
                    vault: None,
                    files: vec![],
                    servers: None,
                },
            )
            .unwrap();
        }
        let (out, events) = mpsc::channel();
        let hub = Hub::new(
            Arc::new(|| {}),
            out,
            AccountStore::new(data.path().to_owned(), None, creds.clone()),
            Arc::new(ApiClient::with_base(&server.uri(), Duration::from_secs(5))),
            Some(discord.uri()),
            2,
        );
        let t = Two {
            hub,
            events,
            seen: Vec::new(),
            server,
            creds,
            data,
        };
        (t, discord)
    }

    fn who(a: (&str, &str, &str, &str, &str)) -> Who {
        Who {
            id: a.1.into(),
            name: a.2.into(),
            avatar: None,
        }
    }

    async fn until(what: &str, ok: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !ok() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    impl Two {
        /// Both accounts signed in and their libraries read.
        async fn both_ready(&self) {
            until("both libraries", || {
                let all = self.hub.all();
                all.files.len() == 3 && all.drives.len() == 3
            })
            .await;
        }

        /// Takes in the events so far.
        fn drain(&mut self) {
            self.seen.extend(self.events.try_iter());
        }

        /// Waits for an event, taking in the ones before it.
        async fn until_event(&mut self, what: &str, ok: impl Fn(&Out) -> bool) {
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                self.drain();
                if self.seen.iter().any(&ok) {
                    return;
                }
                assert!(Instant::now() < deadline, "timed out waiting for {what}");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }

        async fn requests(&self, verb: &str, p: &str) -> Vec<wiremock::Request> {
            self.server
                .received_requests()
                .await
                .unwrap_or_default()
                .into_iter()
                .filter(|r| r.method.as_str() == verb && r.url.path() == p)
                .collect()
        }
    }

    fn token_of(r: &wiremock::Request) -> String {
        r.headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    }

    fn file_ids(files: &[FileRow]) -> Vec<&str> {
        files.iter().map(|f| f.id.as_str()).collect()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn each_account_sees_only_its_own_drives_and_files() {
        let (mut t, _discord) = two(true).await;
        t.hub.command(None, Cmd::Start).await;
        // the 0.1.x sign-in came along as the first account, and the server said who it is
        until("the 0.1.x account confirmed", || {
            t.hub.index().active.as_deref() == Some("111")
        })
        .await;
        t.hub.signed_in_as(Session::new(B.0.into()), who(B)).await;
        t.both_ready().await;

        let all = t.hub.all();
        let drives: Vec<(&str, &str, Vec<&str>)> = all
            .drives
            .iter()
            .map(|d| {
                (
                    d.drive.id.as_str(),
                    d.account.id.as_str(),
                    d.via_accounts.iter().map(String::as_str).collect(),
                )
            })
            .collect();
        assert_eq!(
            drives,
            vec![
                ("drv_a", "111", vec!["111"]),
                ("drv_s", "111", vec!["111", "222"]),
                ("drv_b", "222", vec!["222"]),
            ],
            "the shared drive once, under its owner"
        );
        let files: Vec<(&str, &str)> = all
            .files
            .iter()
            .map(|f| (f.file.id.as_str(), f.account.id.as_str()))
            .collect();
        assert_eq!(files, vec![("fa", "111"), ("fs", "111"), ("fb", "222")]);
        assert_eq!(all.drives[0].account.name, "rein1013");
        // the pictures come with each account's first read of who it is
        until("both pictures", || {
            t.hub.all().drives.iter().all(|d| d.account.avatar.is_some())
        })
        .await;
        assert_eq!(
            t.hub.all().drives[2].account.avatar.as_deref(),
            Some("https://cdn.example/222.png")
        );

        // every library each account was sent is its own
        t.drain();
        let mut lists = 0;
        for o in &t.seen {
            if let Out::Account {
                account,
                event: Event::Files(files),
            } = o
            {
                let ids = file_ids(files);
                match account.as_str() {
                    "0.1.x" | "111" => assert!(!ids.contains(&"fb"), "{ids:?} for rein1013"),
                    "222" => assert!(!ids.contains(&"fa"), "{ids:?} for saiyaan1013"),
                    other => panic!("an event for {other}"),
                }
                lists += 1;
            }
        }
        assert!(lists >= 2);
        // and each account's cache is in its own folder
        let a = store::load_cache(t.data.path()).unwrap();
        let b = store::load_cache(&t.data.path().join("accounts").join("222")).unwrap();
        assert_eq!(a.username, "rein1013");
        assert!(a.files.iter().all(|f| f.manifest.file_id != "fb"));
        assert_eq!(b.username, "saiyaan1013");
        assert!(b.files.iter().all(|f| f.manifest.file_id != "fa"));
        // one credential each; the 0.1.x one kept its name
        assert_eq!(
            t.creds.targets(),
            vec!["DiscVault/account/222".to_owned(), "DiscVault/session".to_owned()]
        );
        // every request went out with the token of the account it was for
        for r in t.requests("GET", "/api/v2/files").await {
            assert!(["Bearer token-a", "Bearer token-b"].contains(&token_of(&r).as_str()));
        }
        let rows = t.hub.rows();
        assert_eq!(rows.len(), 2);
        assert!(rows[0].active && rows[0].signed_in && rows[0].tag.id == "111");
        assert!(!rows[1].active && rows[1].signed_in && rows[1].tag.name == "saiyaan1013");

        // Open as: a drive as the other account, without switching
        t.hub
            .ask(AccountAsk::OpenLink {
                url: "discvault://open?account=saiyaan1013&drive=drv_s".into(),
            })
            .await;
        t.until_event("the drive opened as saiyaan1013", |o| {
            matches!(o, Out::Accounts(AccountsEvent::OpenDrive { account, drive })
                if account.id == "222" && drive == "drv_s")
        })
        .await;
        assert_eq!(t.hub.index().active.as_deref(), Some("111"));
        // a drive that account can't see, and an account that isn't here
        t.hub
            .ask(AccountAsk::OpenAs {
                account: "222".into(),
                drive: "drv_a".into(),
            })
            .await;
        t.hub
            .ask(AccountAsk::OpenAs {
                account: "nobody".into(),
                drive: "drv_a".into(),
            })
            .await;
        t.drain();
        let problems: Vec<&str> = t
            .seen
            .iter()
            .filter_map(|o| match o {
                Out::Accounts(AccountsEvent::Problem(p)) => Some(p.as_str()),
                _ => None,
            })
            .collect();
        assert!(
            problems
                .iter()
                .any(|p| p.contains("saiyaan1013 isn't a member of that drive")),
            "{problems:?}"
        );
        assert!(
            problems.iter().any(|p| p.starts_with("nobody isn't signed in")),
            "{problems:?}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_ended_0_1_x_sign_in_is_replaced_when_signing_in_again() {
        // the 3 who use 0.1.x today: the update adopts their sign-in, the
        // server says it had ended, and they sign in again from the welcome screen
        let (mut t, _discord) = two(false).await;
        t.creds.write("DiscVault/session", "token-ended").unwrap();
        store::save_cache(
            t.data.path(),
            &store::Cache {
                username: A.2.into(),
                vault: None,
                files: vec![],
                servers: None,
            },
        )
        .unwrap();
        Mock::given(header("authorization", "Bearer token-ended"))
            .respond_with(ResponseTemplate::new(401))
            .mount(&t.server)
            .await;
        t.hub.command(None, Cmd::Start).await;
        until("the ended sign-in forgotten", || {
            t.creds.read("DiscVault/session").is_none() && t.hub.rows().first().is_some_and(|r| !r.signed_in)
        })
        .await;
        assert_eq!(t.hub.index().active.as_deref(), Some(UNCONFIRMED));

        t.hub.signed_in_as(Session::new(A.0.into()), who(A)).await;
        t.drain();
        assert!(
            !t.seen
                .iter()
                .any(|o| matches!(o, Out::Accounts(AccountsEvent::Adding(Step::Failed(_))))),
            "not refused as \"already signed in here\": {:?}",
            t.seen
        );
        let index = t.hub.index();
        assert_eq!(index.accounts.len(), 1, "no stand-in left: {index:?}");
        let rec = &index.accounts[0];
        assert_eq!(rec.id, "111");
        assert_eq!(rec.target, "DiscVault/session", "the 0.1.x credential");
        assert!(rec.is_legacy(), "and the 0.1.x files");
        assert_eq!(index.active.as_deref(), Some("111"));
        assert_eq!(t.creds.targets(), vec!["DiscVault/session".to_owned()]);
        assert_eq!(t.creds.read("DiscVault/session").as_deref(), Some(A.0));
        assert!(t.seen.iter().any(|o| matches!(o,
            Out::Accounts(AccountsEvent::AccountConfirmed { from, to }) if from == UNCONFIRMED && to == "111")));
        // and it works: rein1013's library, read with the new sign-in, kept where 0.1.x keeps it
        until("rein1013's library", || t.hub.all().files.len() == 2).await;
        assert!(t.hub.rows()[0].signed_in);
        assert_eq!(store::load_cache(t.data.path()).unwrap().username, "rein1013");
        assert!(!t.data.path().join("accounts").join("111").exists());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_in_that_cant_be_read_keeps_its_unfinished_work() {
        let data = tempfile::tempdir().unwrap();
        let transfers = store::transfers_dir(data.path());
        std::fs::create_dir_all(&transfers).unwrap();
        let job = vault_core::upload::UploadJob {
            file_id: "f1".into(),
            path: data.path().join("big.bin"),
            title: "big.bin".into(),
            size: 10,
            modified_secs: 1,
            mime_type: "application/octet-stream".into(),
            piece_size: 10,
            total: 1,
            webhook_id: "w".into(),
            guild_id: "g".into(),
            channel_id: "c".into(),
            created_at: "2026-12-16T10:00:00Z".into(),
            done: std::collections::BTreeMap::new(),
            posted: None,
            owner: Some("111".into()),
            folder: String::new(),
        };
        std::fs::write(transfers.join("f1.json"), serde_json::to_string(&job).unwrap()).unwrap();
        let creds = Arc::new(MemoryCredentials::default());
        creds.write("DiscVault/session", A.0).unwrap();
        creds.fail_reads(true);
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        let sink: Sink = Box::new(move |e| {
            lock(&seen).push(e);
            true
        });
        let hands = Arc::new(Hands::for_account(
            sink,
            data.path().to_owned(),
            2,
            Arc::new(ApiClient::with_base("http://127.0.0.1:9", Duration::from_secs(1))),
            Some(SessionSlot::new(creds.clone(), "DiscVault/session")),
            None,
        ));
        hands.handle(Cmd::Start).await;
        assert!(transfers.join("f1.json").exists(), "its unfinished upload is kept");
        assert!(
            lock(&events)
                .iter()
                .any(|e| matches!(e, Event::Gate(Gate::Welcome(Step::Failed(m))) if m.contains("restart DiscVault"))),
            "{:?}",
            lock(&events)
        );
        creds.fail_reads(false);
        assert_eq!(creds.read("DiscVault/session").as_deref(), Some(A.0), "and its sign-in");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_row_two_accounts_have_goes_to_neither_unless_named() {
        let (mut t, _discord) = two(false).await;
        t.hub.command(None, Cmd::Start).await;
        t.hub.signed_in_as(Session::new(A.0.into()), who(A)).await;
        t.hub.signed_in_as(Session::new(B.0.into()), who(B)).await;
        t.both_ready().await;
        // both are downloading fs, the file in the drive they share
        for l in lock(&t.hub.live).values() {
            lock(&l.seen).rows.insert("down:fs".into());
        }
        let owners: Vec<String> = t.hub.owners_of_row("down:fs").into_iter().map(|(id, _)| id).collect();
        assert_eq!(owners, vec!["111".to_owned(), "222".to_owned()]);
        // Pause without its account: not guessed (it was the active account's)
        t.hub.command(None, Cmd::Pause("down:fs".into())).await;
        t.until_event(
            "refused without its account",
            |o| matches!(o, Out::Accounts(AccountsEvent::Problem(p)) if p.starts_with("More than one account")),
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn each_account_has_its_own_folder_batches() {
        use crate::folders::{Host, SIGNING_OUT};
        let (t, _discord) = two(false).await;
        t.hub.command(None, Cmd::Start).await;
        t.hub.signed_in_as(Session::new(A.0.into()), who(A)).await;
        t.hub.signed_in_as(Session::new(B.0.into()), who(B)).await;
        t.both_ready().await;
        let (a, b) = {
            let live = lock(&t.hub.live);
            (live["111"].clone(), live["222"].clone())
        };
        // each runs on its own sign-in, with its own progress files and delete list
        let (host_a, host_b) = (FolderHost(a.hands.clone()), FolderHost(b.hands.clone()));
        let (in_a, in_b) = (host_a.access().unwrap(), host_b.access().unwrap());
        assert!(in_a.session == Session::new(A.0.into()));
        assert!(in_b.session == Session::new(B.0.into()));
        assert_ne!(in_a.jobs_dir, in_b.jobs_dir);
        // one account signing out stops only its own batches
        a.hands.folder_batches.close();
        assert_eq!(host_a.access().err().as_deref(), Some(SIGNING_OUT));
        assert!(host_b.access().is_ok());
        assert!(!b.hands.folder_batches.is_closed());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn open_as_waits_for_the_drives_list() {
        let (mut t, _discord) = two(false).await;
        t.hub.command(None, Cmd::Start).await;
        // saiyaan1013 has just signed in: its drives aren't read yet
        t.hub.signed_in_as(Session::new(B.0.into()), who(B)).await;
        t.hub
            .ask(AccountAsk::OpenAs {
                account: "222".into(),
                drive: "drv_a".into(),
            })
            .await;
        t.drain();
        assert!(
            !t.seen
                .iter()
                .any(|o| matches!(o, Out::Accounts(AccountsEvent::OpenDrive { .. }))),
            "opened before its drives were read"
        );
        assert!(t.seen.iter().any(
            |o| matches!(o, Out::Accounts(AccountsEvent::Problem(p)) if p.contains("isn't a member of that drive"))
        ));
        t.hub
            .ask(AccountAsk::OpenAs {
                account: "222".into(),
                drive: "drv_s".into(),
            })
            .await;
        t.until_event("the shared drive opened", |o| {
            matches!(o, Out::Accounts(AccountsEvent::OpenDrive { account, drive })
                if account.id == "222" && drive == "drv_s")
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn switching_mid_transfer_keeps_the_transfer_on_its_account() {
        let (mut t, _discord) = two(false).await;
        t.hub.command(None, Cmd::Start).await;
        t.hub.signed_in_as(Session::new(A.0.into()), who(A)).await;
        t.hub.signed_in_as(Session::new(B.0.into()), who(B)).await;
        assert_eq!(t.hub.index().active.as_deref(), Some("111"), "the first account added");
        t.both_ready().await;

        let dest = t.data.path().join("downloads").join("fa.txt");
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        let hub = t.hub.clone();
        let to = dest.clone();
        let download = tokio::spawn(async move {
            hub.command(
                None,
                Cmd::Download {
                    id: "fa".into(),
                    dest: to,
                },
            )
            .await
        });
        // under way: its link was asked for, its piece takes a moment
        let deadline = Instant::now() + Duration::from_secs(30);
        while t.requests("GET", "/api/v2/files/fa/links").await.is_empty() {
            assert!(Instant::now() < deadline, "the download never started");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        t.hub
            .ask(AccountAsk::SwitchAccount {
                account: "saiyaan1013".into(),
            })
            .await;
        assert_eq!(t.hub.index().active.as_deref(), Some("222"));
        // its buttons still reach the account that started it
        let owners: Vec<String> = t.hub.owners_of_row("down:fa").into_iter().map(|(id, _)| id).collect();
        assert_eq!(owners, vec!["111".to_owned()]);

        download.await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), PIECE);
        t.until_event("the download done for rein1013", |o| {
            matches!(o, Out::Account { account, event: Event::TransferGone(row) }
                if account == "111" && row == "down:fa")
        })
        .await;
        for r in t.requests("GET", "/api/v2/files/fa/links").await {
            assert_eq!(token_of(&r), "Bearer token-a", "asked as the account that started it");
        }
        for o in &t.seen {
            if let Out::Account { account, event } = o {
                let about_it = match event {
                    Event::Transfer(row) => row.id == "down:fa",
                    Event::TransferGone(id) => id == "down:fa",
                    _ => false,
                };
                assert!(!about_it || account == "111", "{event:?} under {account}");
            }
        }
        // the unfinished-downloads list was rein1013's own
        assert!(!t
            .data
            .path()
            .join("accounts")
            .join("222")
            .join("downloads.json")
            .exists());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn signing_out_of_one_account_leaves_the_other_working() {
        let (mut t, _discord) = two(false).await;
        t.hub.command(None, Cmd::Start).await;
        t.hub.signed_in_as(Session::new(A.0.into()), who(A)).await;
        t.hub.signed_in_as(Session::new(B.0.into()), who(B)).await;
        t.both_ready().await;
        let b_dir = t.data.path().join("accounts").join("222");
        assert!(b_dir.join("library-cache.json").exists());
        t.hub.ask(AccountAsk::SwitchAccount { account: "222".into() }).await;

        t.hub
            .ask(AccountAsk::SignOutAccount {
                account: "saiyaan1013".into(),
            })
            .await;
        // only saiyaan1013's session ended on the server
        let ended: Vec<String> = t
            .requests("POST", "/api/auth/logout")
            .await
            .iter()
            .map(token_of)
            .collect();
        assert_eq!(ended, vec!["Bearer token-b".to_owned()]);
        assert_eq!(t.creds.targets(), vec!["DiscVault/account/111".to_owned()]);
        assert!(!b_dir.exists(), "its files went with it");
        let index = t.hub.index();
        assert_eq!(index.accounts.len(), 1);
        assert_eq!(index.active.as_deref(), Some("111"), "the one left is shown");
        assert_eq!(t.hub.all().files.len(), 2, "rein1013's files only");
        t.until_event(
            "signed out",
            |o| matches!(o, Out::Accounts(AccountsEvent::AccountSignedOut(id)) if id == "222"),
        )
        .await;

        // rein1013 carries on
        t.hub.command(None, Cmd::Members("drv_a".into())).await;
        t.until_event("rein1013's members", |o| {
            matches!(o, Out::Account { account, event: Event::Members { server, .. } }
                if account == "111" && server == "drv_a")
        })
        .await;
        let members = t.requests("GET", "/api/v2/servers/drv_a/members").await;
        assert_eq!(members.len(), 1);
        assert_eq!(token_of(&members[0]), "Bearer token-a");
        // and the one signed out can't be asked for anything
        t.hub.command(Some("222".into()), Cmd::Members("drv_b".into())).await;
        t.until_event(
            "a problem",
            |o| matches!(o, Out::Accounts(AccountsEvent::Problem(p)) if p.starts_with("222 isn't signed in")),
        )
        .await;
    }

    #[test]
    fn open_links_are_read_strictly() {
        let open = |a: &str, d: &str| {
            Some(Link::Open {
                account: a.into(),
                drive: d.into(),
            })
        };
        assert_eq!(
            parse_link("discvault://open?account=111&drive=drv_1"),
            open("111", "drv_1")
        );
        assert_eq!(
            parse_link(" DiscVault://open/?drive=drv_1&account=rein1013 "),
            open("rein1013", "drv_1")
        );
        assert_eq!(
            parse_link("discvault:open?account=a%2Eb&drive=d&x=1#top"),
            open("a.b", "d")
        );
        for bad in [
            "",
            "discvault://open",
            "discvault://open?account=111",
            "discvault://join/abc?account=111&drive=d",
            "https://open?account=111&drive=d",
            "discvault://open?account=../x&drive=d",
            "discvault://open?account=a%2Fb&drive=d",
            "discvault://open?account=a&drive=%zz",
        ] {
            assert_eq!(parse_link(bad), None, "{bad}");
        }
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            link_from_args(&args(&["DiscVault.exe", "discvault://open?account=222&drive=drv_s"])),
            open("222", "drv_s")
        );
        assert_eq!(
            link_from_args(&args(&[
                "DiscVault.exe",
                "--open-as",
                "saiyaan1013",
                "--drive",
                "drv_s"
            ])),
            open("saiyaan1013", "drv_s")
        );
        assert_eq!(link_from_args(&args(&["DiscVault.exe", "--open-as", "x"])), None);
        assert_eq!(link_from_args(&args(&["DiscVault.exe", "--hidden"])), None);
    }

    fn tile(id: &str, owner: bool, implicit: bool) -> ServerTile {
        ServerTile {
            implicit,
            ..ServerTile::new(id, id, owner, false, 2)
        }
    }

    fn tag(id: &str) -> AccountTag {
        AccountTag {
            id: id.into(),
            name: format!("user{id}"),
            avatar: None,
        }
    }

    #[test]
    fn all_accounts_lists_shared_things_once() {
        let mine = |id: &str, drive: &str, edit: bool| {
            let mut f = FileRow::new(id, id, 1, "1 Dec 2026");
            f.server = drive.into();
            f.can_edit = edit;
            f.can_delete = edit;
            f
        };
        let all = merge(vec![
            Part {
                account: tag("1"),
                drives: vec![tile("s", false, false), tile("", true, true)],
                files: vec![mine("x", "s", false), mine("old", "", true)],
            },
            Part {
                account: tag("2"),
                drives: vec![tile("s", true, false), tile("", true, true)],
                files: vec![mine("x", "s", true), mine("old", "", true)],
            },
        ]);
        // the shared drive and its file once, under the account that may do more
        assert_eq!(all.drives.len(), 3);
        assert_eq!(all.drives[0].drive.id, "s");
        assert_eq!(all.drives[0].account.id, "2");
        assert!(all.drives[0].drive.owner);
        assert_eq!(all.drives[0].via_accounts, vec!["1", "2"]);
        assert_eq!(all.files[0].file.id, "x");
        assert_eq!(all.files[0].account.id, "2");
        assert_eq!(all.files[0].via_accounts, vec!["1", "2"]);
        // each account's own "Other files" stays its own, even with the same file id
        assert_eq!(all.drives[1].account.id, "1");
        assert_eq!(all.drives[2].account.id, "2");
        assert_eq!(all.files.len(), 3);
        assert_eq!(all.files[1].account.id, "1");
        assert_eq!(all.files[2].account.id, "2");
        // tagged for a webview
        let v = serde_json::to_value(&all.files[0]).unwrap();
        assert_eq!(v["id"], "x");
        assert_eq!(v["account"]["name"], "user2");
        assert_eq!(v["viaAccounts"], json!(["1", "2"]));
    }
}
