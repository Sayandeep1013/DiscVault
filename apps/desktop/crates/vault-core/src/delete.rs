//! Removes a file's messages from Discord through the vault webhook (plan C8).
//!
//! Deletes are queued in `deletes.json` so they survive closing the app. A
//! message already gone counts as done, so repeating a delete is harmless;
//! progress is saved every 25 messages and whenever the work stops.

use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use serde::{Deserialize, Serialize};

use crate::{
    manifest::Manifest,
    webhook::{WebhookClient, WebhookError, WebhookUrl},
};

const SAVE_EVERY: usize = 25;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingDelete {
    pub file_id: String,
    pub title: String,
    pub webhook_id: String,
    /// Messages still to remove: the pieces, then the manifest.
    pub message_ids: Vec<String>,
    pub total: usize,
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
    /// Posted through another vault channel: the server removes it.
    #[error("this file is in an older vault channel")]
    OtherVault,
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

    /// Works through the first queued file. Done files leave the queue.
    pub async fn run_next(
        &mut self,
        client: &WebhookClient,
        hook: &WebhookUrl,
        pause: &AtomicBool,
        progress: &(dyn Fn(&PendingDelete) + Sync),
    ) -> Result<Option<String>, DeleteError> {
        let Some(item) = self.items.first() else {
            return Ok(None);
        };
        if item.webhook_id != hook.id() {
            return Err(DeleteError::OtherVault);
        }
        let mut since_save = 0;
        while let Some(mid) = self.items[0].message_ids.first().cloned() {
            if pause.load(Ordering::SeqCst) {
                self.save().await?;
                return Err(DeleteError::Paused);
            }
            if let Err(e) = client.delete_message(hook, &mid).await {
                self.save().await?;
                return Err(e.into());
            }
            self.items[0].message_ids.remove(0);
            progress(&self.items[0]);
            since_save += 1;
            if since_save >= SAVE_EVERY {
                self.save().await?;
                since_save = 0;
            }
        }
        let done = self.items.remove(0);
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
