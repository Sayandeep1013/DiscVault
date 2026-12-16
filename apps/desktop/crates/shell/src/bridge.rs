//! The one event channel (ARCHITECTURE §2.3): the engine's events go to every
//! subscribed webview through a Tauri `ipc::Channel`, in order, with transfer
//! progress coalesced to about 10 messages a second. A snapshot of everything
//! shown so far is kept, so a webview that subscribes later (the window was
//! destroyed in the tray and opened again) starts where the last one was.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{mpsc::RecvTimeoutError, Arc, Mutex},
    time::{Duration, Instant},
};

use discvault_engine::{
    model::{FileRow, TransferState},
    wire::{Coalescer, DriveEvent, Snapshot, PROGRESS_EVERY},
    worker::Worker,
};
use tauri::ipc::Channel;

/// How long the bridge sleeps when nothing waits to go out: no timers tick
/// while the app is idle.
const IDLE_WAIT: Duration = Duration::from_secs(3600);

#[derive(Default)]
pub struct Bridge {
    inner: Mutex<Inner>,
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

    /// Whether any upload or download is moving (the tray tooltip).
    pub fn busy(&self) -> bool {
        !self.inner().snapshot.transfers.is_empty()
    }
}

/// Reads the worker's events on a thread of its own for the life of the app.
/// The thread owns the `Worker` (and so its runtime) from here on.
/// `on_events` sees each batch after the windows got it. With `log`, a line a
/// minute goes there while events flow: how many of each, so an app that
/// should be idle shows what keeps it busy.
pub fn spawn(
    worker: Worker,
    bridge: Arc<Bridge>,
    log: Option<PathBuf>,
    mut on_events: impl FnMut(&[DriveEvent]) + Send + 'static,
) {
    let run = move || {
        // Take the whole Worker, not just `events`: a closure captures only
        // the fields it uses (Rust 2021), and the rest of the Worker (its
        // Tokio runtime, which also runs Tauri's tasks) would be dropped when
        // `spawn` returns, stopping the engine and the page's asset protocol.
        let worker = worker;
        let mut coalescer = Coalescer::new(PROGRESS_EVERY);
        let mut tally = Tally::default();
        loop {
            // Blocks until an event, or until coalesced progress or the
            // tally's line is due; with neither waiting, an hour.
            let due = [coalescer.due(), tally.due()].into_iter().flatten().min();
            let wait = due.map_or(IDLE_WAIT, |at| at.saturating_duration_since(Instant::now()));
            let out = match worker.events.recv_timeout(wait) {
                Ok(e) => match DriveEvent::from_engine(e) {
                    Some(e) => coalescer.push(e, Instant::now()),
                    None => continue,
                },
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
                DriveEvent::Transfer(t) => format!("transfer {} {}", t.id, state_name(&t.state)),
                DriveEvent::TransferGone(id) => format!("transferGone {id}"),
                DriveEvent::Status(s) => format!("status {s:?}"),
                DriveEvent::Servers(s) => format!("servers ({})", s.len()),
                DriveEvent::Update(u) => format!("update {u:?}"),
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
    use std::{sync::mpsc, time::Duration};

    use super::*;

    /// The bridge thread owns the Worker, and with it the Tokio runtime that
    /// runs the engine and Tauri's tasks (the page's asset protocol). It once
    /// captured only `worker.events`, which dropped the runtime as soon as
    /// `spawn` returned: a blank window and a dead engine.
    #[test]
    fn the_engine_runtime_outlives_spawn() {
        let dir = std::env::temp_dir().join(format!("dv-bridge-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let worker = Worker::start(Arc::new(|| {}), dir.clone(), 2).unwrap();
        let runtime = worker.handle();
        spawn(worker, Arc::new(Bridge::default()), None, |_| {});
        std::thread::sleep(Duration::from_millis(200));

        let (tx, rx) = mpsc::channel();
        runtime.spawn(async move {
            let _ = tx.send(());
        });
        assert!(
            rx.recv_timeout(Duration::from_secs(5)).is_ok(),
            "the engine's runtime stopped once the bridge took the Worker"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
