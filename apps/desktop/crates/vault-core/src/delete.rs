//! Removes a file's messages from Discord through the vault webhook (plan C8).
//!
//! Deletes are queued in `deletes.json` so they survive closing the app. A
//! message already gone counts as done, so repeating a delete is harmless;
//! progress is saved after every message. Files from another vault channel are
//! left for the server; a file that fails for good (webhook deleted, Discord
//! refuses) is parked so it doesn't block the others, until Try again.

use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use serde::{Deserialize, Serialize};

use crate::{
    manifest::Manifest,
    webhook::{WebhookClient, WebhookError, WebhookUrl},
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingDelete {
    pub file_id: String,
    pub title: String,
    pub webhook_id: String,
    /// Messages still to remove: the pieces, then the manifest.
    pub message_ids: Vec<String>,
    pub total: usize,
    /// Stopped by an error that won't go away by itself; waits for Try again.
    #[serde(default)]
    pub parked: bool,
}

impl PendingDelete {
    pub fn for_file(m: &Manifest, webhook_id: &str, manifest_message_id: Option<&str>) -> Self {
        let mut message_ids: Vec<String> = m.chunks.iter().map(|c| c.discord_message_id.clone()).collect();
        message_ids.extend(manifest_message_id.map(str::to_owned));
        Self {
            file_id: m.file_id.clone(),
            title: m.title.clone(),
            webhook_id: webhook_id.to_owned(),
            total: message_ids.len(),
            message_ids,
            parked: false,
        }
    }

    /// Share of the file already removed, 0.0-1.0.
    pub fn progress(&self) -> f32 {
        if self.total == 0 {
            1.0
        } else {
            1.0 - self.message_ids.len() as f32 / self.total as f32
        }
    }
}

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum DeleteError {
    #[error("{0}")]
    Webhook(#[from] WebhookError),
    #[error("couldn't save the delete list: {0}")]
    Io(String),
    #[error("paused")]
    Paused,
}

/// The saved list of files being removed from Discord.
pub struct DeleteQueue {
    path: PathBuf,
    pub items: Vec<PendingDelete>,
}

impl DeleteQueue {
    pub async fn load(path: &Path) -> Self {
        let items = match tokio::fs::read_to_string(path).await {
            Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
            Err(_) => Vec::new(),
        };
        Self {
            path: path.to_owned(),
            items,
        }
    }

    pub async fn add(&mut self, item: PendingDelete) -> Result<(), DeleteError> {
        self.items.retain(|i| i.file_id != item.file_id);
        self.items.push(item);
        self.save().await
    }

    /// Try again: un-parks every file.
    pub async fn retry_parked(&mut self) -> Result<(), DeleteError> {
        self.items.iter_mut().for_each(|i| i.parked = false);
        self.save().await
    }

    /// These messages of a file are gone (the server removed them): they
    /// leave its list, and a file with none left leaves the queue. True when
    /// the file is done.
    pub async fn settle(&mut self, file_id: &str, done: &[String]) -> Result<bool, DeleteError> {
        let Some(at) = self.items.iter().position(|i| i.file_id == file_id) else {
            return Ok(true);
        };
        self.items[at].message_ids.retain(|m| !done.contains(m));
        let finished = self.items[at].message_ids.is_empty();
        if finished {
            self.items.remove(at);
        }
        self.save().await?;
        Ok(finished)
    }

    /// Gives up on a file: its pieces can't be removed (its webhook is gone).
    pub async fn forget(&mut self, file_id: &str) -> Result<(), DeleteError> {
        self.items.retain(|i| i.file_id != file_id);
        self.save().await
    }

    /// Parks a file until Try again or the next start.
    pub async fn park(&mut self, file_id: &str) -> Result<(), DeleteError> {
        self.items
            .iter_mut()
            .filter(|i| i.file_id == file_id)
            .for_each(|i| i.parked = true);
        self.save().await
    }

    /// Empties the queue and removes its file: the account signed out.
    pub async fn clear(&mut self) -> Result<(), DeleteError> {
        self.items.clear();
        match tokio::fs::remove_file(&self.path).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(DeleteError::Io(e.to_string())),
        }
    }

    /// Files posted through another vault channel: the server removes those.
    pub fn for_server<'a>(&'a self, hook: &'a WebhookUrl) -> impl Iterator<Item = &'a PendingDelete> + 'a {
        self.items.iter().filter(move |i| i.webhook_id != hook.id())
    }

    /// Works through the next file of this vault that isn't parked. Done files
    /// leave the queue. `Ok(None)` when there is nothing to do here.
    pub async fn run_next(
        &mut self,
        client: &WebhookClient,
        hook: &WebhookUrl,
        pause: &AtomicBool,
        progress: &(dyn Fn(&PendingDelete) + Sync),
    ) -> Result<Option<String>, DeleteError> {
        let Some(at) = self.items.iter().position(|i| !i.parked && i.webhook_id == hook.id()) else {
            return Ok(None);
        };
        while let Some(mid) = self.items[at].message_ids.first().cloned() {
            if pause.load(Ordering::SeqCst) {
                self.save().await?;
                return Err(DeleteError::Paused);
            }
            if let Err(e) = client.delete_message(hook, &mid).await {
                if !e.is_temporary() {
                    self.items[at].parked = true;
                }
                self.save().await?;
                return Err(e.into());
            }
            self.items[at].message_ids.remove(0);
            // saved before going on, so a closed app repeats at most one delete
            self.save().await?;
            progress(&self.items[at]);
        }
        let done = self.items.remove(at);
        self.save().await?;
        Ok(Some(done.file_id))
    }

    async fn save(&self) -> Result<(), DeleteError> {
        if let Some(dir) = self.path.parent() {
            tokio::fs::create_dir_all(dir)
                .await
                .map_err(|e| DeleteError::Io(e.to_string()))?;
        }
        let tmp = self.path.with_extension("json.tmp");
        let text = serde_json::to_vec(&self.items).map_err(|e| DeleteError::Io(e.to_string()))?;
        tokio::fs::write(&tmp, text)
            .await
            .map_err(|e| DeleteError::Io(e.to_string()))?;
        tokio::fs::rename(&tmp, &self.path)
            .await
            .map_err(|e| DeleteError::Io(e.to_string()))
    }
}
