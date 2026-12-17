//! The drive's folder routes (PLAN F1, F2) for whole-folder uploads and
//! downloads (T3): the batch plan, the folder list, and removing a folder.

use serde::{Deserialize, Serialize};

use super::{path_part, ApiClient, ApiError, Session};

/// One file of a folder upload, announced before it goes up: its path from
/// the folder it goes into (`/`-separated, the top folder's name first) and
/// its size in bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchFile {
    pub path: String,
    pub size: u64,
}

/// Where the server put each file of a folder upload
/// (`POST /api/v2/uploads/batch`). Every folder on the way now exists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchPlan {
    pub server_id: String,
    #[serde(default)]
    pub folders: Vec<PlannedFolder>,
    pub files: Vec<PlannedFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedFolder {
    pub id: String,
    pub path: String,
    /// Made by this plan (it wasn't there before).
    #[serde(default)]
    pub created: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedFile {
    /// The path as it was sent.
    pub path: String,
    /// Its title once uploaded (the server trims it).
    pub name: String,
    /// The folder it goes into, as a full path in the drive (`""`: the top).
    pub folder: String,
    #[serde(default)]
    pub folder_id: Option<String>,
    pub size: u64,
    /// A live file of the same name (any case) already in that folder.
    #[serde(default)]
    pub existing: Option<ExistingFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExistingFile {
    pub file_id: String,
    pub size: u64,
}

/// A live folder of a drive (`GET /api/v2/folders`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: String,
    #[serde(default)]
    pub server_id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub name: String,
    /// Its full path in the drive, e.g. `The Series/Book 1`.
    pub path: String,
}

/// What `DELETE /api/v2/folders/:id` moved to Trash with the folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
pub struct Trashed {
    #[serde(default)]
    pub folders: u32,
    #[serde(default)]
    pub files: u32,
}

#[derive(Deserialize)]
struct TrashedJson {
    #[serde(default)]
    trashed: Option<Trashed>,
}

/// Folder ids in a Trash answer.
#[derive(Default, Deserialize)]
struct FolderIds {
    #[serde(default)]
    folders: Vec<String>,
}

/// `DELETE /api/v2/trash`: what was deleted for good.
#[derive(Deserialize)]
struct PurgedJson {
    #[serde(default)]
    deleted: FolderIds,
}

/// `POST /api/v2/trash/restore`: what came back (whole folders).
#[derive(Deserialize)]
struct RestoredJson {
    #[serde(default)]
    restored: RestoredFolders,
}

#[derive(Default, Deserialize)]
struct RestoredFolders {
    #[serde(default)]
    folders: Vec<IdOnly>,
}

#[derive(Deserialize)]
struct IdOnly {
    id: String,
}

/// No empty folders to make: left out of the plan request.
fn none(folders: &&[String]) -> bool {
    folders.is_empty()
}

#[derive(Deserialize)]
struct FoldersJson {
    folders: Vec<Folder>,
}

/// The most files one plan request carries; a bigger upload is planned in
/// parts (the server takes up to 5000).
pub const BATCH_FILES_PER_REQUEST: usize = 1000;

impl ApiClient {
    /// Announces a folder upload into a drive (`parent_id`: the folder it goes
    /// into, `None` for the top) and makes every folder on the way, merging
    /// into folders already there whatever their case. `folders`: empty
    /// folders to make too. `NotFound` from a server without folders.
    pub async fn plan_upload(
        &self,
        s: &Session,
        server_id: &str,
        parent_id: Option<&str>,
        files: &[BatchFile],
        folders: &[String],
    ) -> Result<BatchPlan, ApiError> {
        self.wake().await?;
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            server_id: &'a str,
            parent_id: Option<&'a str>,
            files: &'a [BatchFile],
            #[serde(skip_serializing_if = "none")]
            folders: &'a [String],
        }
        let body = Body {
            server_id: path_part("server id", server_id)?,
            parent_id,
            files,
            folders,
        };
        let res = self
            .send(self.http.post(self.url("/api/v2/uploads/batch")).json(&body), Some(s))
            .await?;
        super::json(&res)
    }

    /// The live folders of a drive, sorted by path.
    pub async fn folders(&self, s: &Session, server_id: &str) -> Result<Vec<Folder>, ApiError> {
        self.wake().await?;
        let url = self.url(&format!(
            "/api/v2/folders?serverId={}",
            path_part("server id", server_id)?
        ));
        let res = self.send(self.http.get(url), Some(s)).await?;
        Ok(super::json::<FoldersJson>(&res)?.folders)
    }

    /// Moves a folder, and everything in it, to Trash. What went with it, as
    /// the server counted it (`None`: a server that doesn't say).
    pub async fn trash_folder(&self, s: &Session, folder_id: &str) -> Result<Option<Trashed>, ApiError> {
        self.wake().await?;
        let url = self.url(&format!("/api/v2/folders/{}", path_part("folder id", folder_id)?));
        let res = self.send(self.http.delete(url), Some(s)).await?;
        Ok(super::json::<TrashedJson>(&res)?.trashed)
    }

    /// Brings folders back from Trash, with what went to Trash with them.
    /// Returns the ids that came back (the server may refuse some).
    pub async fn restore_folders(&self, s: &Session, folder_ids: &[String]) -> Result<Vec<String>, ApiError> {
        for id in folder_ids {
            path_part("folder id", id)?;
        }
        self.wake().await?;
        let body = serde_json::json!({ "folders": folder_ids });
        let res = self
            .send(self.http.post(self.url("/api/v2/trash/restore")).json(&body), Some(s))
            .await?;
        let back = super::json::<RestoredJson>(&res)?.restored.folders;
        Ok(back.into_iter().map(|f| f.id).collect())
    }

    /// Deletes folders in Trash for good (with any files still in them).
    /// Returns the ids that went (the server may refuse some).
    pub async fn purge_folders(&self, s: &Session, folder_ids: &[String]) -> Result<Vec<String>, ApiError> {
        for id in folder_ids {
            path_part("folder id", id)?;
        }
        self.wake().await?;
        let body = serde_json::json!({ "folders": folder_ids });
        let res = self
            .send(self.http.delete(self.url("/api/v2/trash")).json(&body), Some(s))
            .await?;
        Ok(super::json::<PurgedJson>(&res)?.deleted.folders)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plan_reads_what_the_server_sends() {
        let plan: BatchPlan = serde_json::from_value(serde_json::json!({
            "serverId": "sp_1",
            "parent": null,
            "folders": [{ "id": "fo_1", "path": "The Series", "created": true }],
            "files": [
                { "path": "The Series/a.bin", "name": "a.bin", "folder": "The Series", "folderId": "fo_1",
                  "size": 3, "existing": { "fileId": "vv_1", "size": 3 } },
                { "path": "The Series/b.bin", "name": "b.bin", "folder": "The Series", "folderId": "fo_1",
                  "size": 4, "existing": null }
            ],
            "totals": { "files": 2, "bytes": 7, "folders": 1, "newFolders": 1 }
        }))
        .unwrap();
        assert_eq!(plan.folders[0].path, "The Series");
        assert_eq!(
            plan.files[0].existing,
            Some(ExistingFile {
                file_id: "vv_1".into(),
                size: 3
            })
        );
        assert_eq!(plan.files[1].existing, None);
    }

    #[test]
    fn a_trashed_folder_says_what_went_with_it() {
        let t: TrashedJson =
            serde_json::from_value(serde_json::json!({ "ok": true, "trashed": { "folders": 3, "files": 1 } })).unwrap();
        assert_eq!(t.trashed, Some(Trashed { folders: 3, files: 1 }));
        let old: TrashedJson = serde_json::from_value(serde_json::json!({ "ok": true })).unwrap();
        assert_eq!(old.trashed, None);
    }

    #[test]
    fn trash_answers_say_which_folders_went_or_came_back() {
        let purged: PurgedJson = serde_json::from_value(serde_json::json!({
            "deleted": { "files": [], "folders": ["fo_1"] }, "removedByApp": [], "failed": [],
            "refused": [{ "kind": "folder", "id": "fo_2", "status": 404, "error": "Not in Trash" }]
        }))
        .unwrap();
        assert_eq!(purged.deleted.folders, ["fo_1"]);
        let restored: RestoredJson = serde_json::from_value(serde_json::json!({
            "restored": { "files": [], "folders": [{ "id": "fo_3", "serverId": "sp_1", "name": "A", "path": "A" }] },
            "refused": []
        }))
        .unwrap();
        let ids: Vec<String> = restored.restored.folders.into_iter().map(|f| f.id).collect();
        assert_eq!(ids, ["fo_3"]);
    }

    #[test]
    fn a_batch_file_is_path_and_size() {
        let f = BatchFile {
            path: "A/b.txt".into(),
            size: 9,
        };
        assert_eq!(serde_json::to_string(&f).unwrap(), r#"{"path":"A/b.txt","size":9}"#);
    }
}
