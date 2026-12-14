//! Webhook client against a fake Discord (plan C3).

use std::{
    io,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use serde_json::json;
use vault_core::webhook::{ClientEvent, WebhookClient, WebhookError, WebhookUrl};
use wiremock::{
    matchers::{method, path},
    Mock, MockServer, ResponseTemplate,
};

const SECRET: &str = "SeCrEt-Webhook_Token.42";
const PATH: &str = "/webhooks/123/SeCrEt-Webhook_Token.42";

fn hook() -> WebhookUrl {
    WebhookUrl::parse(&format!("https://discord.com/api/webhooks/123/{SECRET}")).unwrap()
}

fn client(server: &MockServer, at_once: usize) -> WebhookClient {
    WebhookClient::with_api(&server.uri(), at_once).with_backoff_base(Duration::from_millis(1))
}

fn posted(size: usize) -> ResponseTemplate {
    ResponseTemplate::new(200).set_body_json(json!({
        "id": "111",
        "attachments": [{ "id": "222", "size": size, "url": "https://cdn.example/file?ex=1" }]
    }))
}

/// Collects everything logged while the guard is alive.
#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);
impl io::Write for Logs {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl Logs {
    fn capture(&self) -> tracing::subscriber::DefaultGuard {
        let me = self.clone();
        let sub = tracing_subscriber::fmt()
            .with_writer(move || me.clone())
            .with_max_level(tracing::Level::TRACE)
            .finish();
        tracing::subscriber::set_default(sub)
    }
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

#[tokio::test]
async fn posts_silently_and_returns_ids() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path(PATH))
        .respond_with(posted(5))
        .mount(&server)
        .await;

    let piece = client(&server, 2)
        .post_file(
            &hook(),
            "vv_x.part000000.bin",
            b"hello".to_vec(),
            "application/octet-stream",
        )
        .await
        .unwrap();
    assert_eq!(
        (piece.message_id.as_str(), piece.attachment_id.as_str(), piece.size),
        ("111", "222", 5)
    );

    let req = &server.received_requests().await.unwrap()[0];
    assert_eq!(req.url.query(), Some("wait=true"));
    let body = String::from_utf8_lossy(&req.body);
    assert!(body.contains(r#""flags":4096"#), "{body}");
    assert!(body.contains(r#""parse":[]"#));
    assert!(body.contains(r#"name="files[0]"; filename="vv_x.part000000.bin""#));
    assert!(body.contains("hello"));
}

#[tokio::test]
async fn follows_a_429_then_succeeds() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path(PATH))
        .respond_with(
            ResponseTemplate::new(429)
                .set_body_json(json!({"message": "You are being rate limited.", "retry_after": 0.05, "global": false})),
        )
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(PATH))
        .respond_with(posted(2))
        .mount(&server)
        .await;

    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let started = Instant::now();
    client(&server, 1)
        .on_event(move |e| ev.lock().unwrap().push(e))
        .post_file(&hook(), "a.bin", b"ab".to_vec(), "application/octet-stream")
        .await
        .unwrap();
    assert!(started.elapsed() >= Duration::from_millis(45));
    assert_eq!(events.lock().unwrap()[0], ClientEvent::SlowingDown { for_secs: 0.05 });
}

#[tokio::test]
async fn retries_server_errors_then_succeeds() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path(PATH))
        .respond_with(ResponseTemplate::new(502))
        .up_to_n_times(2)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(PATH))
        .respond_with(posted(1))
        .mount(&server)
        .await;
    client(&server, 1)
        .post_file(&hook(), "a.bin", b"a".to_vec(), "application/octet-stream")
        .await
        .unwrap();
    assert_eq!(server.received_requests().await.unwrap().len(), 3);
}

#[tokio::test]
async fn a_deleted_webhook_is_gone() {
    for body in [json!({"code": 10015, "message": "Unknown Webhook"}), json!({})] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(404).set_body_json(body))
            .mount(&server)
            .await;
        let err = client(&server, 1)
            .post_file(&hook(), "a.bin", b"a".to_vec(), "application/octet-stream")
            .await
            .unwrap_err();
        assert_eq!(err, WebhookError::Gone);
    }
}

