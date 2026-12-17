//! What the window does to a drive's items and to its sharing (desktop 0.2),
//! on one account's sign-in: new folders, renames, moves, stars, Trash, the
//! Starred, Recent and Trash lists, a folder upload's plan, members and
//! invites. Each is the request the website makes (`WebBackend` in
//! `packages/drive`), sent with the account's session, which the page never
//! sees. The desktop knows live folders by their path in a drive, so a folder
//! comes by its path (looked up here) or, from Trash, by its id.
//!
//! A change that moves files tells the account's worker (`Host::changed`),
//! which reads the library again: the window's rows follow.

use std::{future::Future, sync::Arc};

use serde::{Deserialize, Serialize};
/// The drive's answers, as the window gets them.
pub use vault_core::api::{
    BatchFile, BatchPlan, Invite, InvitePreview, Listed, ListedFile, ListedFolder, Member, NewInvite, Server,
};
use vault_core::{
    api::{clean_folder, invite_code, ApiError, Items, Purge, Purged, Refusal, BATCH_FILES_PER_REQUEST},
    delete::PendingDelete,
};

use crate::folders::{Access, Host};

/// A name already taken in that folder, whatever its case.
pub const FOLDER_EXISTS: &str = "A folder with this name is already here";
pub const FOLDER_GONE: &str = "That folder isn't in the drive anymore.";
const NOT_AN_INVITE: &str = "That isn't an invite link or code.";
/// The most items the server takes in one bulk request (MAX_ITEMS on the server).
pub const MAX_BATCH: usize = 500;
/// How many files Recent lists, as the website asks.
pub const RECENT: u32 = 50;

/// A file, or a folder by its path in a drive (live) or by its id (Trash).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Item {
    File {
        id: String,
        /// Its name, for what this app says while it removes its pieces.
        #[serde(default)]
        name: String,
    },
    Folder {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        drive: String,
        #[serde(default)]
        path: String,
    },
}

/// What a bulk action did: how many items, and which it didn't (by their
/// place in the request) and why.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct Outcome {
    pub done: usize,
    pub refused: Vec<Refused>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Refused {
    pub index: usize,
    pub error: String,
}

/// What emptying Trash did; what stayed, by its kind and id.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct Emptied {
    pub done: usize,
    pub refused: Vec<Left>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Left {
    pub kind: String,
    pub id: String,
    pub error: String,
}

/// An item by its server id.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Target {
    File(String),
    Folder(String),
}

impl Target {
    fn is(&self, r: &Refusal) -> bool {
        match self {
            Target::File(id) => r.kind == "file" && r.id == *id,
            Target::Folder(id) => r.kind == "folder" && r.id == *id,
        }
    }
}

fn said(e: ApiError) -> String {
    e.to_string()
}

/// A folder's name taken: said as the website says it.
fn clash(e: ApiError) -> String {
    match e {
        ApiError::Conflict(_) => FOLDER_EXISTS.to_owned(),
        e => said(e),
    }
}

/// No point going on: the server can't be reached, or the sign-in ended.
fn stops_all(e: &ApiError) -> bool {
    matches!(
        e,
        ApiError::Asleep | ApiError::SignedOut | ApiError::Network(_) | ApiError::Server(_)
    )
}

fn find<'a>(all: &'a [ListedFolder], path: &str) -> Option<&'a ListedFolder> {
    let want = path.to_lowercase();
    all.iter().find(|f| f.path.to_lowercase() == want)
}

/// A drive folder's id by its path (`None`: the top).
async fn folder_id(a: &Access, drive: &str, path: &str) -> Result<Option<String>, String> {
    let path = clean_folder(path)?;
    if path.is_empty() {
        return Ok(None);
    }
    let all = a.api.drive_folders(&a.session, drive).await.map_err(said)?;
    find(&all, &path)
        .map(|f| Some(f.id.clone()))
        .ok_or_else(|| FOLDER_GONE.to_owned())
}

/// Each item's server id, or why it has none. A drive's folders are read
/// once, however many of its folders come.
async fn resolve(a: &Access, items: &[Item]) -> Result<Vec<Result<Target, String>>, String> {
    let mut read: Vec<(String, Vec<ListedFolder>)> = Vec::new();
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let (drive, path) = match it {
            Item::File { id, .. } => {
                out.push(Ok(Target::File(id.clone())));
                continue;
            }
            Item::Folder { id: Some(id), .. } => {
                out.push(Ok(Target::Folder(id.clone())));
                continue;
            }
            Item::Folder { id: None, drive, path } => (drive, path),
        };
        let path = match clean_folder(path) {
            Ok(p) if p.is_empty() => {
                out.push(Err("Name a folder, not the whole drive.".to_owned()));
                continue;
            }
            Ok(p) => p,
            Err(e) => {
                out.push(Err(e));
                continue;
            }
        };
        if !read.iter().any(|(d, _)| d == drive) {
            let all = a.api.drive_folders(&a.session, drive).await.map_err(said)?;
            read.push((drive.clone(), all));
        }
        let all = read.iter().find(|(d, _)| d == drive).map(|(_, all)| all.as_slice());
        out.push(match all.and_then(|all| find(all, &path)) {
            Some(f) => Ok(Target::Folder(f.id.clone())),
            None => Err(FOLDER_GONE.to_owned()),
        });
    }
    Ok(out)
}

