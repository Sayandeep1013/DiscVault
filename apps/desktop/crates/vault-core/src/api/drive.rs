//! The drive's item routes (PLAN F1-F5) for the desktop window: new folders,
//! renames and moves, stars, Trash, and the Starred, Recent and Trash lists.
//! The same requests and answers as the website's (`WebBackend` in
//! `packages/drive`); no route changes.

use serde::{Deserialize, Serialize};

use super::{path_part, path_safe, ApiClient, ApiError, Session, Uploader};

/// A folder as the drive lists it: live, starred, or in Trash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedFolder {
    pub id: String,
    #[serde(default)]
    pub server_id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub name: String,
    /// Its full path in the drive, e.g. `The Series/Book 1`.
    pub path: String,
    #[serde(default)]
    pub created_by: Option<Uploader>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub trashed_at: Option<String>,
    #[serde(default)]
    pub trashed_by: Option<String>,
    /// The folder it went to Trash with (itself, for the one deleted).
    #[serde(default)]
    pub trashed_with: Option<String>,
    #[serde(default)]
    pub can_edit: bool,
    #[serde(default)]
    pub starred: bool,
}

/// What a list needs of a file's manifest (the rest stays on the server).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestHead {
    file_id: String,
    title: String,
    #[serde(default)]
    original_filename: String,
    size: u64,
    #[serde(default)]
    mime_type: String,
    #[serde(default)]
    total_chunks: u32,
    #[serde(default)]
    file_sha256: String,
}

/// A file as the Starred, Recent and Trash lists send it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileJson {
    manifest: ManifestHead,
    #[serde(default)]
    added_at: String,
    #[serde(default)]
    server_id: Option<String>,
    #[serde(default)]
    folder: String,
    #[serde(default)]
    folder_id: Option<String>,
    #[serde(default)]
    uploader: Option<Uploader>,
    #[serde(default)]
    can_edit: bool,
    #[serde(default)]
    starred: bool,
    #[serde(default)]
    trashed_at: Option<String>,
    #[serde(default)]
    trashed_by: Option<String>,
    #[serde(default)]
    trashed_with: Option<String>,
    #[serde(default)]
    opened_at: Option<String>,
}

/// A file of a list, without its pieces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", from = "FileJson")]
pub struct ListedFile {
    pub id: String,
    pub name: String,
    pub original_filename: String,
    pub size: u64,
    pub mime_type: String,
    pub pieces: u32,
    pub sha256: String,
    pub server_id: Option<String>,
    /// `""` at the top.
    pub folder: String,
    pub folder_id: Option<String>,
    pub added_at: String,
    pub uploader: Option<Uploader>,
    pub can_edit: bool,
    pub starred: bool,
    pub trashed_at: Option<String>,
    pub trashed_by: Option<String>,
    pub trashed_with: Option<String>,
    pub opened_at: Option<String>,
}

impl From<FileJson> for ListedFile {
    fn from(f: FileJson) -> Self {
        let m = f.manifest;
        Self {
            id: m.file_id,
            name: m.title,
            original_filename: m.original_filename,
            size: m.size,
            mime_type: m.mime_type,
            pieces: m.total_chunks,
            sha256: m.file_sha256,
            server_id: f.server_id,
            folder: f.folder,
            folder_id: f.folder_id,
            added_at: f.added_at,
            uploader: f.uploader,
            can_edit: f.can_edit,
            starred: f.starred,
            trashed_at: f.trashed_at,
            trashed_by: f.trashed_by,
            trashed_with: f.trashed_with,
            opened_at: f.opened_at,
        }
    }
}

/// Files and folders of a list (Starred, Trash).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Listed {
    #[serde(default)]
    pub files: Vec<ListedFile>,
    #[serde(default)]
    pub folders: Vec<ListedFolder>,
}

/// Items of a bulk request, by their server ids.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct Items {
    pub files: Vec<String>,
    pub folders: Vec<String>,
}

