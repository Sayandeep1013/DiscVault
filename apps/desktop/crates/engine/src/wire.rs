//! What a webview gets from the engine (ARCHITECTURE §2.3): the worker's
//! events as one tagged `DriveEvent`, a `Snapshot` for a window that opens
//! later, and the coalescing that keeps transfer progress to about 10
//! messages a second. Nothing here knows about Tauri; the shell only carries
//! these values over its channel.

use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

use serde::Serialize;

use crate::{
    model::{Account, AppUpdate, FileRow, Gate, ServerTile, Status, TransferRow, TransferState},
    worker::Event,
};

/// Progress for a running transfer goes out at most this often (≤ 10 Hz).
pub const PROGRESS_EVERY: Duration = Duration::from_millis(100);

/// One push to the webview. JSON: `{ "event": "files", "data": [ … ] }`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum DriveEvent {
    /// Sent first to each new subscriber: everything known so far, so a
    /// window opened again from the tray starts where the last one was.
    Snapshot(Box<Snapshot>),
    Gate(Gate),
    Account(Option<Account>),
    Files(Vec<FileRow>),
    /// A transfer started or changed (progress is coalesced).
    Transfer(TransferRow),
    /// A transfer finished, or was cancelled and cleaned up.
    TransferGone(String),
    Status(Status),
    /// The drives (DiscVault servers) this account sees.
    Servers(Vec<ServerTile>),
    /// A newer DiscVault: checking, downloading, ready to restart.
    Update(AppUpdate),
}

impl DriveEvent {
    /// The engine events the desktop app shows. Members and invites come
    /// with their screens (T2).
    pub fn from_engine(e: Event) -> Option<Self> {
        Some(match e {
            Event::Gate(g) => Self::Gate(g),
            Event::Account(a) => Self::Account(a),
            Event::Files(f) => Self::Files(f),
            Event::Transfer(t) => Self::Transfer(t),
            Event::TransferGone(id) => Self::TransferGone(id),
            Event::Status(s) => Self::Status(s),
            Event::Servers(s) => Self::Servers(s),
            Event::Update(u) => Self::Update(u),
            _ => return None,
        })
    }
}

/// Everything a window shows, kept up to date by the shell from the events.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub gate: Gate,
    pub account: Option<Account>,
    pub files: Vec<FileRow>,
    pub transfers: Vec<TransferRow>,
    pub status: Status,
    pub servers: Vec<ServerTile>,
    pub update: AppUpdate,
}

impl Snapshot {
    /// Takes in the event; `false` when it changes nothing shown, so the
    /// shell needn't send it (an idle app sends nothing: ARCHITECTURE 5.2).
    pub fn apply(&mut self, e: &DriveEvent) -> bool {
        fn set<T: PartialEq + Clone>(slot: &mut T, to: &T) -> bool {
            if slot == to {
                return false;
            }
            *slot = to.clone();
            true
        }
        match e {
            DriveEvent::Snapshot(s) => {
                *self = (**s).clone();
                true
            }
            DriveEvent::Gate(g) => set(&mut self.gate, g),
            DriveEvent::Account(a) => set(&mut self.account, a),
            DriveEvent::Files(f) => set(&mut self.files, f),
            DriveEvent::Transfer(t) => match self.transfers.iter_mut().find(|r| r.id == t.id) {
                Some(row) => set(row, t),
                None => {
                    self.transfers.push(t.clone());
                    true
                }
            },
            DriveEvent::TransferGone(id) => {
                let before = self.transfers.len();
                self.transfers.retain(|r| &r.id != id);
                self.transfers.len() != before
            }
            DriveEvent::Status(s) => set(&mut self.status, s),
            DriveEvent::Servers(s) => set(&mut self.servers, s),
            DriveEvent::Update(u) => set(&mut self.update, u),
        }
    }
}

/// What `list` answers: the library as last read.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub files: Vec<FileRow>,
}

/// A command's failure, as the webview gets it: a stable `code` the UI may
/// map to its own words, and the engine's sentence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CmdError {
    pub code: String,
    pub message: String,
}

impl CmdError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
        }
    }
}

/// Keeps only the newest progress per transfer and lets it out at most every
/// `every`. A transfer's first row (its start), its end and every other event
/// go out at once, after any progress still waiting, so order is kept.
pub struct Coalescer {
    every: Duration,
    /// When progress last went out.
    last: Option<Instant>,
    /// The newest progress per transfer not yet sent, in first-seen order.
    pending: Vec<TransferRow>,
    /// Transfers whose first row went out.
    shown: HashSet<String>,
}

impl Coalescer {
    pub fn new(every: Duration) -> Self {
        Self {
            every,
            last: None,
            pending: Vec::new(),
            shown: HashSet::new(),
        }
    }

    /// What to send now for this event (often nothing, for progress).
    pub fn push(&mut self, e: DriveEvent, now: Instant) -> Vec<DriveEvent> {
        match e {
            DriveEvent::Transfer(row) if is_progress(&row.state) && self.shown.contains(&row.id) => {
                match self.pending.iter_mut().find(|p| p.id == row.id) {
                    Some(p) => *p = row,
                    None => self.pending.push(row),
                }
                if self.last.is_none_or(|t| now.duration_since(t) >= self.every) {
                    self.flush(now)
                } else {
                    Vec::new()
                }
            }
            other => {
                match &other {
                    DriveEvent::Transfer(row) => {
                        self.pending.retain(|p| p.id != row.id);
                        self.shown.insert(row.id.clone());
                    }
                    DriveEvent::TransferGone(id) => {
                        // its last progress is stale now
                        self.pending.retain(|p| &p.id != id);
                        self.shown.remove(id);
                    }
                    _ => {}
                }
                let mut out = self.flush(now);
                out.push(other);
                out
            }
        }
    }

