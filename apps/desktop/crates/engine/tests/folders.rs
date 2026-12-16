//! Whole-folder upload and download (T3) against a fake DiscVault server and a
//! fake Discord: a 3-level tree goes up, comes back down byte for byte, and a
//! second run of either skips what is already there. Stop carries on later;
//! cancel removes what half-sent files put in Discord.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use discvault_engine::{
    folders::{Access, Batches, Folders, Host},
    model::{BatchState, BatchSummary, FolderDownload, FolderEvent, FolderUpload, ItemState},
};
use serde_json::{json, Value};
use vault_core::{
    api::{ApiClient, Role, Server, Session, VaultInfo},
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
                st.next += 1;
                let n = st.next;
                let folder = b["folder"].as_str().unwrap_or("").to_owned();
                st.files.push(json!({
                    "manifest": b["manifest"], "postedBy": "this-vault", "canDelete": true, "canEdit": true,
                    "addedAt": format!("2026-12-16T00:{:02}:{:02}Z", n / 60, n % 60),
                    "serverId": DRIVE, "folder": folder, "webhookId": HOOK,
                }));
                ResponseTemplate::new(200).set_body_json(json!({ "ok": true }))
            }
            ("GET", "/api/v2/files") => ResponseTemplate::new(200).set_body_json(json!({ "files": st.files })),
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
    delay: Duration,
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
                    return ResponseTemplate::new(200).set_body_bytes(p.1.clone());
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
}

impl Host for TestHost {
    fn access(&self) -> Result<Access, String> {
        Ok(self.access.clone())
    }
    fn emit(&self, event: FolderEvent) {
        self.events.lock().unwrap().push(event);
    }
    fn batches(&self) -> &Batches {
        &self.batches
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
    let host = Arc::new(TestHost {
        access,
        events: Mutex::new(Vec::new()),
        batches: Batches::default(),
    });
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

impl Bench {
    /// Waits (up to 30 s) for the batch's summary.
    async fn summary(&self, batch: &str) -> BatchSummary {
        let give_up = Instant::now() + Duration::from_secs(30);
        loop {
            let found = self.host.events.lock().unwrap().iter().find_map(|e| match e {
                FolderEvent::Summary(s) if s.batch == batch => Some(s.clone()),
                _ => None,
            });
            if let Some(s) = found {
                return s;
            }
            assert!(Instant::now() < give_up, "no summary for {batch} in 30 s");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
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
    let host = Arc::new(TestHost {
        access,
        events: Mutex::new(Vec::new()),
        batches: Batches::default(),
    });
    let folders = Folders::new(host.clone(), tokio::runtime::Handle::current());
    let id = folders.upload(FolderUpload {
        paths: vec![top],
        drive: DRIVE.into(),
        parent_id: None,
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
