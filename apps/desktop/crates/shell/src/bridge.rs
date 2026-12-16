//! The one event channel (ARCHITECTURE §2.3): the engine's events go to every
//! subscribed webview through a Tauri `ipc::Channel`, in order, with transfer
//! progress coalesced to about 10 messages a second. A snapshot of everything
//! shown so far is kept, so a webview that subscribes later (the window was
//! destroyed in the tray and opened again) starts where the last one was.

use std::{
    sync::{mpsc::RecvTimeoutError, Arc, Mutex},
    time::{Duration, Instant},
};

use discvault_engine::{
    model::FileRow,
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

    pub fn publish(&self, e: DriveEvent) {
        let mut inner = self.inner();
        inner.snapshot.apply(&e);
        // a channel whose webview is gone fails to send: drop it
        inner.channels.retain(|(_, ch)| ch.send(e.clone()).is_ok());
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
pub fn spawn(worker: Worker, bridge: Arc<Bridge>, on_change: impl Fn() + Send + 'static) {
    let run = move || {
        // Take the whole Worker, not just `events`: a closure captures only
        // the fields it uses (Rust 2021), and the rest of the Worker (its
        // Tokio runtime, which also runs Tauri's tasks) would be dropped when
        // `spawn` returns, stopping the engine and the page's asset protocol.
        let worker = worker;
        let mut coalescer = Coalescer::new(PROGRESS_EVERY);
        loop {
            let wait = coalescer
                .due()
                .map_or(IDLE_WAIT, |at| at.saturating_duration_since(Instant::now()));
            let out = match worker.events.recv_timeout(wait) {
                Ok(e) => match DriveEvent::from_engine(e) {
                    Some(e) => coalescer.push(e, Instant::now()),
                    None => continue,
                },
                Err(RecvTimeoutError::Timeout) => coalescer.flush(Instant::now()),
                Err(RecvTimeoutError::Disconnected) => return,
            };
            let transfers_changed = out
                .iter()
                .any(|e| matches!(e, DriveEvent::Transfer(_) | DriveEvent::TransferGone(_)));
            for e in out {
                bridge.publish(e);
            }
            if transfers_changed {
                on_change();
            }
        }
    };
    if let Err(e) = std::thread::Builder::new().name("bridge".into()).spawn(run) {
        tracing::error!("couldn't start the event bridge: {e}");
    }
}