/// Sends a bulk action in parts the server takes and adds up the answers.
/// When a later part fails, what the earlier ones did still counts and the
/// rest is refused with why; when the first fails, the action does.
async fn in_parts<F, Fut>(resolved: Vec<Result<Target, String>>, mut send: F) -> Result<Outcome, String>
where
    F: FnMut(Items) -> Fut,
    Fut: Future<Output = Result<Vec<Refusal>, ApiError>>,
{
    let mut out = Outcome::default();
    let mut targets = Vec::new();
    for (index, r) in resolved.into_iter().enumerate() {
        match r {
            Ok(t) => targets.push((index, t)),
            Err(error) => out.refused.push(Refused { index, error }),
        }
    }
    let parts: Vec<&[(usize, Target)]> = targets.chunks(MAX_BATCH).collect();
    for (n, part) in parts.iter().enumerate() {
        let mut items = Items::default();
        for (_, t) in part.iter() {
            match t {
                Target::File(id) => items.files.push(id.clone()),
                Target::Folder(id) => items.folders.push(id.clone()),
            }
        }
        match send(items).await {
            Ok(refusals) => {
                for (index, t) in part.iter() {
                    match refusals.iter().find(|r| t.is(r)) {
                        Some(r) => out.refused.push(Refused {
                            index: *index,
                            error: r.error.clone(),
                        }),
                        None => out.done += 1,
                    }
                }
            }
            Err(e) if n == 0 => return Err(said(e)),
            Err(e) => {
                let error = said(e);
                for (index, _) in parts[n..].iter().flat_map(|p| p.iter()) {
                    out.refused.push(Refused {
                        index: *index,
                        error: error.clone(),
                    });
                }
                break;
            }
        }
    }
    out.refused.sort_by_key(|r| r.index);
    Ok(out)
}

/// Files that stayed in Trash (their pieces couldn't be reached), as refusals.
fn still_there(p: &Purged) -> Vec<Refusal> {
    let mut out = p.refused.clone();
    out.extend(p.failed.iter().map(|f| Refusal {
        kind: "file".into(),
        id: f.id.clone(),
        error: if f.error.is_empty() {
            "Couldn't reach Discord to remove this file. Try again.".into()
        } else {
            f.error.clone()
        },
    }));
    out
}

/// A drive's items and sharing on one sign-in. Cheap to clone.
#[derive(Clone)]
pub struct Actions {
    host: Arc<dyn Host>,
}

impl Actions {
    pub fn new(host: Arc<dyn Host>) -> Self {
        Self { host }
    }

    fn access(&self) -> Result<Access, String> {
        self.host.access()
    }

    /* ------------------------------------------------------------ folders */

    /// A drive's live folders, empty ones too.
    pub async fn folders(&self, drive: &str) -> Result<Vec<ListedFolder>, String> {
        let a = self.access()?;
        a.api.drive_folders(&a.session, drive).await.map_err(said)
    }

    /// A new empty folder in `parent` (a path, `""`: the top).
    pub async fn create_folder(&self, drive: &str, parent: &str, name: &str) -> Result<ListedFolder, String> {
        let a = self.access()?;
        let name = name.trim();
        if name.is_empty() {
            return Err("Give the folder a name.".into());
        }
        let parent_id = folder_id(&a, drive, parent).await?;
        a.api
            .create_folder(&a.session, drive, parent_id.as_deref(), name)
            .await
            .map_err(clash)
    }

    /// Renames a file or a folder.
    pub async fn rename(&self, item: &Item, name: &str) -> Result<(), String> {
        let a = self.access()?;
        let name = name.trim();
        if name.is_empty() {
            return Err("Give it a name.".into());
        }
        match resolve(&a, std::slice::from_ref(item)).await?.remove(0)? {
            Target::File(id) => a.api.edit_file(&a.session, &id, Some(name), None).await.map_err(said)?,
            Target::Folder(id) => a
                .api
                .edit_folder(&a.session, &id, Some(name), None)
                .await
                .map_err(clash)?,
        }
        self.host.changed("");
        Ok(())
    }

