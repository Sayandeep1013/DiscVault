//! DiscVault's core, without a UI. Shared rules with `packages/core` (TypeScript):
//! the same manifest JSON, the same piece names and the same 9 MiB pieces, so a
//! file uploaded from the website, the CLI or the desktop app opens everywhere.

pub mod api;
pub mod browser;
pub mod delete;
pub mod download;
pub mod hash;
pub mod manifest;
pub mod redact;
pub mod time;
pub mod update;
pub mod upload;
pub mod webhook;

pub use manifest::{
    chunk_attachment_name, manifest_filename, new_file_id, piece_count, ChunkMeta, Manifest, ManifestError, PIECE_SIZE,
};