impl Items {
    fn check(&self) -> Result<(), ApiError> {
        for id in &self.files {
            path_safe(id)?;
        }
        for id in &self.folders {
            path_part("folder id", id)?;
        }
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.files.len() + self.folders.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Something a bulk request didn't do, and why.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Refusal {
    /// `file` or `folder`.
    pub kind: String,
    pub id: String,
    #[serde(default)]
    pub error: String,
}

#[derive(Deserialize)]
struct RefusedJson {
    #[serde(default)]
    refused: Vec<Refusal>,
}

/// A file deleted for good whose pieces this app removes itself: it posted
/// them through this account's current webhook (`removedByApp`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandOff {
    pub file_id: String,
    pub webhook_id: String,
    #[serde(default)]
    pub message_ids: Vec<String>,
}

/// A file that stayed in Trash: its pieces couldn't be reached.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StillThere {
    #[serde(default, alias = "fileId")]
    pub id: String,
    #[serde(default)]
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
pub struct DeletedIds {
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub folders: Vec<String>,
}

/// `DELETE /api/v2/trash`: what went for good, what this app removes from
/// Discord itself, what stayed and why.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Purged {
    #[serde(default)]
    pub deleted: DeletedIds,
    #[serde(default)]
    pub removed_by_app: Vec<HandOff>,
    #[serde(default)]
    pub failed: Vec<StillThere>,
    #[serde(default)]
    pub refused: Vec<Refusal>,
}

/// What `DELETE /api/v2/trash` deletes for good.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Purge {
    Items(Items),
    /// Everything in this account's Trash, or one drive's.
    All(Option<String>),
}

#[derive(Deserialize)]
struct FolderJson {
    folder: ListedFolder,
}

#[derive(Deserialize)]
struct ListedFoldersJson {
    #[serde(default)]
    folders: Vec<ListedFolder>,
}

#[derive(Deserialize)]
struct RecentJson {
    #[serde(default)]
    files: Vec<ListedFile>,
}

impl ApiClient {
    /// A drive's live folders, with who made them and what this account may
    /// do with them.
    pub async fn drive_folders(&self, s: &Session, server_id: &str) -> Result<Vec<ListedFolder>, ApiError> {
        let url = self.url(&format!(
            "/api/v2/folders?serverId={}",
            path_part("server id", server_id)?
        ));
        self.wake().await?;
        let res = self.send(self.http.get(url), Some(s)).await?;
        Ok(super::json::<ListedFoldersJson>(&res)?.folders)
    }

    /// Makes an empty folder (`parent_id`: `None` for the top). `Conflict`
    /// when the name is taken there, whatever its case.
    pub async fn create_folder(
        &self,
        s: &Session,
        server_id: &str,
        parent_id: Option<&str>,
        name: &str,
    ) -> Result<ListedFolder, ApiError> {
        if let Some(p) = parent_id {
            path_part("folder id", p)?;
        }
        let body = serde_json::json!({
            "serverId": path_part("server id", server_id)?,
            "parentId": parent_id,
            "name": name,
        });
        self.wake().await?;
        let res = self
            .send(self.http.post(self.url("/api/v2/folders")).json(&body), Some(s))
            .await?;
        Ok(super::json::<FolderJson>(&res)?.folder)
    }

    /// Renames a folder, or moves it (`parent`: `Some(None)` for the top).
    pub async fn edit_folder(
        &self,
        s: &Session,
        folder_id: &str,
        name: Option<&str>,
        parent: Option<Option<&str>>,
    ) -> Result<(), ApiError> {
        let mut body = serde_json::Map::new();
        if let Some(n) = name {
            body.insert("name".into(), n.into());
        }
        if let Some(p) = parent {
            if let Some(id) = p {
                path_part("folder id", id)?;
            }
            body.insert("parentId".into(), p.map_or(serde_json::Value::Null, Into::into));
        }
        let url = self.url(&format!("/api/v2/folders/{}", path_part("folder id", folder_id)?));
        self.wake().await?;
        self.send(self.http.patch(url).json(&body), Some(s)).await?;
        Ok(())
    }

    /// Moves a file into a folder of its drive, by the folder's id (`None`:
    /// the top).
    pub async fn move_file(&self, s: &Session, file_id: &str, folder_id: Option<&str>) -> Result<(), ApiError> {
        if let Some(id) = folder_id {
            path_part("folder id", id)?;
        }
        let url = self.url(&format!("/api/v2/files/{}", path_safe(file_id)?));
        let body = serde_json::json!({ "folderId": folder_id });
        self.wake().await?;
        self.send(self.http.patch(url).json(&body), Some(s)).await?;
        Ok(())
    }