    /// Moves items into a folder of `drive` (by path, `""`: the top), one at
    /// a time as the website does.
    pub async fn move_to(&self, items: &[Item], drive: &str, to: &str) -> Result<Outcome, String> {
        let a = self.access()?;
        let target = folder_id(&a, drive, to).await?;
        let mut out = Outcome::default();
        let resolved = resolve(&a, items).await?;
        let mut stopped: Option<String> = None;
        for (index, r) in resolved.into_iter().enumerate() {
            if let Some(error) = &stopped {
                out.refused.push(Refused {
                    index,
                    error: error.clone(),
                });
                continue;
            }
            let done = match r {
                Err(error) => Err(error),
                Ok(Target::File(id)) => a.api.move_file(&a.session, &id, target.as_deref()).await.map_err(|e| {
                    if stops_all(&e) {
                        stopped = Some(said(e.clone()));
                    }
                    said(e)
                }),
                Ok(Target::Folder(id)) => a
                    .api
                    .edit_folder(&a.session, &id, None, Some(target.as_deref()))
                    .await
                    .map_err(|e| {
                        if stops_all(&e) {
                            stopped = Some(said(e.clone()));
                        }
                        clash(e)
                    }),
            };
            match done {
                Ok(()) => out.done += 1,
                Err(error) => out.refused.push(Refused { index, error }),
            }
        }
        if out.done > 0 {
            self.host.changed(drive);
        } else if let Some(error) = stopped {
            return Err(error);
        }
        Ok(out)
    }

    /* -------------------------------------------------------------- stars */

    pub async fn star(&self, items: &[Item], on: bool) -> Result<Outcome, String> {
        let a = self.access()?;
        let resolved = resolve(&a, items).await?;
        let a = &a;
        in_parts(resolved, move |part| async move {
            a.api.set_stars(&a.session, &part, on).await
        })
        .await
    }

    /* -------------------------------------------------------------- Trash */

    /// To Trash, for 30 days.
    pub async fn trash(&self, items: &[Item]) -> Result<Outcome, String> {
        let a = self.access()?;
        let resolved = resolve(&a, items).await?;
        let r = &a;
        let out = in_parts(resolved, move |part| async move {
            r.api.trash_items(&r.session, &part).await
        })
        .await?;
        if out.done > 0 {
            self.host.changed("");
        }
        Ok(out)
    }

    pub async fn restore(&self, items: &[Item]) -> Result<Outcome, String> {
        let a = self.access()?;
        let resolved = resolve(&a, items).await?;
        let r = &a;
        let out = in_parts(resolved, move |part| async move {
            r.api.restore_items(&r.session, &part).await
        })
        .await?;
        if out.done > 0 {
            self.host.changed("");
        }
        Ok(out)
    }

    /// Deletes for good, from Trash. Pieces the server leaves to this app
    /// (it posted them through this account's webhook) go on the account's
    /// delete list, as a deleted file's do.
    pub async fn delete_forever(&self, items: &[Item]) -> Result<Outcome, String> {
        let a = self.access()?;
        let resolved = resolve(&a, items).await?;
        let answers = std::sync::Mutex::new(Vec::<Purged>::new());
        let (r, kept) = (&a, &answers);
        let out = in_parts(resolved, move |part| async move {
            let p = r.api.purge(&r.session, &Purge::Items(part)).await?;
            let refused = still_there(&p);
            kept.lock().unwrap_or_else(|e| e.into_inner()).push(p);
            Ok::<_, ApiError>(refused)
        })
        .await?;
        let answers = answers.into_inner().unwrap_or_else(|e| e.into_inner());
        let name_of = |id: &str| {
            items.iter().find_map(|it| match it {
                Item::File { id: i, name } if i == id && !name.is_empty() => Some(name.clone()),
                _ => None,
            })
        };
        for p in &answers {
            self.hand_off(&a, p, &name_of).await;
        }
        self.host.changed("");
        Ok(out)
    }

    /// Everything in this account's Trash (or one drive's), for good.
    pub async fn empty_trash(&self, drive: Option<&str>) -> Result<Emptied, String> {
        let a = self.access()?;
        let p = a
            .api
            .purge(&a.session, &Purge::All(drive.map(str::to_owned)))
            .await
            .map_err(said)?;
        self.hand_off(&a, &p, &|_| None).await;
        self.host.changed(drive.unwrap_or(""));
        Ok(Emptied {
            done: p.deleted.files.len() + p.deleted.folders.len(),
            refused: still_there(&p)
                .into_iter()
                .map(|r| Left {
                    kind: r.kind,
                    id: r.id,
                    error: r.error,
                })
                .collect(),
        })
    }

    /// The pieces this app removes itself go on the delete list, and the
    /// list starts on them.
    async fn hand_off(&self, a: &Access, p: &Purged, name_of: &(dyn Fn(&str) -> Option<String> + Sync)) {
        for h in &p.removed_by_app {
            if h.message_ids.is_empty() {
                continue;
            }
            let pending = PendingDelete {
                file_id: h.file_id.clone(),
                title: name_of(&h.file_id).unwrap_or_else(|| h.file_id.clone()),
                webhook_id: h.webhook_id.clone(),
                total: h.message_ids.len(),
                message_ids: h.message_ids.clone(),
                parked: false,
            };
            if self.host.list_deletes(a, pending).await {
                self.host.deleted(a, &h.file_id, Vec::new()).await;
            }
        }
    }

