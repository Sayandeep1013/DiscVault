//! A fake Discord webhook that keeps what was posted.
#![allow(dead_code)]

use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde_json::json;
use wiremock::{matchers::any, Mock, MockServer, Request, Respond, ResponseTemplate};

pub const TOKEN: &str = "fake-token";

/// One post: filename, bytes, message id.
pub type Post = (String, Vec<u8>, String);

#[derive(Clone, Default)]
pub struct Posts(pub Arc<Mutex<Vec<Post>>>);

/// Message ids whose CDN copy comes back damaged, and CDN fetch counts.
#[derive(Clone, Default)]
pub struct Cdn {
    pub damaged: Arc<Mutex<HashSet<String>>>,
    pub fetches: Arc<Mutex<Vec<String>>>,
    /// Every DELETE, by message id (repeats included).
    pub deletes: Arc<Mutex<Vec<String>>>,
}

impl Posts {
    pub fn names(&self) -> Vec<String> {
        self.0.lock().unwrap().iter().map(|p| p.0.clone()).collect()
    }
    pub fn bytes_of_message(&self, message_id: &str) -> Vec<u8> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|p| p.2 == message_id)
            .map(|p| p.1.clone())
            .unwrap_or_default()
    }
    pub fn bytes_of(&self, name: &str) -> Vec<u8> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|p| p.0 == name)
            .map(|p| p.1.clone())
            .unwrap_or_default()
    }
}

struct FakeDiscord {
    /// The server's real address (wiremock's request URLs omit the port).
    origin: String,
    posts: Posts,
    cdn: Cdn,
    next: AtomicU64,
    delay: Duration,
}

impl Respond for FakeDiscord {
    fn respond(&self, req: &Request) -> ResponseTemplate {
        let path = req.url.path().to_owned();
        if req.method.as_str() == "DELETE" {
            let mid = path.rsplit('/').next().unwrap_or("").to_owned();
            let mut deletes = self.cdn.deletes.lock().unwrap();
            let known = self.posts.0.lock().unwrap().iter().any(|p| p.2 == mid);
            let first = !deletes.contains(&mid);
            deletes.push(mid);
            let answer = if known && first {
                ResponseTemplate::new(204)
            } else {
                ResponseTemplate::new(404).set_body_json(json!({"code": 10008, "message": "Unknown Message"}))
            };
            return answer.set_delay(self.delay);
        }
        if req.method.as_str() == "GET" {
            let posts = self.posts.0.lock().unwrap();
            if let Some(mid) = path.strip_prefix("/cdn/") {
                self.cdn.fetches.lock().unwrap().push(mid.to_owned());
                let Some(p) = posts.iter().find(|p| p.2 == mid) else {
                    return ResponseTemplate::new(404);
                };
                let mut bytes = p.1.clone();
                if self.cdn.damaged.lock().unwrap().contains(mid) {
                    bytes[0] ^= 0xff;
                }
                return ResponseTemplate::new(200).set_body_bytes(bytes).set_delay(self.delay);
            }
            let mid = path.rsplit('/').next().unwrap_or("");
            let Some(p) = posts.iter().find(|p| p.2 == mid) else {
                return ResponseTemplate::new(404).set_body_json(json!({"code": 10008}));
            };
            return ResponseTemplate::new(200).set_body_json(json!({
                "id": p.2,
                "attachments": [{ "id": "1", "size": p.1.len(), "url": format!("{}/cdn/{}", self.origin, p.2) }]
            }));
        }
        let (name, data) = file_part(req);
        let n = self.next.fetch_add(1, Ordering::SeqCst);
        let message_id = format!("{}", 1_000_000 + n);
        self.posts
            .0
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

pub async fn fake_discord(delay: Duration) -> (MockServer, Posts) {
    let (server, posts, _) = fake_discord_with_cdn(delay).await;
    (server, posts)
}

pub async fn fake_discord_with_cdn(delay: Duration) -> (MockServer, Posts, Cdn) {
    let server = MockServer::start().await;
    let posts = Posts::default();
    let cdn = Cdn::default();
    Mock::given(any())
        .respond_with(FakeDiscord {
            origin: server.uri(),
            posts: posts.clone(),
            cdn: cdn.clone(),
            next: AtomicU64::new(0),
            delay,
        })
        .mount(&server)
        .await;
    (server, posts, cdn)
}

/// Waits (up to 10 s) until `done` is true.
pub async fn wait_until(done: impl Fn() -> bool) {
    let give_up = std::time::Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(std::time::Instant::now() < give_up, "waited 10 s for the condition");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}