#[tokio::test]
async fn deleting_a_message_that_is_already_gone_is_fine() {
    let server = MockServer::start().await;
    Mock::given(method("DELETE"))
        .and(path(format!("{PATH}/messages/111")))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({"code": 10008, "message": "Unknown Message"})))
        .mount(&server)
        .await;
    client(&server, 1).delete_message(&hook(), "111").await.unwrap();
}

#[tokio::test]
async fn a_short_upload_is_caught() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).respond_with(posted(3)).mount(&server).await;
    let err = client(&server, 1)
        .post_file(&hook(), "a.bin", b"abcd".to_vec(), "application/octet-stream")
        .await
        .unwrap_err();
    assert!(matches!(err, WebhookError::BadResponse(_)), "{err:?}");
}

#[tokio::test]
async fn fetches_a_fresh_link() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(format!("{PATH}/messages/111")))
        .respond_with(posted(9))
        .mount(&server)
        .await;
    let link = client(&server, 1).fresh_link(&hook(), "111").await.unwrap();
    assert_eq!(link.url, "https://cdn.example/file?ex=1");
    assert!(matches!(
        client(&server, 1).fresh_link(&hook(), "../x").await,
        Err(WebhookError::BadResponse(_))
    ));
}

#[tokio::test]
async fn waits_when_the_bucket_is_empty() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(
            posted(1)
                .insert_header("x-ratelimit-remaining", "0")
                .insert_header("x-ratelimit-reset-after", "0.2"),
        )
        .mount(&server)
        .await;
    let c = client(&server, 1);
    c.post_file(&hook(), "a.bin", b"a".to_vec(), "x/y").await.unwrap();
    let started = Instant::now();
    c.post_file(&hook(), "b.bin", b"b".to_vec(), "x/y").await.unwrap();
    assert!(
        started.elapsed() >= Duration::from_millis(180),
        "{:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn pieces_at_once_caps_requests_in_flight() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(posted(1).set_delay(Duration::from_millis(100)))
        .mount(&server)
        .await;
    let c = Arc::new(client(&server, 1));
    let started = Instant::now();
    let tasks: Vec<_> = (0..3)
        .map(|i| {
            let c = c.clone();
            tokio::spawn(async move { c.post_file(&hook(), &format!("{i}.bin"), b"a".to_vec(), "x/y").await })
        })
        .collect();
    for t in tasks {
        t.await.unwrap().unwrap();
    }
    assert!(
        started.elapsed() >= Duration::from_millis(290),
        "{:?}",
        started.elapsed()
    );
}

/// Plan C3: after every kind of failure, no token in errors or logs.
#[tokio::test]
async fn no_token_in_errors_or_logs() {
    let logs = Logs::default();
    let _guard = logs.capture();
    let mut errors = Vec::new();

    let cases = [
        ResponseTemplate::new(429).set_body_json(json!({"retry_after": 0.001})),
        ResponseTemplate::new(500),
        ResponseTemplate::new(404).set_body_json(json!({"code": 10015})),
        ResponseTemplate::new(400)
            .set_body_json(json!({"code": 50035, "message": format!("bad /webhooks/123/{SECRET} {SECRET}")})),
        ResponseTemplate::new(200).set_body_string(format!("not json {SECRET}")),
    ];
    for template in cases {
        let server = MockServer::start().await;
        Mock::given(method("POST")).respond_with(template).mount(&server).await;
        errors.push(
            client(&server, 1)
                .post_file(&hook(), "a.bin", b"a".to_vec(), "x/y")
                .await
                .unwrap_err(),
        );
    }
    // the network itself fails: a port nothing listens on (wiremock keeps dropped servers alive)
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let c = WebhookClient::with_api(&format!("http://127.0.0.1:{port}"), 1).with_backoff_base(Duration::from_millis(1));
    errors.push(c.post_file(&hook(), "a.bin", b"a".to_vec(), "x/y").await.unwrap_err());

    assert_eq!(errors.len(), 6);
    assert!(matches!(errors[5], WebhookError::Network(_)), "{:?}", errors[5]);
    for e in &errors {
        let shown = format!("{e} {e:?}");
        assert!(!shown.contains(SECRET), "token leaked in error: {shown}");
    }
    let logged = logs.text();
    assert!(logged.contains("123"), "expected the webhook id in logs: {logged}");
    assert!(!logged.contains(SECRET), "token leaked in logs: {logged}");
}