    /* -------------------------------------------------------------- lists */

    /// This account's Trash, or one drive's.
    pub async fn trash_list(&self, drive: Option<&str>) -> Result<Listed, String> {
        let a = self.access()?;
        a.api.trash_list(&a.session, drive).await.map_err(said)
    }

    pub async fn starred(&self) -> Result<Listed, String> {
        let a = self.access()?;
        a.api.starred(&a.session).await.map_err(said)
    }

    pub async fn recent(&self) -> Result<Vec<ListedFile>, String> {
        let a = self.access()?;
        a.api.recents(&a.session, RECENT).await.map_err(said)
    }

    /* ------------------------------------------------------------ uploads */

    /// Announces a folder upload into `at` (a path, `""`: the top) as the
    /// website does: every folder on the way is made, empty ones (`empty`)
    /// too, and each file is told where it goes and what is there already.
    /// A big upload is announced in parts; the empty folders go with the first.
    pub async fn plan_upload(
        &self,
        drive: &str,
        at: &str,
        files: &[BatchFile],
        empty: &[String],
    ) -> Result<BatchPlan, String> {
        let mut plan = BatchPlan {
            server_id: drive.to_owned(),
            folders: Vec::new(),
            files: Vec::new(),
        };
        if files.is_empty() && empty.is_empty() {
            return Ok(plan);
        }
        let a = self.access()?;
        let parent = folder_id(&a, drive, at).await?;
        let parts: Vec<&[BatchFile]> = if files.is_empty() {
            vec![files]
        } else {
            files.chunks(BATCH_FILES_PER_REQUEST).collect()
        };
        for (n, part) in parts.into_iter().enumerate() {
            let dirs: &[String] = if n == 0 { empty } else { &[] };
            let got = a
                .api
                .plan_upload(&a.session, drive, parent.as_deref(), part, dirs)
                .await
                .map_err(said)?;
            for f in got.folders {
                match plan.folders.iter_mut().find(|x| x.id == f.id) {
                    Some(x) => x.created |= f.created,
                    None => plan.folders.push(f),
                }
            }
            plan.files.extend(got.files);
        }
        Ok(plan)
    }

    /* ------------------------------------------------------------ sharing */

    pub async fn members(&self, drive: &str) -> Result<Vec<Member>, String> {
        let a = self.access()?;
        a.api.members(&a.session, drive).await.map_err(said)
    }

    /// The drive's live invites (its owner).
    pub async fn invites(&self, drive: &str) -> Result<Vec<Invite>, String> {
        let a = self.access()?;
        a.api.invites(&a.session, drive).await.map_err(said)
    }

    /// A new invite (its owner): `days` 1, 7 or 30, `None` for never;
    /// `max_uses` `None` for unlimited. Its code is in this answer only.
    pub async fn make_invite(
        &self,
        drive: &str,
        days: Option<u32>,
        max_uses: Option<u32>,
    ) -> Result<NewInvite, String> {
        if days.is_some_and(|d| ![1, 7, 30].contains(&d)) {
            return Err("An invite lasts 1, 7 or 30 days, or never ends.".into());
        }
        if max_uses.is_some_and(|n| !(1..=100).contains(&n)) {
            return Err("An invite can be used 1 to 100 times, or without a limit.".into());
        }
        let a = self.access()?;
        a.api
            .create_invite(&a.session, drive, days, max_uses)
            .await
            .map_err(said)
    }

    pub async fn revoke_invite(&self, drive: &str, hint: &str) -> Result<(), String> {
        let a = self.access()?;
        a.api.revoke_invite(&a.session, drive, hint).await.map_err(said)
    }

    /// Removes someone (the owner), or leaves (this account's own id).
    pub async fn remove_member(&self, drive: &str, user: &str) -> Result<(), String> {
        let a = self.access()?;
        a.api.remove_member(&a.session, drive, user).await.map_err(said)?;
        self.host.changed(drive);
        Ok(())
    }

    /// What an invite (a website link or its code) leads to.
    pub async fn preview_invite(&self, input: &str) -> Result<InvitePreview, String> {
        let code = invite_code(input).ok_or(NOT_AN_INVITE)?;
        let a = self.access()?;
        a.api.invite_preview(&code).await.map_err(said)
    }

    /// Joins the drive an invite leads to.
    pub async fn accept_invite(&self, input: &str) -> Result<Server, String> {
        let code = invite_code(input).ok_or(NOT_AN_INVITE)?;
        let a = self.access()?;
        let joined = a.api.accept_invite(&a.session, &code).await.map_err(said)?;
        self.host.changed(&joined.id);
        Ok(joined)
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Mutex, time::Duration};

