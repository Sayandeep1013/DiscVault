//! Whole-folder upload and download (T3) against a fake DiscVault server and a
//! fake Discord: a 3-level tree goes up, comes back down byte for byte, and a
//! second run of either skips what is already there. Stop carries on later;
//! cancel removes what half-sent files put in Discord, also after a stop or a
//! failure. One folder isn't uploaded twice at once, a download never takes a
//! file for the same by its size alone, and a folder that got files meanwhile
//! is never deleted for good. A file the drive saved keeps its pieces, a temp
//! file another batch carries on stays, and a file that turns up at a name
//! meanwhile is never replaced.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use discvault_engine::{
    folders::{Access, Batches, Folders, Host, HostFuture, PART_SUFFIX, SIGNING_OUT},
    model::{BatchState, BatchSummary, FolderDownload, FolderEvent, FolderUpload, ItemState},
};
use serde_json::{json, Value};
use vault_core::{
    api::{ApiClient, Role, Server, Session, VaultInfo},
    delete::PendingDelete,
    webhook::{WebhookClient, WebhookUrl},
};
use wiremock::{matchers::any, Mock, MockServer, Request, Respond, ResponseTemplate};

const DRIVE: &str = "sp_1";
const GUILD: &str = "111";
const HOOK: &str = "555";
const PIECE: u64 = 1000;

// ------------------------------------------------------------ fake DiscVault server

#[derive(Default)]
struct Store {
    files: Vec<Value>,
    /// (id, path)
    folders: Vec<(String, String)>,
    next: u64,
    /// The file list answers empty (files that arrive after it was read).
    hide_files: bool,
    /// Saving a file of this title is refused (400).
    refuse_title: Option<String>,
    /// Saving a file of this title goes through, but the answer is an error
    /// (500): the server saved it after all.
    lose_answer_title: Option<String>,
    /// Folders brought back from Trash, and deleted for good.
    restores: usize,
    purges: usize,
    /// Deleting for good is refused.
    refuse_purge: bool,
}

impl Store {
    /// Makes every folder on the way to `dir`; its id (`None`: the top).
    fn ensure(&mut self, dir: &str) -> Option<String> {
        let mut id = None;
        let mut path = String::new();
        for seg in dir.split('/').filter(|s| !s.is_empty()) {
            if !path.is_empty() {
                path.push('/');
            }
            path.push_str(seg);
            let found = self
                .folders
                .iter()
                .find(|(_, p)| p.to_lowercase() == path.to_lowercase())
                .map(|(i, _)| i.clone());
            id = Some(match found {
                Some(i) => i,
                None => {
                    self.next += 1;
                    let i = format!("fo_{}", self.next);
                    self.folders.push((i.clone(), path.clone()));
                    i
                }
            });
        }
        id
    }

    fn titles(&self) -> Vec<String> {
        let mut t: Vec<String> = self
            .files
            .iter()
            .map(|f| {
                format!(
                    "{}/{}",
                    f["folder"].as_str().unwrap(),
                    f["manifest"]["title"].as_str().unwrap()
                )
            })
            .collect();
        t.sort();
        t
    }
}

#[derive(Clone)]
struct FakeVault(Arc<Mutex<Store>>);

