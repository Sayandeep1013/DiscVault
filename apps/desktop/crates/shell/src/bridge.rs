//! The one event channel (ARCHITECTURE §2.3): the engine's events go to every
//! subscribed webview through a Tauri `ipc::Channel`, in order, with transfer
//! progress coalesced to about 10 messages a second. A snapshot of everything
//! shown so far is kept, so a webview that subscribes later (the window was
//! destroyed in the tray and opened again) starts where the last one was.
//!
//! Every signed-in account runs at once (`accounts::Engine`), so the
//! [`Router`] keeps what each account last said and shows the active one's:
//! a switch sends the new account's gate, library and drives. Transfers and
//! folder batches of every account go out, tagged with their account.

use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        mpsc::{Receiver, RecvTimeoutError},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use discvault_engine::{
    accounts::Out,
    model::{Account, AccountRow, AccountsEvent, BatchState, FileRow, Gate, ServerTile, Status, Step, TransferState},
    wire::{Coalescer, DriveEvent, Snapshot, PROGRESS_EVERY},
    worker::Event,
};
use serde::Serialize;
use tauri::ipc::Channel;

/// How long the bridge sleeps when nothing waits to go out: no timers tick
/// while the app is idle.
const IDLE_WAIT: Duration = Duration::from_secs(3600);

#[derive(Default)]
pub struct Bridge {
    inner: Mutex<Inner>,
    router: Mutex<Router>,
}

#[derive(Default)]
struct Inner {
    snapshot: Snapshot,
    /// One channel per webview label; a new subscribe from the same webview
    /// (a reload) replaces its old one.
    channels: Vec<(String, Channel<DriveEvent>)>,
}

impl Bridge {
    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Sends the snapshot, then every event after it. Both happen under one
    /// lock, so nothing published in between is missed.
    pub fn subscribe(&self, webview: &str, channel: Channel<DriveEvent>) -> bool {
        let mut inner = self.inner();
        let first = DriveEvent::Snapshot(Box::new(inner.snapshot.clone()));
        if channel.send(first).is_err() {
            return false;
        }
        inner.channels.retain(|(label, _)| label != webview);
        inner.channels.push((webview.to_owned(), channel));
        true
    }

    /// The webview went away (destroyed for the tray, or closed).
    pub fn forget(&self, webview: &str) {
        self.inner().channels.retain(|(label, _)| label != webview);
    }

    /// Sends the event to every webview, unless it changes nothing shown
    /// (then `false`, and nothing is sent).
    pub fn publish(&self, e: &DriveEvent) -> bool {
        let mut inner = self.inner();
        if !inner.snapshot.apply(e) {
            return false;
        }
        // a channel whose webview is gone fails to send: drop it
        inner.channels.retain(|(_, ch)| ch.send(e.clone()).is_ok());
        true
    }

    pub fn files(&self) -> Vec<FileRow> {
        self.inner().snapshot.files.clone()
    }

    /// Whether any upload or download is moving, of any account (the tray
    /// tooltip, keep-awake).
    pub fn busy(&self) -> bool {
        let inner = self.inner();
        !inner.snapshot.transfers.is_empty()
            || inner.snapshot.batches.iter().any(|b| {
                matches!(
                    b.batch.state,
                    BatchState::Listing | BatchState::Planning | BatchState::Running
                )
            })
    }

    /// Every account's drives and files as each last read them (All accounts).
    pub fn catalogues(&self) -> Vec<Catalogue> {
        self.router.lock().unwrap_or_else(|e| e.into_inner()).catalogues()
    }

    fn route(&self, o: Out) -> Vec<DriveEvent> {
        self.router.lock().unwrap_or_else(|e| e.into_inner()).route(o)
    }
}

/// What one account last said, for the window when it is shown.
#[derive(Default)]
struct View {
    gate: Gate,
    account: Option<Account>,
    files: Vec<FileRow>,
    servers: Vec<ServerTile>,
    status: Status,
}

/// One account's drives and files, for the All accounts view (the page merges
/// them with `mergeAccounts`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalogue {
    pub account: AccountRow,
    pub drives: Vec<ServerTile>,
    pub files: Vec<FileRow>,
}

/// Turns the accounts engine's tagged events into what the window shows.
#[derive(Default)]
pub struct Router {
    views: HashMap<String, View>,
    rows: Vec<AccountRow>,
    active: Option<String>,
    /// Add account's progress: the welcome screen's while no account is shown.
    adding: Step,
}

impl Router {
    pub fn route(&mut self, o: Out) -> Vec<DriveEvent> {
        match o {
            Out::Account { account, event } => self.account_event(account, event),
            // the app's own: updates, and notes about them
            Out::App(e @ (Event::Update(_) | Event::Status(_))) => DriveEvent::from_engine("", e).into_iter().collect(),
            Out::App(_) => Vec::new(),
            Out::Accounts(e) => self.accounts_event(e),
        }
    }