    use serde_json::{json, Value};
    use vault_core::{
        api::{ApiClient, Session},
        webhook::WebhookClient,
    };
    use wiremock::{
        matchers::{body_json, method, path, query_param},
        Mock, MockServer, ResponseTemplate,
    };

    use super::*;
    use crate::{
        folders::{Batches, HostFuture},
        model::FolderEvent,
    };

    /// One sign-in against a fake server; what it was told is kept.
    struct TestHost {
        access: Access,
        batches: Batches,
        changed: Mutex<Vec<String>>,
        listed: Mutex<Vec<PendingDelete>>,
        told: Mutex<Vec<String>>,
    }

    impl Host for TestHost {
        fn access(&self) -> Result<Access, String> {
            Ok(self.access.clone())
        }
        fn emit(&self, _event: FolderEvent) {}
        fn batches(&self) -> &Batches {
            &self.batches
        }
        fn list_deletes<'a>(&'a self, _access: &'a Access, pending: PendingDelete) -> HostFuture<'a, bool> {
            self.listed.lock().unwrap().push(pending);
            Box::pin(async { true })
        }
        fn deleted<'a>(&'a self, _access: &'a Access, file_id: &'a str, _gone: Vec<String>) -> HostFuture<'a> {
            self.told.lock().unwrap().push(file_id.to_owned());
            Box::pin(async {})
        }
        fn changed(&self, drive: &str) {
            self.changed.lock().unwrap().push(drive.to_owned());
        }
    }

    struct Bench {
        server: MockServer,
        host: Arc<TestHost>,
        actions: Actions,
        _dir: tempfile::TempDir,
    }

    /// The drive `sp_1` has `The Series` (fo_1) and `The Series/Book 1` (fo_2).
    async fn bench() -> Bench {
        let server = MockServer::start().await;
        Mock::given(path("/api/health"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/v2/folders"))
            .and(query_param("serverId", "sp_1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "folders": [
                { "id": "fo_1", "serverId": "sp_1", "parentId": null, "name": "The Series", "path": "The Series",
                  "canEdit": true },
                { "id": "fo_2", "serverId": "sp_1", "parentId": "fo_1", "name": "Book 1",
                  "path": "The Series/Book 1", "canEdit": true }
            ]})))
            .mount(&server)
            .await;
        let dir = tempfile::tempdir().unwrap();
        let access = Access {
            api: Arc::new(ApiClient::with_base(&server.uri(), Duration::from_secs(2))),
            session: Session::new("device-token".into()),
            user_id: Some("u1".into()),
            vaults: Vec::new(),
            servers: Vec::new(),
            hooks: Arc::new(WebhookClient::with_api(&server.uri(), 2)),
            jobs_dir: dir.path().join("folder-transfers"),
            pieces_at_once: 2,
            piece_size: None,
        };
        let host = Arc::new(TestHost {
            access,
            batches: Batches::default(),
            changed: Mutex::new(Vec::new()),
            listed: Mutex::new(Vec::new()),
            told: Mutex::new(Vec::new()),
        });
        Bench {
            server,
            actions: Actions::new(host.clone()),
            host,
            _dir: dir,
        }
    }

    impl Bench {
        /// `verb path` with this body answers `status` and `reply`.
        async fn on(&self, verb: &str, p: &str, body: Option<Value>, status: u16, reply: Value) {
            let m = Mock::given(method(verb)).and(path(p));
            let m = match body {
                Some(b) => m.and(body_json(b)),
                None => m,
            };
            m.respond_with(ResponseTemplate::new(status).set_body_json(reply))
                .mount(&self.server)
                .await;
        }

        fn changed(&self) -> Vec<String> {
            self.host.changed.lock().unwrap().clone()
        }
    }

    fn file(id: &str) -> Item {
        Item::File {
            id: id.into(),
            name: String::new(),
        }
    }

    fn folder(p: &str) -> Item {
        Item::Folder {
            id: None,
            drive: "sp_1".into(),
            path: p.into(),
        }
    }

    fn folder_json(id: &str, p: &str) -> Value {
        json!({ "id": id, "serverId": "sp_1", "parentId": null, "name": p, "path": p, "canEdit": true })
    }

    #[test]
    fn items_come_from_the_page_by_kind() {
        let items: Vec<Item> = serde_json::from_value(json!([
            { "kind": "file", "id": "vv_1", "name": "a.bin" },
            { "kind": "folder", "drive": "sp_1", "path": "The Series" },
            { "kind": "folder", "id": "fo_9" }
        ]))
        .unwrap();
        assert_eq!(
            items,
            [
                Item::File {
                    id: "vv_1".into(),
                    name: "a.bin".into()
                },
                folder("The Series"),
                Item::Folder {
                    id: Some("fo_9".into()),
                    drive: String::new(),
                    path: String::new()
                },
            ]
        );
    }

    #[tokio::test]
    async fn create_folder_finds_its_parent_by_path() {
        let b = bench().await;
        let made = folder_json("fo_3", "The Series/Book 2");
        b.on(
            "POST",
            "/api/v2/folders",
            Some(json!({ "serverId": "sp_1", "parentId": "fo_1", "name": "Book 2" })),
            201,
            json!({ "folder": made }),
        )
        .await;
        b.on(
            "POST",
            "/api/v2/folders",
            Some(json!({ "serverId": "sp_1", "parentId": null, "name": "The Series" })),
            409,
            json!({ "error": "A folder with this name already exists" }),
        )
        .await;
        let f = b.actions.create_folder("sp_1", "the series", " Book 2 ").await.unwrap();
        assert_eq!(f.id, "fo_3");
        let taken = b.actions.create_folder("sp_1", "", "The Series").await.unwrap_err();
        assert_eq!(taken, FOLDER_EXISTS);
        let gone = b.actions.create_folder("sp_1", "Nowhere", "A").await.unwrap_err();
        assert_eq!(gone, FOLDER_GONE);
        assert!(b.actions.create_folder("sp_1", "", "  ").await.is_err());
    }

    #[tokio::test]
    async fn rename_a_file_or_a_folder() {
        let b = bench().await;
        b.on(
            "PATCH",
            "/api/v2/files/vv_1",
            Some(json!({ "title": "Act 2.mp4" })),
            200,
            json!({ "ok": true }),
        )
        .await;
        b.on(
            "PATCH",
            "/api/v2/folders/fo_2",
            Some(json!({ "name": "Book One" })),
            200,
            json!({ "folder": {} }),
        )
        .await;
        b.actions.rename(&file("vv_1"), "Act 2.mp4").await.unwrap();
        b.actions
            .rename(&folder("The Series/Book 1"), "Book One")
            .await
            .unwrap();
        assert_eq!(b.changed().len(), 2);
        let gone = b.actions.rename(&folder("Old"), "New").await.unwrap_err();
        assert_eq!(gone, FOLDER_GONE);
        let top = b.actions.rename(&folder(""), "New").await.unwrap_err();
        assert!(top.contains("not the whole drive"));
    }

    #[tokio::test]
    async fn move_into_a_folder_by_path() {
        let b = bench().await;
        b.on(
            "PATCH",
            "/api/v2/files/vv_1",
            Some(json!({ "folderId": "fo_2" })),
            200,
            json!({ "ok": true }),
        )
        .await;
        b.on(
            "PATCH",
            "/api/v2/files/vv_2",
            Some(json!({ "folderId": "fo_2" })),
            403,
            json!({ "error": "Only its uploader or the drive's owner can do that" }),
        )
        .await;
        b.on(
            "PATCH",
            "/api/v2/folders/fo_1",
            Some(json!({ "parentId": null })),
            200,
            json!({ "folder": {} }),
        )
        .await;
        let out = b
            .actions
            .move_to(
                &[file("vv_1"), file("vv_2"), folder("Gone")],
                "sp_1",
                "The Series/Book 1",
            )
            .await
            .unwrap();
        assert_eq!(out.done, 1);
        let why: Vec<_> = out.refused.iter().map(|r| (r.index, r.error.as_str())).collect();
        assert_eq!(
            why,
            [
                (1, "Only its uploader or the drive's owner can do that"),
                (2, FOLDER_GONE)
            ]
        );
        // a folder to the top
        let up = b.actions.move_to(&[folder("The Series")], "sp_1", "").await.unwrap();
        assert_eq!(up.done, 1);
        assert_eq!(b.changed(), ["sp_1", "sp_1"]);
    }

    #[tokio::test]
    async fn stars_name_what_they_refused_by_its_place() {
        let b = bench().await;
        b.on(
            "POST",
            "/api/v2/stars",
            Some(json!({ "files": ["vv_1", "vv_2"], "folders": ["fo_1"], "on": true })),
            200,
            json!({ "on": true, "refused": [{ "kind": "file", "id": "vv_2", "status": 404, "error": "File not found" }] }),
        )
        .await;
        let out = b
            .actions
            .star(
                &[file("vv_1"), folder("Nope"), file("vv_2"), folder("The Series")],
                true,
            )
            .await
            .unwrap();
        assert_eq!(out.done, 2);
        assert_eq!(
            out.refused,
            [
                Refused {
                    index: 1,
                    error: FOLDER_GONE.into()
                },
                Refused {
                    index: 2,
                    error: "File not found".into()
                }
            ]
        );
        // stars change no file: the library isn't read again
        assert!(b.changed().is_empty());
    }

    #[tokio::test]
    async fn trash_and_restore_by_path_or_by_id() {
        let b = bench().await;
        b.on(
            "POST",
            "/api/v2/trash",
            Some(json!({ "files": ["vv_1"], "folders": ["fo_2"] })),
            200,
            json!({ "trashed": {}, "refused": [] }),
        )
        .await;
        b.on(
            "POST",
            "/api/v2/trash/restore",
            Some(json!({ "files": ["vv_1"], "folders": ["fo_2"] })),
            200,
            json!({ "restored": {}, "refused": [] }),
        )
        .await;
        let out = b
            .actions
            .trash(&[file("vv_1"), folder("The Series/Book 1")])
            .await
            .unwrap();
        assert_eq!((out.done, out.refused.len()), (2, 0));
        let in_trash = Item::Folder {
            id: Some("fo_2".into()),
            drive: String::new(),
            path: String::new(),
        };
        let back = b.actions.restore(&[file("vv_1"), in_trash]).await.unwrap();
        assert_eq!(back.done, 2);
        assert_eq!(b.changed().len(), 2);
    }

    #[tokio::test]
    async fn a_bulk_action_the_server_refuses_whole_fails() {
        let b = bench().await;
        b.on(
            "POST",
            "/api/v2/trash",
            None,
            400,
            json!({ "error": "Send files or folders" }),
        )
        .await;
        let err = b.actions.trash(&[file("vv_1")]).await.unwrap_err();
        assert_eq!(err, "Send files or folders");
        assert!(b.changed().is_empty());
    }

    #[tokio::test]
    async fn deleting_for_good_lists_this_apps_pieces_for_removal() {
        let b = bench().await;
        b.on(
            "DELETE",
            "/api/v2/trash",
            Some(json!({ "files": ["vv_1", "vv_2"], "folders": [] })),
            200,
            json!({
                "deleted": { "files": ["vv_1"], "folders": [] },
                "removedByApp": [{ "fileId": "vv_1", "webhookId": "555", "messageIds": ["11", "12", "13"] }],
                "failed": [{ "id": "vv_2", "status": 502, "error": "Discord didn't answer" }],
                "refused": []
            }),
        )
        .await;
        let one = Item::File {
            id: "vv_1".into(),
            name: "Act 1.mp4".into(),
        };
        let out = b.actions.delete_forever(&[one, file("vv_2")]).await.unwrap();
        assert_eq!(out.done, 1);
        assert_eq!(out.refused[0].index, 1);
        assert_eq!(out.refused[0].error, "Discord didn't answer");
        let listed = b.host.listed.lock().unwrap().clone();
        assert_eq!(listed.len(), 1);
        assert_eq!(
            (listed[0].title.as_str(), listed[0].webhook_id.as_str(), listed[0].total),
            ("Act 1.mp4", "555", 3)
        );
        assert_eq!(*b.host.told.lock().unwrap(), ["vv_1"]);
    }

    #[tokio::test]
    async fn emptying_trash_counts_what_went() {
        let b = bench().await;
        b.on(
            "DELETE",
            "/api/v2/trash",
            Some(json!({ "all": true })),
            200,
            json!({
                "deleted": { "files": ["vv_1", "vv_2"], "folders": ["fo_9"] },
                "removedByApp": [{ "fileId": "vv_2", "webhookId": "555", "messageIds": ["21"] }],
                "failed": [], "refused": [{ "kind": "folder", "id": "fo_8", "status": 404, "error": "Folder not found" }]
            }),
        )
        .await;
        let out = b.actions.empty_trash(None).await.unwrap();
        assert_eq!(out.done, 3);
        assert_eq!(
            out.refused,
            [Left {
                kind: "folder".into(),
                id: "fo_8".into(),
                error: "Folder not found".into()
            }]
        );
        assert_eq!(b.host.listed.lock().unwrap()[0].title, "vv_2");
    }

    #[tokio::test]
    async fn trash_starred_and_recent_lists() {
        let b = bench().await;
        let f = json!({
            "manifest": { "fileId": "vv_1", "title": "a.bin", "size": 3, "totalChunks": 1 },
            "serverId": "sp_1", "folder": "", "folderId": null, "canEdit": true, "addedAt": "2026-12-01"
        });
        b.on(
            "GET",
            "/api/v2/trash",
            None,
            200,
            json!({ "files": [f], "folders": [folder_json("fo_9", "Old")] }),
        )
        .await;
        b.on(
            "GET",
            "/api/v2/stars",
            None,
            200,
            json!({ "files": [], "folders": [folder_json("fo_1", "The Series")] }),
        )
        .await;
        b.on("GET", "/api/v2/recents", None, 200, json!({ "files": [f] })).await;
        let t = b.actions.trash_list(Some("sp_1")).await.unwrap();
        assert_eq!((t.files[0].id.as_str(), t.folders[0].id.as_str()), ("vv_1", "fo_9"));
        assert_eq!(b.actions.starred().await.unwrap().folders[0].path, "The Series");
        assert_eq!(b.actions.recent().await.unwrap()[0].name, "a.bin");
        assert_eq!(b.actions.folders("sp_1").await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_folder_uploads_plan_makes_empty_folders_too() {
        let b = bench().await;
        b.on(
            "POST",
            "/api/v2/uploads/batch",
            Some(json!({
                "serverId": "sp_1", "parentId": "fo_1",
                "files": [{ "path": "Book 2/a.bin", "size": 3 }],
                "folders": ["Book 2/Empty"]
            })),
            200,
            json!({
                "serverId": "sp_1",
                "folders": [
                    { "id": "fo_3", "path": "The Series/Book 2", "created": true },
                    { "id": "fo_4", "path": "The Series/Book 2/Empty", "created": true }
                ],
                "files": [{ "path": "Book 2/a.bin", "name": "a.bin", "folder": "The Series/Book 2", "folderId": "fo_3",
                            "size": 3, "existing": null }],
                "totals": { "files": 1, "bytes": 3, "folders": 2, "newFolders": 2 }
            }),
        )
        .await;
        let files = [BatchFile {
            path: "Book 2/a.bin".into(),
            size: 3,
        }];
        let plan = b
            .actions
            .plan_upload("sp_1", "The Series", &files, &["Book 2/Empty".into()])
            .await
            .unwrap();
        let made: Vec<_> = plan.folders.iter().map(|f| (f.path.as_str(), f.created)).collect();
        assert_eq!(made, [("The Series/Book 2", true), ("The Series/Book 2/Empty", true)]);
        assert_eq!(plan.files[0].folder, "The Series/Book 2");
        // nothing to announce: no request
        let none = b.actions.plan_upload("sp_1", "", &[], &[]).await.unwrap();
        assert!(none.folders.is_empty() && none.files.is_empty());
    }

    #[tokio::test]
    async fn sharing_members_and_invites() {
        let b = bench().await;
        b.on(
            "GET",
            "/api/v2/servers/sp_1/members",
            None,
            200,
            json!({ "members": [{ "userId": "u1", "name": "rein", "avatarUrl": null, "role": "owner",
                                  "canUpload": true, "joinedAt": "2026-12-01" }] }),
        )
        .await;
        b.on(
            "GET",
            "/api/v2/servers/sp_1/invites",
            None,
            200,
            json!({ "invites": [{ "hint": "AbCd", "createdAt": "2026-12-01", "expiresAt": null, "maxUses": null, "uses": 0 }] }),
        )
        .await;
        b.on(
            "POST",
            "/api/v2/servers/sp_1/invites",
            Some(json!({ "expiresInDays": 7, "maxUses": null })),
            200,
            json!({ "invite": { "hint": "WxYz", "createdAt": "2026-12-01", "expiresAt": "2026-12-08", "maxUses": null,
                                "uses": 0, "code": "WxYz12345678", "url": "https://dv.example/join/WxYz12345678" } }),
        )
        .await;
        b.on(
            "DELETE",
            "/api/v2/servers/sp_1/invites/WxYz",
            None,
            200,
            json!({ "ok": true }),
        )
        .await;
        b.on(
            "DELETE",
            "/api/v2/servers/sp_1/members/u2",
            None,
            200,
            json!({ "ok": true }),
        )
        .await;
        b.on(
            "GET",
            "/api/v2/invites/WxYz12345678",
            None,
            200,
            json!({ "server": { "name": "Films", "ownerName": "rein", "memberCount": 2, "fileCount": 9 } }),
        )
        .await;
        b.on(
            "POST",
            "/api/v2/invites/WxYz12345678/accept",
            None,
            200,
            json!({ "server": { "id": "sp_2", "guildId": "9", "name": "Films", "role": "member" } }),
        )
        .await;

        assert_eq!(b.actions.members("sp_1").await.unwrap()[0].name, "rein");
        assert_eq!(b.actions.invites("sp_1").await.unwrap()[0].hint, "AbCd");
        let made = b.actions.make_invite("sp_1", Some(7), None).await.unwrap();
        assert_eq!(made.code, "WxYz12345678");
        assert!(b.actions.make_invite("sp_1", Some(3), None).await.is_err());
        assert!(b.actions.make_invite("sp_1", None, Some(0)).await.is_err());
        b.actions.revoke_invite("sp_1", "WxYz").await.unwrap();
        b.actions.remove_member("sp_1", "u2").await.unwrap();
        // a website link or the bare code
        let p = b
            .actions
            .preview_invite("https://discvault.onrender.com/join/WxYz12345678")
            .await
            .unwrap();
        assert_eq!((p.name.as_str(), p.file_count), ("Films", 9));
        assert_eq!(b.actions.accept_invite("WxYz12345678").await.unwrap().id, "sp_2");
        assert_eq!(b.actions.preview_invite("not a link").await.unwrap_err(), NOT_AN_INVITE);
        assert_eq!(b.changed(), ["sp_1", "sp_2"]);
    }
}