impl Respond for FakeVault {
    fn respond(&self, req: &Request) -> ResponseTemplate {
        let mut st = self.0.lock().unwrap();
        let body = || serde_json::from_slice::<Value>(&req.body).unwrap();
        match (req.method.as_str(), req.url.path()) {
            ("GET", "/api/health") => ResponseTemplate::new(200).set_body_json(json!({ "ok": true })),
            ("POST", "/api/v2/uploads/batch") => {
                let b = body();
                assert_eq!(b["serverId"], DRIVE);
                let mut files = Vec::new();
                for f in b["files"].as_array().unwrap() {
                    let path = f["path"].as_str().unwrap();
                    let (dir, name) = path.rsplit_once('/').unwrap_or(("", path));
                    let folder_id = st.ensure(dir);
                    let existing = st
                        .files
                        .iter()
                        .find(|x| {
                            x["folder"].as_str().unwrap().to_lowercase() == dir.to_lowercase()
                                && x["manifest"]["title"].as_str().unwrap().to_lowercase() == name.to_lowercase()
                        })
                        .map(|x| json!({ "fileId": x["manifest"]["fileId"], "size": x["manifest"]["size"] }));
                    files.push(json!({
                        "path": path, "name": name, "folder": dir, "folderId": folder_id,
                        "size": f["size"], "existing": existing,
                    }));
                }
                for d in b["folders"].as_array().cloned().unwrap_or_default() {
                    st.ensure(d.as_str().unwrap());
                }
                let folders: Vec<Value> = st
                    .folders
                    .iter()
                    .map(|(id, path)| json!({ "id": id, "path": path, "created": true }))
                    .collect();
                ResponseTemplate::new(200).set_body_json(json!({
                    "serverId": DRIVE, "parent": null, "folders": folders, "files": files,
                    "totals": { "files": 0, "bytes": 0, "folders": 0, "newFolders": 0 },
                }))
            }
            ("POST", "/api/v2/files") => {
                let b = body();
                assert_eq!(b["guildId"], GUILD);
                if st.refuse_title.as_deref() == b["manifest"]["title"].as_str() {
                    return ResponseTemplate::new(400).set_body_json(json!({ "error": "Not this one" }));
                }
                st.next += 1;
                let n = st.next;
                let folder = b["folder"].as_str().unwrap_or("").to_owned();
                st.files.push(json!({
                    "manifest": b["manifest"], "postedBy": "this-vault", "canDelete": true, "canEdit": true,
                    "addedAt": format!("2026-12-16T00:{:02}:{:02}Z", n / 60, n % 60),
                    "serverId": DRIVE, "folder": folder, "webhookId": HOOK,
                }));
                if st.lose_answer_title.as_deref() == b["manifest"]["title"].as_str() {
                    return ResponseTemplate::new(500).set_body_json(json!({ "error": "Something broke" }));
                }
                ResponseTemplate::new(200).set_body_json(json!({ "ok": true }))
            }
            ("GET", "/api/v2/files") if st.hide_files => {
                ResponseTemplate::new(200).set_body_json(json!({ "files": [] }))
            }
            ("GET", "/api/v2/files") => ResponseTemplate::new(200).set_body_json(json!({ "files": st.files })),
            ("GET", p) if p.starts_with("/api/v2/files/") && p.ends_with("/links") => {
                ResponseTemplate::new(401).set_body_json(json!({ "error": "Not signed in" }))
            }
            ("DELETE", p) if p.starts_with("/api/v2/folders/") => {
                let id = p.rsplit('/').next().unwrap();
                let Some((_, path)) = st.folders.iter().find(|(i, _)| i == id).cloned() else {
                    return ResponseTemplate::new(404).set_body_json(json!({ "error": "Folder not found" }));
                };
                let inside = |p: &str| {
                    let (p, root) = (p.to_lowercase(), path.to_lowercase());
                    p == root || p.starts_with(&format!("{root}/"))
                };
                let folders = st.folders.iter().filter(|(_, p)| inside(p)).count();
                let files = st
                    .files
                    .iter()
                    .filter(|f| inside(f["folder"].as_str().unwrap()))
                    .count();
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "ok": true, "trashed": { "folders": folders, "files": files } }))
            }
            ("POST", "/api/v2/trash/restore") => {
                st.restores += 1;
                let folders: Vec<Value> = body()["folders"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|id| json!({ "id": id, "serverId": DRIVE }))
                    .collect();
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "restored": { "files": [], "folders": folders }, "refused": [] }))
            }
            ("DELETE", "/api/v2/trash") => {
                st.purges += 1;
                let asked: Vec<String> = body()["folders"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap().to_owned())
                    .collect();
                if st.refuse_purge {
                    return ResponseTemplate::new(200).set_body_json(json!({
                        "deleted": { "files": [], "folders": [] }, "removedByApp": [], "failed": [],
                        "refused": asked.iter().map(|id| json!({ "kind": "folder", "id": id, "status": 404 })).collect::<Vec<_>>(),
                    }));
                }
                // as the server does: a folder goes with everything trashed
                // with it, and only the folders asked for that were still in
                // Trash on their own are listed
                let path_of = |id: &str| st.folders.iter().find(|(i, _)| i == id).map(|(_, p)| p.to_lowercase());
                let tops: Vec<String> = asked
                    .iter()
                    .filter(|id| {
                        let Some(p) = path_of(id) else { return false };
                        !asked
                            .iter()
                            .filter_map(|other| path_of(other))
                            .any(|o| p.starts_with(&format!("{o}/")))
                    })
                    .cloned()
                    .collect();
                let roots: Vec<String> = tops.iter().filter_map(|id| path_of(id)).collect();
                st.folders.retain(|(_, p)| {
                    let p = p.to_lowercase();
                    !roots.iter().any(|r| p == *r || p.starts_with(&format!("{r}/")))
                });
                ResponseTemplate::new(200).set_body_json(json!({
                    "deleted": { "files": [], "folders": tops }, "removedByApp": [], "failed": [], "refused": [],
                }))
            }
            ("GET", "/api/v2/folders") => {
                let folders: Vec<Value> = st
                    .folders
                    .iter()
                    .map(|(id, path)| {
                        json!({
                            "id": id, "serverId": DRIVE, "parentId": null,
                            "name": path.rsplit('/').next().unwrap(), "path": path,
                        })
                    })
                    .collect();
                ResponseTemplate::new(200).set_body_json(json!({ "folders": folders }))
            }
            _ => ResponseTemplate::new(404).set_body_json(json!({ "error": "Not found" })),
        }
    }
}

// ------------------------------------------------------------ fake Discord

/// (attachment name, bytes, message id)
type Post = (String, Vec<u8>, String);

#[derive(Clone, Default)]
struct Discord {
    posts: Arc<Mutex<Vec<Post>>>,
    deletes: Arc<Mutex<Vec<String>>>,
}

struct FakeDiscord {
    origin: String,
    seen: Discord,
    next: AtomicU64,
    /// Each post takes this long, and each piece fetched from the CDN `cdn_delay`.
    delay: Duration,
    cdn_delay: Duration,
}

impl Respond for FakeDiscord {
    fn respond(&self, req: &Request) -> ResponseTemplate {
        let path = req.url.path().to_owned();
        let mid = path.rsplit('/').next().unwrap_or("").to_owned();
        match req.method.as_str() {
            "DELETE" => {
                self.seen.deletes.lock().unwrap().push(mid);
                ResponseTemplate::new(204)
            }
            "GET" => {
                let posts = self.seen.posts.lock().unwrap();
                let Some(p) = posts.iter().find(|p| p.2 == mid) else {
                    return ResponseTemplate::new(404).set_body_json(json!({ "code": 10008 }));
                };
                if path.starts_with("/cdn/") {
                    return ResponseTemplate::new(200)
                        .set_body_bytes(p.1.clone())
                        .set_delay(self.cdn_delay);
                }
                ResponseTemplate::new(200).set_body_json(json!({
                    "id": p.2,
                    "attachments": [{ "id": "1", "size": p.1.len(), "url": format!("{}/cdn/{}", self.origin, p.2) }]
                }))
            }
            _ => {
                let (name, data) = file_part(req);
                let n = self.next.fetch_add(1, Ordering::SeqCst);
                let message_id = format!("{}", 1_000_000 + n);
                self.seen
                    .posts
                    .lock()
                    .unwrap()
                    .push((name, data.clone(), message_id.clone()));
                ResponseTemplate::new(200)
                    .set_body_json(json!({
                        "id": message_id,
                        "attachments": [{ "id": format!("{}", 9_000_000 + n), "size": data.len(), "url": "https://cdn.example/x" }]
                    }))
                    .set_delay(self.delay)
            }
        }
    }
}