    fn account_event(&mut self, account: String, event: Event) -> Vec<DriveEvent> {
        // every account's, tagged
        if matches!(
            event,
            Event::Transfer(_) | Event::TransferGone(_) | Event::Folder(_) | Event::Update(_)
        ) {
            return DriveEvent::from_engine(&account, event).into_iter().collect();
        }
        let shown = self.active.as_deref() == Some(account.as_str());
        let view = self.views.entry(account.clone()).or_default();
        match &event {
            Event::Gate(g) => view.gate = g.clone(),
            Event::Account(a) => view.account = a.clone(),
            Event::Files(f) => view.files = f.clone(),
            Event::Servers(s) => view.servers = s.clone(),
            Event::Status(s) => view.status = s.clone(),
            _ => return Vec::new(),
        }
        if shown {
            DriveEvent::from_engine(&account, event).into_iter().collect()
        } else {
            Vec::new()
        }
    }

    fn accounts_event(&mut self, e: AccountsEvent) -> Vec<DriveEvent> {
        match e {
            AccountsEvent::Accounts(rows) => {
                let active = rows.iter().find(|r| r.active).map(|r| r.tag.id.clone());
                self.rows = rows.clone();
                let mut out = vec![DriveEvent::Accounts(rows)];
                if active != self.active {
                    self.active = active;
                    out.extend(self.shown());
                }
                out
            }
            AccountsEvent::Adding(step) => {
                self.adding = step.clone();
                let mut out = vec![DriveEvent::Adding(step.clone())];
                if self.active.is_none() {
                    out.push(DriveEvent::Gate(Gate::Welcome(step)));
                }
                out
            }
            AccountsEvent::AccountAdded(tag) => vec![DriveEvent::AccountAdded(tag)],
            AccountsEvent::AccountConfirmed { from, to } => {
                if let Some(v) = self.views.remove(&from) {
                    self.views.insert(to.clone(), v);
                }
                if self.active.as_deref() == Some(from.as_str()) {
                    self.active = Some(to.clone());
                }
                vec![DriveEvent::AccountConfirmed { from, to }]
            }
            AccountsEvent::AccountSignedOut(id) => {
                self.views.remove(&id);
                vec![DriveEvent::AccountSignedOut(id)]
            }
            AccountsEvent::Problem(p) => vec![DriveEvent::Status(Status::Problem(p))],
            // links and Open as come with the screens; All accounts is asked for
            AccountsEvent::AllAccounts(_) | AccountsEvent::OpenDrive { .. } => Vec::new(),
        }
    }

    /// The active account's view, whole (after a switch); with none, the
    /// welcome screen.
    fn shown(&self) -> Vec<DriveEvent> {
        match self.active.as_ref().and_then(|id| self.views.get(id)) {
            Some(v) => vec![
                DriveEvent::Gate(v.gate.clone()),
                DriveEvent::Account(v.account.clone()),
                DriveEvent::Files(v.files.clone()),
                DriveEvent::Servers(v.servers.clone()),
                DriveEvent::Status(v.status.clone()),
            ],
            None => vec![
                DriveEvent::Gate(match &self.active {
                    // signed in, its worker not heard from yet
                    Some(_) => Gate::default(),
                    None => Gate::Welcome(self.adding.clone()),
                }),
                DriveEvent::Account(None),
                DriveEvent::Files(Vec::new()),
                DriveEvent::Servers(Vec::new()),
                DriveEvent::Status(Status::Quiet),
            ],
        }
    }

    pub fn catalogues(&self) -> Vec<Catalogue> {
        self.rows
            .iter()
            .map(|row| {
                let v = self.views.get(&row.tag.id);
                Catalogue {
                    account: row.clone(),
                    drives: v.map(|v| v.servers.clone()).unwrap_or_default(),
                    files: v.map(|v| v.files.clone()).unwrap_or_default(),
                }
            })
            .collect()
    }
}

