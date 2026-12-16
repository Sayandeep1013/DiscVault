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

use std::{
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use serde::{Deserialize, Serialize};

use crate::{
    platform::{self, CredentialStore, SessionSlot},
    store,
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
