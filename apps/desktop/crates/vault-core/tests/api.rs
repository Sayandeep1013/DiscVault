//! Server client against a fake DiscVault server (plan C4).

use std::time::{Duration, Instant};

use serde_json::json;
use vault_core::{
    api::{ApiClient, ApiError, PostedBy, Removal, Session},
    Manifest,
};
use wiremock::{
    matchers::{header, method, path, query_param},
    Mock, MockServer, ResponseTemplate,
};

async fn awake_server() -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/health"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .mount(&server)
        .await;
    server
}

fn session() -> Session {
    Session::new("device-token".into())
}

#[tokio::test]
async fn waits_for_a_sleeping_server() {
    let server = MockServer::start().await;
    Mock::given(path("/api/health"))
        .respond_with(ResponseTemplate::new(503))
        .up_to_n_times(2)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(path("/api/health"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&server)
        .await;
    ApiClient::with_base(&server.uri(), Duration::from_secs(10))
        .wake()
        .await
        .unwrap();
    assert_eq!(server.received_requests().await.unwrap().len(), 3);
}

#[tokio::test]
async fn gives_up_after_the_wake_up_wait() {
    let server = MockServer::start().await;
    Mock::given(path("/api/health"))
        .respond_with(ResponseTemplate::new(503))
        .mount(&server)
        .await;
    let started = Instant::now();
    let err = ApiClient::with_base(&server.uri(), Duration::from_millis(1500))
        .wake()
        .await
        .unwrap_err();
    assert_eq!(err, ApiError::Asleep);
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[tokio::test]
async fn reads_the_vault_and_its_webhook() {
    let server = awake_server().await;
    Mock::given(method("GET"))
        .and(path("/api/v2/vault"))
        .and(header("authorization", "Bearer device-token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "vault": {"guildId": "1", "channelId": "2", "webhookId": "3", "connectedAt": "2026-12-14",
                      "webhookUrl": "https://discord.com/api/webhooks/3/tok"},
            "hasBotVault": false, "username": "tester"
        })))
        .mount(&server)
        .await;
    let state = ApiClient::with_base(&server.uri(), Duration::from_secs(5))
        .vault(&session())
        .await
        .unwrap();
    let vault = state.vault.unwrap();
    assert_eq!(vault.channel_id, "2");
    assert_eq!(vault.webhook.unwrap().id(), "3");
    assert_eq!(state.username, "tester");
}

#[tokio::test]
async fn reads_the_library() {
    let server = awake_server().await;
    let manifest: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../packages/core/fixtures/manifests/with-attachment-ids.json"
    ))
    .unwrap();
    Mock::given(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"manifest": manifest, "postedBy": "this-vault", "canDelete": true, "addedAt": "2026-12-14"},
            {"manifest": manifest, "postedBy": "bot", "canDelete": false, "addedAt": "2026-12-13"}
        ]})))
        .mount(&server)
        .await;
    let files = ApiClient::with_base(&server.uri(), Duration::from_secs(5))
        .library(&session())
        .await
        .unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files[0].posted_by, PostedBy::ThisVault);
    assert_eq!(files[1].posted_by, PostedBy::Bot);
    assert_eq!(files[0].manifest.total_chunks, 2);
}

#[tokio::test]
async fn maps_server_answers_to_plain_errors() {
    let server = awake_server().await;
    Mock::given(path("/api/v2/vault"))
        .respond_with(ResponseTemplate::new(401))
        .mount(&server)
        .await;
    Mock::given(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(409).set_body_json(json!({"error": "This file id is already in use."})))
        .mount(&server)
        .await;
    let api = ApiClient::with_base(&server.uri(), Duration::from_secs(5));
    assert_eq!(api.vault(&session()).await.unwrap_err(), ApiError::SignedOut);
    let m = Manifest::parse(include_str!(
        "../../../../../packages/core/fixtures/manifests/web-made.json"
    ))
    .unwrap();
    assert_eq!(
        api.save_file(&session(), &m, None).await.unwrap_err(),
        ApiError::Conflict("This file id is already in use.".into())
    );
}