/// Reads the engine's events on a thread of its own for the life of the app.
/// The thread keeps the engine (and so its runtime, which also runs Tauri's
/// tasks) alive. `on_events` sees each batch after the windows got it. With
/// `log`, a line a minute goes there while events flow: how many of each, so
/// an app that should be idle shows what keeps it busy.
pub fn spawn(
    events: Receiver<Out>,
    engine: Arc<crate::EngineCell>,
    bridge: Arc<Bridge>,
    log: Option<PathBuf>,
    mut on_events: impl FnMut(&[DriveEvent]) + Send + 'static,
) {
    let run = move || {
        let _engine = engine;
        let mut coalescer = Coalescer::new(PROGRESS_EVERY);
        let mut tally = Tally::default();
        loop {
            // Blocks until an event, or until coalesced progress or the
            // tally's line is due; with neither waiting, an hour.
            let due = [coalescer.due(), tally.due()].into_iter().flatten().min();
            let wait = due.map_or(IDLE_WAIT, |at| at.saturating_duration_since(Instant::now()));
            let out = match events.recv_timeout(wait) {
                Ok(o) => {
                    let now = Instant::now();
                    bridge
                        .route(o)
                        .into_iter()
                        .flat_map(|e| coalescer.push(e, now))
                        .collect()
                }
                Err(RecvTimeoutError::Timeout) => coalescer.flush(Instant::now()),
                Err(RecvTimeoutError::Disconnected) => {
                    // only if the engine's runtime ended: the app can't work on
                    tracing::error!("the engine stopped: its events ended");
                    return;
                }
            };
            let sent: Vec<DriveEvent> = out.into_iter().filter(|e| bridge.publish(e)).collect();
            tally.count(&sent);
            if let Some(path) = &log {
                tally.write_if_due(path);
            }
            if !sent.is_empty() {
                on_events(&sent);
            }
        }
    };
    if let Err(e) = std::thread::Builder::new().name("bridge".into()).spawn(run) {
        tracing::error!("couldn't start the event bridge: {e}");
    }
}

/// Events sent per minute, by kind (and transfer id and state), for `log`.
#[derive(Default)]
struct Tally {
    since: Option<Instant>,
    counts: BTreeMap<String, u32>,
}

impl Tally {
    const EVERY: Duration = Duration::from_secs(60);

    fn count(&mut self, sent: &[DriveEvent]) {
        for e in sent {
            let key = match e {
                DriveEvent::Snapshot(_) => "snapshot".to_owned(),
                DriveEvent::Gate(g) => format!("gate {g:?}"),
                DriveEvent::Account(_) => "account".to_owned(),
                DriveEvent::Files(f) => format!("files ({})", f.len()),
                DriveEvent::Transfer(t) => format!("transfer {} {}", t.row.id, state_name(&t.row.state)),
                DriveEvent::TransferGone { id, .. } => format!("transferGone {id}"),
                DriveEvent::Status(s) => format!("status {s:?}"),
                DriveEvent::Servers(s) => format!("servers ({})", s.len()),
                DriveEvent::Update(u) => format!("update {u:?}"),
                DriveEvent::Accounts(a) => format!("accounts ({})", a.len()),
                DriveEvent::Adding(s) => format!("adding {s:?}"),
                DriveEvent::AccountAdded(_) => "accountAdded".to_owned(),
                DriveEvent::AccountConfirmed { .. } => "accountConfirmed".to_owned(),
                DriveEvent::AccountSignedOut(_) => "accountSignedOut".to_owned(),
                DriveEvent::Batch(b) => format!("batch {} {:?}", b.batch.id, b.batch.state),
            };
            *self.counts.entry(key).or_default() += 1;
            self.since.get_or_insert_with(Instant::now);
        }
    }

    fn due(&self) -> Option<Instant> {
        self.since.map(|t| t + Self::EVERY)
    }

    fn write_if_due(&mut self, path: &Path) {
        let Some(since) = self.since else { return };
        if since.elapsed() < Self::EVERY {
            return;
        }
        let parts: Vec<String> = self.counts.iter().map(|(k, n)| format!("{k} x{n}")).collect();
        let line = format!(
            "{} events in the last {}s: {}\n",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_secs()),
            since.elapsed().as_secs(),
            parts.join("; ")
        );
        append_capped(path, &line);
        *self = Self::default();
    }
}

fn state_name(s: &TransferState) -> &'static str {
    match s {
        TransferState::Running { .. } => "running",
        TransferState::Paused { .. } => "paused",
        TransferState::Failed { .. } => "failed",
        TransferState::Stopped { .. } => "stopped",
        TransferState::Removing { .. } => "removing",
        TransferState::RemoveFailed { .. } => "removeFailed",
    }
}

