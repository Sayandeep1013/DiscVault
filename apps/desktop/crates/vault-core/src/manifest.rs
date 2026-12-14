//! The manifest: one JSON document per file listing its pieces in Discord.
//! Field names and rules match `packages/core/src/manifest.ts`.

use serde::{Deserialize, Serialize};

/// Piece size used by every DiscVault uploader: under Discord's 10 MiB limit.
pub const PIECE_SIZE: u64 = 9 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkMeta {
    pub index: u32,
    pub discord_guild_id: String,
    pub discord_channel_id: String,
    pub discord_message_id: String,
    pub attachment_name: String,
    pub chunk_sha256: String,
    /// Discord's id for the piece's attachment. Older manifests don't have it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: u8,
    pub file_id: String,
    pub title: String,
    pub original_filename: String,
    pub size: u64,
    pub mime_type: String,
    pub chunk_size: u64,
    pub total_chunks: u32,
    /// Hash of the whole file; empty for files uploaded from the website.
    pub file_sha256: String,
    pub created_at: String,
    pub chunks: Vec<ChunkMeta>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ManifestError {
    #[error("not a DiscVault manifest: {0}")]
    Json(String),
    #[error("unsupported manifest version {0}")]
    Version(u8),
    #[error("manifest lists {listed} pieces but says {total}")]
    PieceCount { listed: usize, total: u32 },
    #[error("piece {0} is missing or out of order")]
    Order(usize),
    #[error("{total} pieces of {chunk_size} bytes can't hold {size} bytes")]
    Sizes { size: u64, chunk_size: u64, total: u32 },
}

impl Manifest {
    /// Parses and checks a manifest. Unknown fields are ignored, like the web app does.
    pub fn parse(json: &str) -> Result<Self, ManifestError> {
        let m: Manifest = serde_json::from_str(json).map_err(|e| ManifestError::Json(e.to_string()))?;
        m.check()?;
        Ok(m)
    }

    pub fn check(&self) -> Result<(), ManifestError> {
        if self.version != 1 {
            return Err(ManifestError::Version(self.version));
        }
        if self.chunks.len() != self.total_chunks as usize {
            return Err(ManifestError::PieceCount {
                listed: self.chunks.len(),
                total: self.total_chunks,
            });
        }
        for (i, c) in self.chunks.iter().enumerate() {
            if c.index as usize != i {
                return Err(ManifestError::Order(i));
            }
        }
        // an empty file may have 0 pieces or 1 empty one (the website writes either)
        let fits = if self.size == 0 {
            self.total_chunks <= 1
        } else {
            self.chunk_size > 0 && self.total_chunks == piece_count(self.size, self.chunk_size)
        };
        if !fits {
            return Err(ManifestError::Sizes {
                size: self.size,
                chunk_size: self.chunk_size,
                total: self.total_chunks,
            });
        }
        Ok(())
    }

    /// Whether the whole-file hash can be checked after a download.
    pub fn has_file_hash(&self) -> bool {
        !self.file_sha256.is_empty()
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("a manifest always serializes")
    }
}

/// `vv_` and 10 random characters, like the CLI.
pub fn new_file_id() -> String {
    format!("vv_{}", nanoid::nanoid!(10))
}

/// `<fileId>.part000000.bin`
pub fn chunk_attachment_name(file_id: &str, index: u32) -> String {
    format!("{file_id}.part{index:06}.bin")
}

/// `<fileId>.manifest.json`
pub fn manifest_filename(file_id: &str) -> String {
    format!("{file_id}.manifest.json")
}

/// Number of pieces for a file of `size` bytes.
pub fn piece_count(size: u64, piece_size: u64) -> u32 {
    size.div_ceil(piece_size) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_match_packages_core() {
        assert_eq!(chunk_attachment_name("vv_abc", 0), "vv_abc.part000000.bin");
        assert_eq!(chunk_attachment_name("vv_abc", 123_456), "vv_abc.part123456.bin");
        assert_eq!(manifest_filename("vv_abc"), "vv_abc.manifest.json");
    }

    #[test]
    fn file_ids_look_like_the_cli() {
        let id = new_file_id();
        assert!(id.starts_with("vv_") && id.len() == 13, "{id}");
        assert_ne!(new_file_id(), new_file_id());
    }

    #[test]
    fn piece_counts() {
        assert_eq!(piece_count(0, PIECE_SIZE), 0);
        assert_eq!(piece_count(1, PIECE_SIZE), 1);
        assert_eq!(piece_count(PIECE_SIZE, PIECE_SIZE), 1);
        assert_eq!(piece_count(PIECE_SIZE + 1, PIECE_SIZE), 2);
        assert_eq!(piece_count(50 * 1024 * 1024 * 1024, PIECE_SIZE), 5_689);
    }

    #[test]
    fn rejects_bad_manifests() {
        assert!(matches!(Manifest::parse("{}"), Err(ManifestError::Json(_))));
        let ok = r#"{"version":1,"fileId":"vv_x","title":"t","originalFilename":"t","size":0,"mimeType":"x","chunkSize":9437184,"totalChunks":0,"fileSha256":"","createdAt":"2026-12-14T00:00:00Z","chunks":[]}"#;
        assert!(Manifest::parse(ok).is_ok());
        assert_eq!(
            Manifest::parse(&ok.replace(r#""version":1"#, r#""version":2"#)),
            Err(ManifestError::Version(2))
        );
        assert_eq!(
            Manifest::parse(&ok.replace(r#""totalChunks":0"#, r#""totalChunks":1"#)),
            Err(ManifestError::PieceCount { listed: 0, total: 1 })
        );
    }
}