    /// Stars or unstars (the stars are this account's own). What couldn't be
    /// done comes back, with why.
    pub async fn set_stars(&self, s: &Session, items: &Items, on: bool) -> Result<Vec<Refusal>, ApiError> {
        items.check()?;
        let body = serde_json::json!({ "files": items.files, "folders": items.folders, "on": on });
        self.wake().await?;
        let res = self
            .send(self.http.post(self.url("/api/v2/stars")).json(&body), Some(s))
            .await?;
        Ok(super::json::<RefusedJson>(&res)?.refused)
    }

    /// To Trash (files: their uploader or the drive's owner; folders with
    /// what is in them).
    pub async fn trash_items(&self, s: &Session, items: &Items) -> Result<Vec<Refusal>, ApiError> {
        items.check()?;
        self.wake().await?;
        let res = self
            .send(self.http.post(self.url("/api/v2/trash")).json(items), Some(s))
            .await?;
        Ok(super::json::<RefusedJson>(&res)?.refused)
    }

    /// Back from Trash (a folder with what went with it).
    pub async fn restore_items(&self, s: &Session, items: &Items) -> Result<Vec<Refusal>, ApiError> {
        items.check()?;
        self.wake().await?;
        let res = self
            .send(self.http.post(self.url("/api/v2/trash/restore")).json(items), Some(s))
            .await?;
        Ok(super::json::<RefusedJson>(&res)?.refused)
    }

    /// Deletes for good from Trash: items, or everything (one drive's).
    pub async fn purge(&self, s: &Session, what: &Purge) -> Result<Purged, ApiError> {
        let body = match what {
            Purge::Items(items) => {
                items.check()?;
                serde_json::json!({ "files": items.files, "folders": items.folders })
            }
            Purge::All(None) => serde_json::json!({ "all": true }),
            Purge::All(Some(server)) => {
                serde_json::json!({ "all": true, "serverId": path_part("server id", server)? })
            }
        };
        self.wake().await?;
        let res = self
            .send(self.http.delete(self.url("/api/v2/trash")).json(&body), Some(s))
            .await?;
        super::json(&res)
    }

    /// This account's Trash (or one drive's).
    pub async fn trash_list(&self, s: &Session, server_id: Option<&str>) -> Result<Listed, ApiError> {
        let url = match server_id {
            Some(id) => self.url(&format!("/api/v2/trash?serverId={}", path_part("server id", id)?)),
            None => self.url("/api/v2/trash"),
        };
        self.wake().await?;
        let res = self.send(self.http.get(url), Some(s)).await?;
        super::json(&res)
    }

    /// What this account starred and can still see.
    pub async fn starred(&self, s: &Session) -> Result<Listed, ApiError> {
        self.wake().await?;
        let res = self.send(self.http.get(self.url("/api/v2/stars")), Some(s)).await?;
        super::json(&res)
    }

    /// The files this account opened lately, newest first.
    pub async fn recents(&self, s: &Session, limit: u32) -> Result<Vec<ListedFile>, ApiError> {
        self.wake().await?;
        let url = self.url(&format!("/api/v2/recents?limit={}", limit.clamp(1, 200)));
        let res = self.send(self.http.get(url), Some(s)).await?;
        Ok(super::json::<RecentJson>(&res)?.files)
    }