#[tokio::test]
async fn trades_the_sign_in_code() {
    let server = awake_server().await;
    Mock::given(method("POST"))
        .and(path("/api/auth/desktop/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "new-token", "expiresInDays": 90})))
        .mount(&server)
        .await;
    let s = ApiClient::with_base(&server.uri(), Duration::from_secs(5))
        .exchange_code("code", &"v".repeat(43), "PC")
        .await
        .unwrap();
    assert_eq!(s.secret(), "new-token");
    let sent: serde_json::Value = serde_json::from_slice(&server.received_requests().await.unwrap()[1].body).unwrap();
    assert_eq!(sent["deviceName"], "PC");
}

#[tokio::test]
async fn sign_out_is_done_even_if_already_signed_out() {
    let server = awake_server().await;
    Mock::given(path("/api/auth/logout"))
        .respond_with(ResponseTemplate::new(401))
        .mount(&server)
        .await;
    ApiClient::with_base(&server.uri(), Duration::from_secs(5))
        .sign_out(&session())
        .await
        .unwrap();
}

#[tokio::test]
async fn a_missing_vault_is_not_mistaken_for_a_taken_file_id() {
    let server = awake_server().await;
    Mock::given(method("POST"))
        .and(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(409).set_body_json(json!({"error": "No vault channel connected"})))
        .mount(&server)
        .await;
    let api = ApiClient::with_base(&server.uri(), Duration::from_secs(5));
    let m = Manifest::parse(include_str!(
        "../../../../../packages/core/fixtures/manifests/cli-made.json"
    ))
    .unwrap();
    assert_eq!(
        api.save_file(&session(), &m, None).await.unwrap_err(),
        ApiError::NoVault
    );
}

#[tokio::test]
async fn repeats_a_request_while_the_server_restarts() {
    let server = awake_server().await;
    Mock::given(path("/api/v2/vault"))
        .respond_with(ResponseTemplate::new(503))
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(path("/api/v2/vault"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"vault": null, "hasBotVault": false, "username": "river"})),
        )
        .mount(&server)
        .await;
    let api = ApiClient::with_base(&server.uri(), Duration::from_secs(5)).with_retry_pause(Duration::from_millis(5));
    assert_eq!(api.vault(&session()).await.unwrap().username, "river");
}

#[tokio::test]
async fn the_session_token_never_appears_in_errors() {
    let token = "device-token";
    // the server echoes the token back in its error text
    let server = awake_server().await;
    Mock::given(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(400).set_body_json(json!({"error": format!("bad token {token}")})))
        .mount(&server)
        .await;
    let api = ApiClient::with_base(&server.uri(), Duration::from_secs(5));
    let err = api.library(&session()).await.unwrap_err();
    for text in [err.to_string(), format!("{err:?}")] {
        assert!(!text.contains(token), "{text}");
    }

    // no server at all: the connection error must not carry it either
    let closed = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let api = ApiClient::with_base(&format!("http://127.0.0.1:{closed}"), Duration::from_millis(300));
    let err = api.library(&session()).await.unwrap_err();
    assert!(!format!("{err} {err:?}").contains(token));
}

#[tokio::test]
async fn deleting_says_who_removes_the_pieces() {
    let server = awake_server().await;
    Mock::given(method("DELETE"))
        .and(path("/api/v2/files/mine_1"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "removedBy": "app", "messageIds": ["100", "101"]})),
        )
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/v2/files/old_1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true, "removedBy": "server"})))
        .mount(&server)
        .await;
    let api = ApiClient::with_base(&server.uri(), Duration::from_secs(5));
    assert_eq!(
        api.delete_file(&session(), "mine_1").await.unwrap(),
        Removal::ByApp(vec!["100".into(), "101".into()])
    );
    assert_eq!(api.delete_file(&session(), "old_1").await.unwrap(), Removal::ByServer);
}

#[tokio::test]
async fn asks_the_server_for_one_piece_link() {
    let server = awake_server().await;
    Mock::given(method("GET"))
        .and(path("/api/v2/files/old_1/links"))
        .and(query_param("from", "4"))
        .and(query_param("count", "1"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"links": [{"index": 4, "url": "https://cdn.example/4"}]})),
        )
        .mount(&server)
        .await;
    let api = ApiClient::with_base(&server.uri(), Duration::from_secs(5));
    assert_eq!(
        api.piece_link(&session(), "old_1", 4).await.unwrap(),
        "https://cdn.example/4"
    );
}

#[tokio::test]
async fn a_file_id_that_isnt_one_never_reaches_a_url() {
    let server = awake_server().await;
    let api = ApiClient::with_base(&server.uri(), Duration::from_secs(5));
    for bad in ["../vault", "a/b", "", "x?y"] {
        assert!(
            matches!(api.delete_file(&session(), bad).await, Err(ApiError::Refused(_))),
            "{bad}"
        );
    }
    let asked = server.received_requests().await.unwrap();
    assert!(asked.iter().all(|r| r.url.path() == "/api/health"));
}
