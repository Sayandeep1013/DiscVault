//! A fake Discord webhook that keeps what was posted.
#![allow(dead_code)]

use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde_json::json;
use wiremock::{matchers::method, Mock, MockServer, Request, Respond, ResponseTemplate};

pub const TOKEN: &str = "fake-token";

#[derive(Clone, Default)]
pub struct Posts(pub Arc<Mutex<Vec<(String, Vec<u8>, String)>>>); // (filename, bytes, message id)

impl Posts {
    pub fn names(&self) -> Vec<String> {
        self.0.lock().unwrap().iter().map(|p| p.0.clone()).collect()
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
    posts: Posts,
    next: AtomicU64,
    delay: Duration,
}

impl Respond for FakeDiscord {
    fn respond(&self, req: &Request) -> ResponseTemplate {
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
    let server = MockServer::start().await;
    let posts = Posts::default();
    Mock::given(method("POST"))
        .respond_with(FakeDiscord {
            posts: posts.clone(),
            next: AtomicU64::new(0),
            delay,
        })
        .mount(&server)
        .await;
    (server, posts)
}