    /// When the progress waiting should go out; `None`: nothing waits.
    pub fn due(&self) -> Option<Instant> {
        if self.pending.is_empty() {
            return None;
        }
        self.last.map(|t| t + self.every)
    }

    /// The progress waiting, now.
    pub fn flush(&mut self, now: Instant) -> Vec<DriveEvent> {
        if self.pending.is_empty() {
            return Vec::new();
        }
        self.last = Some(now);
        self.pending.drain(..).map(DriveEvent::Transfer).collect()
    }
}

/// Rows that change many times a second while a transfer moves.
fn is_progress(state: &TransferState) -> bool {
    matches!(state, TransferState::Running { .. } | TransferState::Removing { .. })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Direction;

    fn running(id: &str, done: u64) -> DriveEvent {
        DriveEvent::Transfer(TransferRow {
            id: id.into(),
            name: format!("{id}.bin"),
            size: 1_000_000,
            direction: Direction::Up,
            state: TransferState::Running { done, bytes_per_sec: 0 },
        })
    }

    #[test]
    fn progress_goes_out_at_most_ten_times_a_second() {
        let mut c = Coalescer::new(PROGRESS_EVERY);
        let t0 = Instant::now();
        let mut sent = c.push(running("up:a", 0), t0);
        assert_eq!(sent.len(), 1, "the start goes out at once");
        // 1000 updates over one second
        for i in 1..=1000u64 {
            let now = t0 + Duration::from_millis(i);
            if c.due().is_some_and(|d| d <= now) {
                sent.extend(c.flush(now));
            }
            sent.extend(c.push(running("up:a", i), now));
        }
        sent.extend(c.flush(t0 + Duration::from_millis(1100)));
        // the start, then about ten a second, then the last one
        assert!(sent.len() <= 12, "{} messages in a second", sent.len());
        assert_eq!(sent.last(), Some(&running("up:a", 1000)), "the newest progress wins");
    }

    #[test]
    fn an_ended_transfer_drops_its_waiting_progress() {
        let mut c = Coalescer::new(PROGRESS_EVERY);
        let t0 = Instant::now();
        c.push(running("up:a", 0), t0);
        c.push(running("up:a", 5), t0 + Duration::from_millis(1));
        assert!(c.push(running("up:a", 6), t0 + Duration::from_millis(2)).is_empty());
        let sent = c.push(DriveEvent::TransferGone("up:a".into()), t0 + Duration::from_millis(3));
        assert_eq!(sent, vec![DriveEvent::TransferGone("up:a".into())]);
        assert_eq!(c.due(), None);
        // started again later: its first row goes out at once
        assert_eq!(c.push(running("up:a", 0), t0 + Duration::from_millis(4)).len(), 1);
    }

    #[test]
    fn other_events_go_out_at_once_after_the_progress_waiting() {
        let mut c = Coalescer::new(PROGRESS_EVERY);
        let t0 = Instant::now();
        c.push(running("up:a", 0), t0);
        c.push(running("up:a", 1), t0 + Duration::from_millis(1));
        c.push(running("up:a", 2), t0 + Duration::from_millis(2));
        let note = DriveEvent::Status(Status::Note("Uploaded b.".into()));
        let sent = c.push(note.clone(), t0 + Duration::from_millis(3));
        assert_eq!(sent, vec![running("up:a", 2), note]);
    }

    #[test]
    fn the_snapshot_follows_the_events() {
        let mut s = Snapshot::default();
        s.apply(&DriveEvent::Gate(Gate::Ready));
        s.apply(&running("up:a", 1));
        s.apply(&running("up:a", 2));
        s.apply(&running("up:b", 0));
        assert_eq!(s.transfers.len(), 2);
        s.apply(&DriveEvent::TransferGone("up:a".into()));
        assert_eq!(s.transfers.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["up:b"]);
        assert_eq!(s.gate, Gate::Ready);
        let json = serde_json::to_string(&DriveEvent::TransferGone("up:b".into())).unwrap();
        assert_eq!(json, r#"{"event":"transferGone","data":"up:b"}"#);
    }

    /// The shell sends only what changes something, so an engine repeating
    /// itself (the same row, the same status) costs the webview nothing.
    #[test]
    fn repeats_change_nothing() {
        let mut s = Snapshot::default();
        assert!(s.apply(&running("up:a", 1)));
        assert!(!s.apply(&running("up:a", 1)));
        assert!(s.apply(&running("up:a", 2)));
        assert!(s.apply(&DriveEvent::Status(Status::Updating)));
        assert!(!s.apply(&DriveEvent::Status(Status::Updating)));
        assert!(!s.apply(&DriveEvent::Gate(Gate::default())));
        assert!(s.apply(&DriveEvent::TransferGone("up:a".into())));
        assert!(!s.apply(&DriveEvent::TransferGone("up:a".into())));
        assert!(!s.apply(&DriveEvent::Files(Vec::new())));
    }
}