/// The file name and bytes of the `files[0]` part of a multipart body.
fn file_part(req: &Request) -> (String, Vec<u8>) {
    let ct = req.headers.get("content-type").unwrap().to_str().unwrap().to_owned();
    let boundary = ct.split("boundary=").nth(1).unwrap().trim_matches('"').to_owned();
    let body = &req.body;
    let find = |hay: &[u8], needle: &[u8], from: usize| {
        hay[from..]
            .windows(needle.len())
            .position(|w| w == needle)
            .map(|p| p + from)
    };
    let marker = br#"name="files[0]"; filename=""#;
    let at = find(body, marker, 0).expect("a files[0] part") + marker.len();
    let name_end = find(body, b"\"", at).unwrap();
    let name = String::from_utf8_lossy(&body[at..name_end]).into_owned();
    let start = find(body, b"\r\n\r\n", name_end).unwrap() + 4;
    let end = find(body, format!("\r\n--{boundary}").as_bytes(), start).unwrap();
    (name, body[start..end].to_vec())
}

// ------------------------------------------------------------ the bench

struct TestHost {
    access: Access,
    events: Mutex<Vec<FolderEvent>>,
    batches: Batches,
    /// Files put on the delete list, and whether their progress file was
    /// still there then.
    listed: Mutex<Vec<(String, bool)>>,
    /// Messages told gone from the list.
    told: Mutex<Vec<String>>,
    /// `access` says to sign in.
    signed_out: AtomicBool,
    /// The next summary panics instead of going out.
    panic_next: AtomicBool,
}

impl TestHost {
    fn new(access: Access) -> Self {
        TestHost {
            access,
            events: Mutex::new(Vec::new()),
            batches: Batches::default(),
            listed: Mutex::new(Vec::new()),
            told: Mutex::new(Vec::new()),
            signed_out: AtomicBool::new(false),
            panic_next: AtomicBool::new(false),
        }
    }
}

impl Host for TestHost {
    fn access(&self) -> Result<Access, String> {
        if self.signed_out.load(Ordering::SeqCst) {
            return Err("Sign in first.".into());
        }
        Ok(self.access.clone())
    }
    fn emit(&self, event: FolderEvent) {
        if matches!(event, FolderEvent::Summary(_)) && self.panic_next.swap(false, Ordering::SeqCst) {
            panic!("a summary that never goes out");
        }
        self.events.lock().unwrap().push(event);
    }
    fn batches(&self) -> &Batches {
        &self.batches
    }
    fn list_deletes<'a>(&'a self, access: &'a Access, pending: PendingDelete) -> HostFuture<'a, bool> {
        let there = access.jobs_dir.join(format!("{}.json", pending.file_id)).exists();
        self.listed.lock().unwrap().push((pending.file_id, there));
        Box::pin(async { true })
    }
    fn deleted<'a>(&'a self, _access: &'a Access, _file_id: &'a str, gone: Vec<String>) -> HostFuture<'a> {
        self.told.lock().unwrap().extend(gone);
        Box::pin(async {})
    }
}

struct Bench {
    host: Arc<TestHost>,
    folders: Folders,
    store: Arc<Mutex<Store>>,
    discord: Discord,
    dir: tempfile::TempDir,
    _servers: (MockServer, MockServer),
}

async fn bench(post_delay: Duration) -> Bench {
    bench_with(post_delay, Duration::ZERO).await
}

async fn bench_with(post_delay: Duration, cdn_delay: Duration) -> Bench {
    let vault_server = MockServer::start().await;
    let store = Arc::new(Mutex::new(Store::default()));
    Mock::given(any())
        .respond_with(FakeVault(store.clone()))
        .mount(&vault_server)
        .await;
    let discord_server = MockServer::start().await;
    let discord = Discord::default();
    Mock::given(any())
        .respond_with(FakeDiscord {
            origin: discord_server.uri(),
            seen: discord.clone(),
            next: AtomicU64::new(0),
            delay: post_delay,
            cdn_delay,
        })
        .mount(&discord_server)
        .await;

    let dir = tempfile::tempdir().unwrap();
    let hook = WebhookUrl::parse(&format!("https://discord.com/api/webhooks/{HOOK}/fake-token")).unwrap();
    let access = Access {
        api: Arc::new(ApiClient::with_base(&vault_server.uri(), Duration::from_secs(5))),
        session: Session::new("device-token".into()),
        user_id: Some("u1".into()),
        vaults: vec![VaultInfo {
            guild_id: GUILD.into(),
            channel_id: "222".into(),
            webhook_id: HOOK.into(),
            connected_at: "2026-12-01T00:00:00Z".into(),
            server_id: Some(DRIVE.into()),
            webhook: Some(hook),
        }],
        servers: vec![Server {
            id: DRIVE.into(),
            guild_id: GUILD.into(),
            name: "My Drive".into(),
            role: Role::Owner,
            can_upload: true,
            member_count: 1,
            file_count: 0,
            total_bytes: 0,
        }],
        hooks: Arc::new(WebhookClient::with_api(&discord_server.uri(), 2).with_backoff_base(Duration::from_millis(5))),
        jobs_dir: dir.path().join("data").join("folder-transfers"),
        pieces_at_once: 2,
        piece_size: Some(PIECE),
    };
    let host = Arc::new(TestHost::new(access));
    let folders = Folders::new(host.clone(), tokio::runtime::Handle::current());
    Bench {
        host,
        folders,
        store,
        discord,
        dir,
        _servers: (vault_server, discord_server),
    }
}