/// Appends a line; past 1 MB the file starts again (diagnostics, not history).
pub fn append_capped(path: &Path, line: &str) {
    use std::io::Write;
    if std::fs::metadata(path).is_ok_and(|m| m.len() > 1024 * 1024) {
        let _ = std::fs::remove_file(path);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = f.write_all(line.as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use discvault_engine::model::{AccountTag, Direction, TransferRow};

    use super::*;

    fn row(id: &str, active: bool) -> AccountRow {
        AccountRow {
            tag: AccountTag {
                id: id.into(),
                name: format!("user{id}"),
                avatar: None,
            },
            active,
            signed_in: true,
        }
    }

    fn file(id: &str) -> FileRow {
        FileRow::new(id, "a.bin", 1, "")
    }

    fn of(account: &str, event: Event) -> Out {
        Out::Account {
            account: account.into(),
            event,
        }
    }

    fn accounts(rows: Vec<AccountRow>) -> Out {
        Out::Accounts(AccountsEvent::Accounts(rows))
    }

    /// Both accounts run at once; the window shows the active one's library,
    /// and a switch sends the other's, which the engine doesn't send again.
    #[test]
    fn the_window_shows_the_active_accounts_library() {
        let mut r = Router::default();
        r.route(accounts(vec![row("111", true), row("222", false)]));
        let a = r.route(of("111", Event::Files(vec![file("f1")])));
        assert_eq!(a, vec![DriveEvent::Files(vec![file("f1")])]);
        let b = r.route(of("222", Event::Files(vec![file("f2")])));
        assert!(b.is_empty(), "the other account's library isn't shown: {b:?}");

        let switched = r.route(accounts(vec![row("111", false), row("222", true)]));
        assert!(switched.contains(&DriveEvent::Files(vec![file("f2")])), "{switched:?}");
        assert!(matches!(switched[0], DriveEvent::Accounts(_)));
        // the same list again changes nothing shown
        assert_eq!(r.route(accounts(vec![row("111", false), row("222", true)])).len(), 1);
    }

    #[test]
    fn transfers_of_every_account_go_out_tagged() {
        let mut r = Router::default();
        r.route(accounts(vec![row("111", true), row("222", false)]));
        let t = TransferRow {
            id: "down:f".into(),
            name: "f.bin".into(),
            size: 10,
            direction: Direction::Down,
            state: TransferState::Running {
                done: 1,
                bytes_per_sec: 0,
            },
        };
        let out = r.route(of("222", Event::Transfer(t)));
        match out.as_slice() {
            [DriveEvent::Transfer(t)] => assert_eq!(t.account, "222"),
            other => panic!("{other:?}"),
        }
        let gone = r.route(of("222", Event::TransferGone("down:f".into())));
        assert_eq!(
            gone,
            vec![DriveEvent::TransferGone {
                account: "222".into(),
                id: "down:f".into()
            }]
        );
    }

    /// With no account, Add account's progress is the welcome screen's.
    #[test]
    fn signing_in_the_first_account_shows_on_the_welcome_screen() {
        let mut r = Router::default();
        r.route(accounts(Vec::new()));
        let out = r.route(Out::Accounts(AccountsEvent::Adding(Step::WaitingForBrowser)));
        assert!(
            out.contains(&DriveEvent::Gate(Gate::Welcome(Step::WaitingForBrowser))),
            "{out:?}"
        );
        // once an account is shown, it's only news for the switcher
        r.route(accounts(vec![row("111", true)]));
        let out = r.route(Out::Accounts(AccountsEvent::Adding(Step::Waking)));
        assert_eq!(out, vec![DriveEvent::Adding(Step::Waking)]);
    }

    #[test]
    fn the_0_1_x_account_keeps_its_view_when_confirmed() {
        let mut r = Router::default();
        r.route(accounts(vec![row("0.1.x", true)]));
        r.route(of("0.1.x", Event::Files(vec![file("f1")])));
        r.route(Out::Accounts(AccountsEvent::AccountConfirmed {
            from: "0.1.x".into(),
            to: "111".into(),
        }));
        // the list comes again with the real id: nothing to send again
        let out = r.route(accounts(vec![row("111", true)]));
        assert_eq!(out.len(), 1, "{out:?}");
        assert_eq!(r.catalogues()[0].files, vec![file("f1")]);
    }

    #[test]
    fn an_accounts_problem_is_the_status_line() {
        let mut r = Router::default();
        let out = r.route(Out::Accounts(AccountsEvent::Problem("Nope".into())));
        assert_eq!(out, vec![DriveEvent::Status(Status::Problem("Nope".into()))]);
    }

    #[test]
    fn catalogues_follow_each_account() {
        let mut r = Router::default();
        r.route(accounts(vec![row("111", true), row("222", false)]));
        r.route(of("222", Event::Files(vec![file("f2")])));
        let c = r.catalogues();
        assert_eq!(c.len(), 2);
        assert!(c[0].files.is_empty());
        assert_eq!(c[1].files, vec![file("f2")]);
        r.route(Out::Accounts(AccountsEvent::AccountSignedOut("222".into())));
        r.route(accounts(vec![row("111", true)]));
        assert_eq!(r.catalogues().len(), 1);
    }
}