    /// Puts a file this app downloaded straight from Discord (the server
    /// didn't see it) into this account's Recent, as the website's downloads go.
    pub async fn note_opened(&self, s: &Session, file_id: &str) -> Result<(), ApiError> {
        path_safe(file_id)?;
        let body = serde_json::json!({ "fileId": file_id });
        self.wake().await?;
        self.send(self.http.post(self.url("/api/v2/recents")).json(&body), Some(s))
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;
    use wiremock::{
        matchers::{body_json, method, path, query_param},
        Mock, MockServer, ResponseTemplate,
    };

    use super::*;

    fn file_json(id: &str) -> serde_json::Value {
        json!({
            "manifest": {
                "version": 1, "fileId": id, "title": "Act 1.mp4", "originalFilename": "act1.mp4", "size": 12,
                "mimeType": "video/mp4", "chunkSize": 9437184, "totalChunks": 1, "fileSha256": "ab",
                "createdAt": "2026-12-01T00:00:00Z", "chunks": []
            },
            "postedBy": "this-vault", "canDelete": true, "addedAt": "2026-12-01T00:00:00Z", "serverId": "sp_1",
            "folder": "The Series", "folderId": "fo_1", "uploader": { "id": "u1", "name": "rein" },
            "webhookId": "555", "canEdit": true, "starred": true,
            "trashedAt": "2026-12-02T00:00:00Z", "trashedBy": "u1", "trashedWith": "fo_1"
        })
    }

    async fn client() -> (MockServer, ApiClient, Session) {
        let server = MockServer::start().await;
        Mock::given(path("/api/health"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        let api = ApiClient::with_base(&server.uri(), Duration::from_secs(2));
        // not "t": the client hides the token from what the server says, letter by letter
        (server, api, Session::new("test-session".into()))
    }

    #[test]
    fn a_listed_file_keeps_what_a_row_shows() {
        let f: ListedFile = serde_json::from_value(file_json("vv_1")).unwrap();
        assert_eq!(f.id, "vv_1");
        assert_eq!(f.name, "Act 1.mp4");
        assert_eq!(f.folder_id.as_deref(), Some("fo_1"));
        assert_eq!(f.trashed_with.as_deref(), Some("fo_1"));
        assert!(f.starred && f.can_edit);
        let out = serde_json::to_value(&f).unwrap();
        assert_eq!(out["originalFilename"], "act1.mp4");
        assert_eq!(out["uploader"]["name"], "rein");
    }

    #[tokio::test]
    async fn a_new_folder_and_a_name_taken() {
        let (server, api, s) = client().await;
        Mock::given(method("POST"))
            .and(path("/api/v2/folders"))
            .and(body_json(
                json!({ "serverId": "sp_1", "parentId": null, "name": "Book 1" }),
            ))
            .respond_with(ResponseTemplate::new(201).set_body_json(json!({
                "folder": { "id": "fo_2", "serverId": "sp_1", "parentId": null, "name": "Book 1", "path": "Book 1",
                            "createdBy": null, "createdAt": "2026-12-01T00:00:00Z", "trashedAt": null,
                            "trashedBy": null, "trashedWith": null, "canEdit": true }
            })))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/v2/folders"))
            .and(body_json(
                json!({ "serverId": "sp_1", "parentId": "fo_2", "name": "Taken" }),
            ))
            .respond_with(
                ResponseTemplate::new(409).set_body_json(json!({ "error": "A folder with this name is already here" })),
            )
            .mount(&server)
            .await;
        let f = api.create_folder(&s, "sp_1", None, "Book 1").await.unwrap();
        assert_eq!((f.id.as_str(), f.path.as_str(), f.can_edit), ("fo_2", "Book 1", true));
        let taken = api.create_folder(&s, "sp_1", Some("fo_2"), "Taken").await.unwrap_err();
        assert_eq!(
            taken,
            ApiError::Conflict("A folder with this name is already here".into())
        );
        // never a made-up id in a body or a path
        assert!(api.create_folder(&s, "sp_1", Some("../x"), "A").await.is_err());
    }

    #[tokio::test]
    async fn renames_and_moves_send_only_what_changes() {
        let (server, api, s) = client().await;
        Mock::given(method("PATCH"))
            .and(path("/api/v2/folders/fo_1"))
            .and(body_json(json!({ "name": "Book 2" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "folder": {}, "movedFiles": 0 })))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/v2/folders/fo_3"))
            .and(body_json(json!({ "parentId": null })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/v2/files/vv_1"))
            .and(body_json(json!({ "folderId": "fo_1" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "ok": true })))
            .mount(&server)
            .await;
        api.edit_folder(&s, "fo_1", Some("Book 2"), None).await.unwrap();
        api.edit_folder(&s, "fo_3", None, Some(None)).await.unwrap();
        api.move_file(&s, "vv_1", Some("fo_1")).await.unwrap();
    }

    #[tokio::test]
    async fn stars_trash_and_restore_say_what_they_refused() {
        let (server, api, s) = client().await;
        let refused =
            json!({ "refused": [{ "kind": "file", "id": "vv_2", "status": 404, "error": "File not found" }] });
        Mock::given(method("POST"))
            .and(path("/api/v2/stars"))
            .and(body_json(
                json!({ "files": ["vv_1", "vv_2"], "folders": [], "on": false }),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(refused.clone()))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/v2/trash"))
            .and(body_json(json!({ "files": ["vv_1"], "folders": ["fo_1"] })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "trashed": {}, "refused": [] })))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/v2/trash/restore"))
            .respond_with(ResponseTemplate::new(200).set_body_json(refused))
            .mount(&server)
            .await;
        let two = Items {
            files: vec!["vv_1".into(), "vv_2".into()],
            folders: vec![],
        };
        let r = api.set_stars(&s, &two, false).await.unwrap();
        assert_eq!((r[0].id.as_str(), r[0].error.as_str()), ("vv_2", "File not found"));
        let both = Items {
            files: vec!["vv_1".into()],
            folders: vec!["fo_1".into()],
        };
        assert!(api.trash_items(&s, &both).await.unwrap().is_empty());
        assert_eq!(api.restore_items(&s, &two).await.unwrap().len(), 1);
        let bad = Items {
            files: vec!["a/b".into()],
            folders: vec![],
        };
        assert!(api.trash_items(&s, &bad).await.is_err());
    }

    #[tokio::test]
    async fn deleting_for_good_hands_this_apps_pieces_back() {
        let (server, api, s) = client().await;
        Mock::given(method("DELETE"))
            .and(path("/api/v2/trash"))
            .and(body_json(json!({ "all": true, "serverId": "sp_1" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "deleted": { "files": ["vv_1", "vv_2"], "folders": ["fo_1"] },
                "removedByApp": [{ "fileId": "vv_1", "webhookId": "555", "messageIds": ["11", "12"] }],
                "failed": [{ "id": "vv_3", "status": 502, "error": "Discord didn't answer" }],
                "refused": []
            })))
            .mount(&server)
            .await;
        let p = api.purge(&s, &Purge::All(Some("sp_1".into()))).await.unwrap();
        assert_eq!(p.deleted.files, ["vv_1", "vv_2"]);
        assert_eq!(p.deleted.folders, ["fo_1"]);
        assert_eq!(p.removed_by_app[0].message_ids, ["11", "12"]);
        assert_eq!(p.failed[0].id, "vv_3");
    }

    #[tokio::test]
    async fn trash_starred_and_recent_lists() {
        let (server, api, s) = client().await;
        let folder = json!({ "id": "fo_1", "serverId": "sp_1", "parentId": null, "name": "The Series",
                             "path": "The Series", "createdBy": null, "createdAt": "", "trashedAt": "2026-12-02",
                             "trashedBy": "u1", "trashedWith": "fo_1", "canEdit": true });
        Mock::given(method("GET"))
            .and(path("/api/v2/trash"))
            .and(query_param("serverId", "sp_1"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "files": [file_json("vv_1")], "folders": [folder] })),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/v2/stars"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "files": [file_json("vv_2")], "folders": [] })),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/v2/recents"))
            .and(query_param("limit", "50"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "files": [file_json("vv_3")] })))
            .mount(&server)
            .await;
        let t = api.trash_list(&s, Some("sp_1")).await.unwrap();
        assert_eq!((t.files[0].id.as_str(), t.folders[0].id.as_str()), ("vv_1", "fo_1"));
        assert_eq!(t.folders[0].trashed_with.as_deref(), Some("fo_1"));
        assert_eq!(api.starred(&s).await.unwrap().files[0].id, "vv_2");
        assert_eq!(api.recents(&s, 50).await.unwrap()[0].id, "vv_3");
    }

    #[tokio::test]
    async fn a_download_goes_into_recent() {
        let (server, api, s) = client().await;
        Mock::given(method("POST"))
            .and(path("/api/v2/recents"))
            .and(body_json(json!({ "fileId": "vv_3" })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "ok": true })))
            .expect(1)
            .mount(&server)
            .await;
        api.note_opened(&s, "vv_3").await.unwrap();
        assert!(api.note_opened(&s, "../x").await.is_err());
    }
}