/// Waits (up to 30 s) for a summary of the batch that `want` takes.
async fn summary_of(host: &TestHost, batch: &str, want: impl Fn(&BatchSummary) -> bool) -> BatchSummary {
    let give_up = Instant::now() + Duration::from_secs(30);
    loop {
        let found = host.events.lock().unwrap().iter().find_map(|e| match e {
            FolderEvent::Summary(s) if s.batch == batch && want(s) => Some(s.clone()),
            _ => None,
        });
        if let Some(s) = found {
            return s;
        }
        assert!(Instant::now() < give_up, "no such summary for {batch} in 30 s");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

impl Bench {
    /// Waits (up to 30 s) for the batch's first summary.
    async fn summary(&self, batch: &str) -> BatchSummary {
        summary_of(&self.host, batch, |_| true).await
    }

    /// Waits (up to 30 s) for the batch's summary with this state.
    async fn ended(&self, batch: &str, state: BatchState) -> BatchSummary {
        summary_of(&self.host, batch, |s| s.state == state).await
    }

    /// The same drive and servers, with a changed sign-in.
    fn other(&self, change: impl FnOnce(&mut Access)) -> (Arc<TestHost>, Folders) {
        let mut access = self.host.access.clone();
        change(&mut access);
        let host = Arc::new(TestHost::new(access));
        let folders = Folders::new(host.clone(), tokio::runtime::Handle::current());
        (host, folders)
    }

    /// Waits until some bytes of the batch have moved.
    async fn moving(&self, batch: &str) {
        let give_up = Instant::now() + Duration::from_secs(30);
        loop {
            let moved = self.host.events.lock().unwrap().iter().any(|e| match e {
                FolderEvent::Item(i) => i.batch == batch && i.done > 0,
                _ => false,
            });
            if moved {
                return;
            }
            assert!(Instant::now() < give_up, "{batch} never moved");
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    fn upload(&self, top: &Path) -> String {
        self.folders.upload(FolderUpload {
            paths: vec![top.to_owned()],
            drive: DRIVE.into(),
            parent_id: None,
            folder: String::new(),
            skip_existing: true,
            files_at_once: Some(2),
        })
    }

    fn download(&self, folder: &str, dest: &Path) -> String {
        self.folders.download(FolderDownload {
            drive: DRIVE.into(),
            folder_id: None,
            folder: folder.into(),
            dest: dest.to_owned(),
            files_at_once: Some(2),
        })
    }

    fn saved_jobs(&self) -> usize {
        std::fs::read_dir(self.dir.path().join("data").join("folder-transfers"))
            .map(|rd| rd.count())
            .unwrap_or(0)
    }
}

fn bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
        .collect()
}

fn write(path: &Path, data: &[u8]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, data).unwrap();
}

/// Every file under `dir`, by its path from `dir` with `/`.
fn files_under(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    fn go(base: &Path, at: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
        for e in std::fs::read_dir(at).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                go(base, &p, out);
            } else {
                let rel = p.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
                out.insert(rel, std::fs::read(&p).unwrap());
            }
        }
    }
    let mut out = BTreeMap::new();
    go(dir, dir, &mut out);
    out
}

/// The 3-level tree: The Series / Book n / Session n / Act n, one file over
/// several pieces, an empty file, an empty folder and a hidden file.
fn series(root: &Path) -> PathBuf {
    let top = root.join("The Series");
    write(&top.join("Book 1/Session 1/Act 1.bin"), &bytes(2_500, 1));
    write(&top.join("Book 1/Session 1/Act 2.bin"), &bytes(10, 2));
    write(&top.join("Book 1/Session 2/Act 1.bin"), &bytes(1_000, 3));
    write(&top.join("Book 2/Session 1/Act 1.bin"), &[]);
    write(&top.join("Book 2/.notes"), b"hidden");
    std::fs::create_dir_all(top.join("Book 2/Session 2")).unwrap();
    top
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tree_goes_up_and_comes_back_the_same() {
    let b = bench(Duration::ZERO).await;
    let top = series(&b.dir.path().join("src"));

    let id = b.upload(&top);
    let up = b.summary(&id).await;
    assert_eq!(up.state, BatchState::Done, "{up:?}");
    assert_eq!((up.files_total, up.files_done, up.files_skipped), (4, 4, 0));
    assert!(up.failed.is_empty(), "{:?}", up.failed);
    assert_eq!(up.left_out.len(), 1);
    assert_eq!(up.left_out[0].path, "The Series/Book 2/.notes");
    assert_eq!(up.bytes_done, 3_510);
    assert_eq!(
        b.store.lock().unwrap().titles(),
        [
            "The Series/Book 1/Session 1/Act 1.bin",
            "The Series/Book 1/Session 1/Act 2.bin",
            "The Series/Book 1/Session 2/Act 1.bin",
            "The Series/Book 2/Session 1/Act 1.bin",
        ]
    );
    // the empty folder was made too
    assert!(b
        .store
        .lock()
        .unwrap()
        .folders
        .iter()
        .any(|(_, p)| p == "The Series/Book 2/Session 2"));
    assert_eq!(b.saved_jobs(), 0, "finished files leave no progress behind");
    // a running row with file counts and bytes went out on the way
    let rows = b.host.events.lock().unwrap().iter().any(|e| match e {
        FolderEvent::Batch(r) => r.id == id && r.state == BatchState::Running && r.files_total == 4,
        _ => false,
    });
    assert!(rows);

    // the same upload again sends nothing: everything is there
    let again = b.upload(&top);
    let again = b.summary(&again).await;
    assert_eq!(
        (again.state, again.files_done, again.files_skipped),
        (BatchState::Done, 0, 4)
    );
    assert_eq!(b.store.lock().unwrap().files.len(), 4);

    // down into a new folder: the same tree, byte for byte
    let dest = b.dir.path().join("down");
    std::fs::create_dir_all(&dest).unwrap();
    let id = b.download("The Series", &dest);
    let down = b.summary(&id).await;
    assert_eq!(down.state, BatchState::Done, "{down:?}");
    assert_eq!((down.files_done, down.files_skipped), (4, 0));
    let local_root = PathBuf::from(down.local_root.clone().unwrap());
    assert_eq!(local_root, dest.join("The Series"));
    let mut want = files_under(&top);
    want.remove("Book 2/.notes");
    assert_eq!(files_under(&local_root), want);
    assert!(local_root.join("Book 2/Session 2").is_dir(), "empty folders come back");

    // again: everything is on this PC already
    let id = b.download("The Series", &dest);
    let again = b.summary(&id).await;
    assert_eq!((again.files_done, again.files_skipped), (0, 4));
    assert_eq!(files_under(&local_root), want);

    // one level down, by its path in any case: it keeps the drive's name
    let dest2 = b.dir.path().join("down2");
    let id = b.download("the series/BOOK 1", &dest2);
    let part = b.summary(&id).await;
    assert_eq!(part.files_done, 3);
    assert_eq!(
        std::fs::read(dest2.join("Book 1").join("Session 1").join("Act 1.bin")).unwrap(),
        bytes(2_500, 1)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stopped_upload_carries_on_from_its_last_piece() {
    let b = bench(Duration::from_millis(40)).await;
    let top = b.dir.path().join("src").join("Big");
    let data = bytes(40_000, 9);
    write(&top.join("Part/Big.bin"), &data);

    let id = b.upload(&top);
    b.moving(&id).await;
    assert!(b.folders.stop(&id));
    let stopped = b.summary(&id).await;
    assert_eq!(stopped.state, BatchState::Stopped, "{stopped:?}");
    assert!(b.store.lock().unwrap().files.is_empty());
    assert_eq!(b.saved_jobs(), 1, "the half-sent file keeps its progress");
    let sent_before = b.discord.posts.lock().unwrap().len();
    assert!(sent_before > 0);

    let id = b.upload(&top);
    let done = b.summary(&id).await;
    assert_eq!((&done.state, done.files_done), (&BatchState::Done, 1), "{done:?}");
    assert_eq!(b.saved_jobs(), 0);
    // 40 pieces and a manifest in all: the second run didn't start over
    let sent = b.discord.posts.lock().unwrap().len();
    assert!(sent < 41 + sent_before, "{sent} posts after {sent_before}");

    let dest = b.dir.path().join("down");
    let id = b.download("Big", &dest);
    assert_eq!(b.summary(&id).await.files_done, 1);
    assert_eq!(std::fs::read(dest.join("Big/Part/Big.bin")).unwrap(), data);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_removes_what_reached_discord() {
    let b = bench(Duration::from_millis(40)).await;
    let top = b.dir.path().join("src").join("Big");
    write(&top.join("a.bin"), &bytes(40_000, 4));
    write(&top.join("b.bin"), &bytes(40_000, 5));

    let id = b.upload(&top);
    b.moving(&id).await;
    assert!(b.folders.cancel(&id));
    let s = b.summary(&id).await;
    assert_eq!(s.state, BatchState::Cancelled, "{s:?}");
    assert!(b.store.lock().unwrap().files.is_empty());
    assert_eq!(b.saved_jobs(), 0);
    let posted: Vec<String> = b.discord.posts.lock().unwrap().iter().map(|p| p.2.clone()).collect();
    let deleted = b.discord.deletes.lock().unwrap().clone();
    assert!(!posted.is_empty());
    for m in &posted {
        assert!(deleted.contains(m), "message {m} stayed in Discord");
    }
    let items = b.folders.items(&id, 0, 10);
    assert_eq!(items.len(), 2);
    assert!(items.iter().all(|i| i.state == ItemState::Cancelled), "{items:?}");
    // a cancelled batch can be forgotten
    assert!(b.folders.forget(&id));
    assert!(b.folders.batch(&id).is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_drive_without_a_vault_channel_says_so() {
    let b = bench(Duration::ZERO).await;
    let top = series(&b.dir.path().join("src"));
    let mut access = b.host.access.clone();
    access.vaults.clear();
    let host = Arc::new(TestHost::new(access));
    let folders = Folders::new(host.clone(), tokio::runtime::Handle::current());
    let id = folders.upload(FolderUpload {
        paths: vec![top],
        drive: DRIVE.into(),
        parent_id: None,
        folder: String::new(),
        skip_existing: true,
        files_at_once: None,
    });
    let give_up = Instant::now() + Duration::from_secs(10);
    let state = loop {
        let last = host.events.lock().unwrap().iter().rev().find_map(|e| match e {
            FolderEvent::Summary(s) if s.batch == id => Some(s.state.clone()),
            _ => None,
        });
        if let Some(s) = last {
            break s;
        }
        assert!(Instant::now() < give_up);
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    match state {
        BatchState::Failed { message } => assert!(message.contains("no vault channel"), "{message}"),
        other => panic!("{other:?}"),
    }
    assert!(b.store.lock().unwrap().files.is_empty());
}

/// Every message posted to the fake Discord, and whether it is deleted.
fn posts_and_deletes(b: &Bench) -> (Vec<(String, String)>, Vec<String>) {
    let posts = b
        .discord
        .posts
        .lock()
        .unwrap()
        .iter()
        .map(|p| (p.0.clone(), p.2.clone()))
        .collect();
    (posts, b.discord.deletes.lock().unwrap().clone())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_after_stop_removes_what_reached_discord() {
    let b = bench(Duration::from_millis(40)).await;
    let top = b.dir.path().join("src").join("Big");
    write(&top.join("Part/Big.bin"), &bytes(40_000, 9));

    let id = b.upload(&top);
    b.moving(&id).await;
    assert!(b.folders.stop(&id));
    assert_eq!(b.summary(&id).await.state, BatchState::Stopped);
    assert_eq!(b.saved_jobs(), 1);

    // cancel of the stopped batch throws its half-sent file away
    assert!(b.folders.cancel(&id));
    b.ended(&id, BatchState::Cancelled).await;
    assert_eq!(b.saved_jobs(), 0);
    let (posts, deleted) = posts_and_deletes(&b);
    assert!(!posts.is_empty());
    for (name, m) in &posts {
        assert!(deleted.contains(m), "{name} ({m}) stayed in Discord");
    }
    // its messages were on the saved delete list before its progress file
    // went (a crash in between loses none), and leave the list once gone
    let listed = b.host.listed.lock().unwrap().clone();
    assert_eq!(listed.len(), 1, "{listed:?}");
    assert!(listed[0].1, "listed after its progress file went");
    let told = b.host.told.lock().unwrap().clone();
    for (name, m) in &posts {
        assert!(told.contains(m), "{name} ({m}) stays on the list");
    }
    assert!(b
        .folders
        .items(&id, 0, 10)
        .iter()
        .all(|i| i.state == ItemState::Cancelled));
    assert!(b.store.lock().unwrap().files.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_of_a_batch_with_failed_files_removes_their_pieces() {
    let b = bench(Duration::ZERO).await;
    let top = b.dir.path().join("src").join("Mixed");
    write(&top.join("good.bin"), &bytes(2_500, 1));
    write(&top.join("bad.bin"), &bytes(2_500, 2));
    let lost = bytes(2_500, 3);
    write(&top.join("lost.bin"), &lost);
    {
        let mut st = b.store.lock().unwrap();
        st.refuse_title = Some("bad.bin".into());
        // its save went through, but the answer was an error
        st.lose_answer_title = Some("lost.bin".into());
    }

    let id = b.upload(&top);
    let s = b.summary(&id).await;
    assert_eq!(
        (&s.state, s.files_done, s.failed.len()),
        (&BatchState::Done, 1, 2),
        "{s:?}"
    );
    // both are all in Discord, waiting for a next run to save them
    assert_eq!(b.saved_jobs(), 2);

    assert!(b.folders.cancel(&id));
    b.ended(&id, BatchState::Cancelled).await;
    assert_eq!(b.saved_jobs(), 0);
    // the drive has good.bin and lost.bin: their pieces stay; bad.bin's go
    let saved: Vec<String> = b
        .store
        .lock()
        .unwrap()
        .files
        .iter()
        .map(|f| f["manifest"]["fileId"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(saved.len(), 2);
    let (posts, deleted) = posts_and_deletes(&b);
    for (name, m) in &posts {
        if saved.iter().any(|id| name.starts_with(id)) {
            assert!(!deleted.contains(m), "{name} of a saved file was deleted");
        } else {
            assert!(deleted.contains(m), "{name} ({m}) stayed in Discord");
        }
    }
    // lost.bin comes back whole
    let dest = b.dir.path().join("down");
    let s = b.summary(&b.download("Mixed", &dest)).await;
    assert_eq!((&s.state, s.files_done), (&BatchState::Done, 2), "{s:?}");
    assert_eq!(std::fs::read(dest.join("Mixed/lost.bin")).unwrap(), lost);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_after_the_sign_in_went_still_removes_what_the_batch_sent() {
    let b = bench(Duration::from_millis(40)).await;
    let top = b.dir.path().join("src").join("Big");
    write(&top.join("Part/Big.bin"), &bytes(40_000, 9));

    let id = b.upload(&top);
    b.moving(&id).await;
    assert!(b.folders.stop(&id));
    assert_eq!(b.summary(&id).await.state, BatchState::Stopped);
    assert_eq!(b.saved_jobs(), 1);

    // the sign-in can't be read now: the batch uses the one it ran on
    b.host.signed_out.store(true, Ordering::SeqCst);
    assert!(b.folders.cancel(&id));
    b.ended(&id, BatchState::Cancelled).await;
    assert_eq!(b.saved_jobs(), 0);
    let (posts, deleted) = posts_and_deletes(&b);
    for (name, m) in &posts {
        assert!(deleted.contains(m), "{name} ({m}) stayed in Discord");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn no_batch_starts_while_the_sign_in_ends() {
    let b = bench(Duration::ZERO).await;
    let top = series(&b.dir.path().join("src"));

    b.host.batches.close();
    let s = b.summary(&b.upload(&top)).await;
    assert_eq!(
        s.state,
        BatchState::Failed {
            message: SIGNING_OUT.into()
        }
    );
    assert!(b.discord.posts.lock().unwrap().is_empty());

    b.host.batches.open();
    assert_eq!(b.summary(&b.upload(&top)).await.state, BatchState::Done);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_batch_whose_task_died_still_ends() {
    let b = bench(Duration::ZERO).await;
    let top = b.dir.path().join("src").join("Box");
    write(&top.join("a.bin"), &bytes(2_500, 1));

    // its end panics on the way out
    b.host.panic_next.store(true, Ordering::SeqCst);
    let id = b.upload(&top);
    let s = b.summary(&id).await;
    assert_eq!(s.state, BatchState::Done, "{s:?}");

    // nothing waits for it: a cancel leaves it done, and it can be forgotten
    assert!(b.folders.cancel(&id));
    let give_up = Instant::now() + Duration::from_secs(5);
    while !b.folders.forget(&id) {
        assert!(Instant::now() < give_up, "{id} stayed busy");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_after_a_stopped_download_removes_its_temp_file() {
    let b = bench_with(Duration::ZERO, Duration::from_millis(40)).await;
    let top = b.dir.path().join("src").join("Big");
    write(&top.join("Big.bin"), &bytes(40_000, 3));
    assert_eq!(b.summary(&b.upload(&top)).await.state, BatchState::Done);

    let dest = b.dir.path().join("down");
    let id = b.download("Big", &dest);
    b.moving(&id).await;
    assert!(b.folders.stop(&id));
    assert_eq!(b.summary(&id).await.state, BatchState::Stopped);
    let part = dest.join("Big").join(format!("Big.bin{PART_SUFFIX}"));
    assert!(part.is_file(), "the stopped file keeps its checked pieces");

    assert!(b.folders.cancel(&id));
    b.ended(&id, BatchState::Cancelled).await;
    assert!(!part.exists());
    assert!(!dest.join("Big").join("Big.bin").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_of_a_stopped_download_leaves_alone_a_temp_file_another_carries_on() {
    let b = bench_with(Duration::ZERO, Duration::from_millis(40)).await;
    let top = b.dir.path().join("src").join("Big");
    let data = bytes(40_000, 3);
    write(&top.join("Big.bin"), &data);
    assert_eq!(b.summary(&b.upload(&top)).await.state, BatchState::Done);

    let dest = b.dir.path().join("down");
    let first = b.download("Big", &dest);
    b.moving(&first).await;
    assert!(b.folders.stop(&first));
    assert_eq!(b.summary(&first).await.state, BatchState::Stopped);
    let part = dest.join("Big").join(format!("Big.bin{PART_SUFFIX}"));
    assert!(part.is_file());

    // the same download again carries the temp file on…
    let second = b.download("Big", &dest);
    b.moving(&second).await;
    // …so cancelling the stopped one leaves it be
    assert!(b.folders.cancel(&first));
    b.ended(&first, BatchState::Cancelled).await;
    let done = b.summary(&second).await;
    assert_eq!((&done.state, done.files_done), (&BatchState::Done, 1), "{done:?}");
    assert_eq!(std::fs::read(dest.join("Big/Big.bin")).unwrap(), data);
    assert!(!part.exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_that_turns_up_at_the_name_meanwhile_is_never_replaced() {
    let b = bench_with(Duration::ZERO, Duration::from_millis(40)).await;
    let top = b.dir.path().join("src").join("Big");
    let data = bytes(40_000, 3);
    write(&top.join("Big.bin"), &data);
    assert_eq!(b.summary(&b.upload(&top)).await.state, BatchState::Done);

    let dest = b.dir.path().join("down");
    let id = b.download("Big", &dest);
    b.moving(&id).await;
    // the name was free when it was picked; now a file of the user's has it
    std::fs::write(dest.join("Big/Big.bin"), b"mine").unwrap();
    let s = b.summary(&id).await;
    assert_eq!((&s.state, s.files_done), (&BatchState::Done, 1), "{s:?}");
    assert_eq!(std::fs::read(dest.join("Big/Big.bin")).unwrap(), b"mine");
    assert_eq!(std::fs::read(dest.join("Big/Big (2).bin")).unwrap(), data);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_already_uploading_is_not_uploaded_twice_at_once() {
    let b = bench(Duration::from_millis(20)).await;
    let top = b.dir.path().join("src").join("Big");
    write(&top.join("Part/Big.bin"), &bytes(20_000, 9));

    let (one, two) = (b.upload(&top), b.upload(&top));
    let (one, two) = (b.summary(&one).await, b.summary(&two).await);
    // one of them goes; the other is refused, whichever started second
    let (went, refused) = if one.state == BatchState::Done {
        (one, two)
    } else {
        (two, one)
    };
    assert_eq!((&went.state, went.files_done), (&BatchState::Done, 1), "{went:?}");
    match &refused.state {
        BatchState::Failed { message } => assert!(message.contains("already uploading"), "{message}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(b.store.lock().unwrap().files.len(), 1);
    // 20 pieces and a manifest, sent once
    assert_eq!(b.discord.posts.lock().unwrap().len(), 21);
    assert!(b.discord.deletes.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_of_a_stopped_batch_leaves_alone_what_another_batch_carries_on() {
    let b = bench(Duration::from_millis(40)).await;
    let top = b.dir.path().join("src").join("Big");
    let data = bytes(40_000, 9);
    write(&top.join("Part/Big.bin"), &data);

    let first = b.upload(&top);
    b.moving(&first).await;
    b.folders.stop(&first);
    assert_eq!(b.summary(&first).await.state, BatchState::Stopped);

    // the same upload again carries the half-sent file on…
    let second = b.upload(&top);
    b.moving(&second).await;
    // …so cancelling the stopped one no longer throws it away
    assert!(b.folders.cancel(&first));
    b.ended(&first, BatchState::Cancelled).await;
    let done = b.summary(&second).await;
    assert_eq!((&done.state, done.files_done), (&BatchState::Done, 1), "{done:?}");
    assert!(b.discord.deletes.lock().unwrap().is_empty());
    assert_eq!(b.saved_jobs(), 0);

    let dest = b.dir.path().join("down");
    let id = b.download("Big", &dest);
    assert_eq!(b.summary(&id).await.files_done, 1);
    assert_eq!(std::fs::read(dest.join("Big/Part/Big.bin")).unwrap(), data);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_that_got_files_after_the_check_is_never_deleted_for_good() {
    let b = bench(Duration::ZERO).await;
    let top = series(&b.dir.path().join("src"));
    assert_eq!(b.summary(&b.upload(&top)).await.state, BatchState::Done);

    // the list read for the check has no files, but they are there by the time
    // the folder goes to Trash: it comes back, and nothing is purged
    b.store.lock().unwrap().hide_files = true;
    let e = b.folders.remove_empty_folder(DRIVE, "The Series").await.unwrap_err();
    assert!(e.contains("added"), "{e}");
    {
        let st = b.store.lock().unwrap();
        assert_eq!((st.restores, st.purges), (1, 0));
    }

    // a folder that is empty goes for good, with the folder inside it
    {
        let mut st = b.store.lock().unwrap();
        st.hide_files = false;
        st.ensure("Empty/Inner");
    }
    // the server's answer lists the top folder only: the one inside went with it
    assert_eq!(b.folders.remove_empty_folder(DRIVE, "Empty").await, Ok(2));
    {
        let st = b.store.lock().unwrap();
        assert_eq!(st.purges, 1);
        assert!(
            !st.folders.iter().any(|(_, p)| p.starts_with("Empty")),
            "{:?}",
            st.folders
        );
    }

    // refused for good: it says the folder is in Trash, and nothing about counts
    {
        let mut st = b.store.lock().unwrap();
        st.refuse_purge = true;
        st.ensure("Empty 2/Inner");
    }
    let e = b.folders.remove_empty_folder(DRIVE, "Empty 2").await.unwrap_err();
    assert!(e.contains("Trash") && !e.contains(" of "), "{e}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_same_file_is_told_by_its_content_not_its_size() {
    let b = bench(Duration::ZERO).await;
    let top = b.dir.path().join("src").join("Box");
    let data = bytes(2_500, 6);
    write(&top.join("x.bin"), &data);
    assert_eq!(b.summary(&b.upload(&top)).await.state, BatchState::Done);
    let dest = b.dir.path().join("down");
    assert_eq!(b.summary(&b.download("Box", &dest)).await.files_done, 1);

    // another file of the same name and size here: it stays as it is, and the
    // drive's file goes beside it
    let mine = bytes(2_500, 7);
    std::fs::write(dest.join("Box/x.bin"), &mine).unwrap();
    let s = b.summary(&b.download("Box", &dest)).await;
    assert_eq!((s.files_done, s.files_skipped), (1, 0), "{s:?}");
    assert_eq!(std::fs::read(dest.join("Box/x.bin")).unwrap(), mine);
    assert_eq!(std::fs::read(dest.join("Box/x (2).bin")).unwrap(), data);
    // again: the copy beside it is the same file
    let s = b.summary(&b.download("Box", &dest)).await;
    assert_eq!((s.files_done, s.files_skipped), (0, 1), "{s:?}");

    // a website upload has no whole-file hash: its pieces' hashes tell
    for f in b.store.lock().unwrap().files.iter_mut() {
        f["manifest"]["fileSha256"] = json!("");
    }
    let s = b.summary(&b.download("Box", &dest)).await;
    assert_eq!((s.files_done, s.files_skipped), (0, 1), "{s:?}");
    std::fs::write(dest.join("Box/x (2).bin"), &mine).unwrap();
    let s = b.summary(&b.download("Box", &dest)).await;
    assert_eq!((s.files_done, s.files_skipped), (1, 0), "{s:?}");
    assert_eq!(std::fs::read(dest.join("Box/x (3).bin")).unwrap(), data);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_users_part_file_is_never_touched() {
    let b = bench(Duration::ZERO).await;
    let top = b.dir.path().join("src").join("Box");
    let data = bytes(2_500, 8);
    write(&top.join("a.bin"), &data);
    assert_eq!(b.summary(&b.upload(&top)).await.state, BatchState::Done);

    let dest = b.dir.path().join("down");
    write(&dest.join("Box/a.bin.part"), b"my own notes");
    let s = b.summary(&b.download("Box", &dest)).await;
    assert_eq!((&s.state, s.files_done), (&BatchState::Done, 1), "{s:?}");
    assert_eq!(std::fs::read(dest.join("Box/a.bin")).unwrap(), data);
    assert_eq!(std::fs::read(dest.join("Box/a.bin.part")).unwrap(), b"my own notes");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_signed_out_download_stops_the_batch_once() {
    let b = bench(Duration::ZERO).await;
    let top = series(&b.dir.path().join("src"));
    assert_eq!(b.summary(&b.upload(&top)).await.state, BatchState::Done);

    // without this vault, every piece comes through the server, which says
    // the sign-in ended
    let (host, folders) = b.other(|a| a.vaults.clear());
    let dest = b.dir.path().join("down");
    let id = folders.download(FolderDownload {
        drive: DRIVE.into(),
        folder_id: None,
        folder: "The Series".into(),
        dest: dest.clone(),
        files_at_once: Some(2),
    });
    let s = summary_of(&host, &id, |_| true).await;
    match &s.state {
        BatchState::Failed { message } => assert_eq!(message, "Please sign in again."),
        other => panic!("{other:?}"),
    }
    // said once, for the batch: no file failed on its own
    assert!(s.failed.is_empty(), "{:?}", s.failed);
    let items = folders.items(&id, 0, 10);
    assert!(
        items
            .iter()
            .all(|i| i.state == ItemState::Stopped || i.state == ItemState::Done),
        "{items:?}"
    );
}

/// The desktop app knows a drive's folders by their paths: an upload into
/// one by path finds its id, and a path the drive doesn't have says so.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_upload_into_a_folder_by_its_path() {
    let b = bench(Duration::ZERO).await;
    let top = series(&b.dir.path().join("src"));
    let first = b.upload(&top);
    assert_eq!(b.summary(&first).await.state, BatchState::Done);

    let extra = b.dir.path().join("extra").join("Extra");
    write(&extra.join("x.bin"), &bytes(10, 9));
    let into = |folder: &str| {
        b.folders.upload(FolderUpload {
            paths: vec![extra.clone()],
            drive: DRIVE.into(),
            parent_id: None,
            folder: folder.into(),
            skip_existing: true,
            files_at_once: None,
        })
    };
    let found = into("The Series/Book 1");
    let found = b.summary(&found).await;
    assert_eq!(found.state, BatchState::Done, "{found:?}");
    assert_eq!(found.files_done, 1);

    let gone = into("No Such Folder");
    match b.summary(&gone).await.state {
        BatchState::Failed { message } => assert_eq!(message, "That folder isn't in the drive anymore."),
        other => panic!("{other:?}"),
    }
}
