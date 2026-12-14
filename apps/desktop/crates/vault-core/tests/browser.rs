//! Sign in and Pick the channel with a stand-in browser (plan C7).

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde_json::json;
use vault_core::{
    api::ApiClient,
    browser::{challenge_for, pick_channel, sign_in, FlowError},
};
use wiremock::{
    matchers::{method, path},
    Mock, MockServer, ResponseTemplate,
};

async fn server() -> MockServer {
    let s = MockServer::start().await;
    Mock::given(path("/api/health"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&s)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/auth/desktop/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "device-token"})))
        .mount(&s)
        .await;
    s
}

fn query(url: &str) -> HashMap<String, String> {
    url.split_once('?')
        .map(|(_, q)| {
            q.split('&')
                .filter_map(|kv| kv.split_once('='))
                .map(|(k, v)| (k.into(), v.into()))
                .collect()
        })
        .unwrap_or_default()
}

/// A browser that visits the given loopback paths in order, after a short pause.
fn browser(opened: Arc<Mutex<String>>, visits: Vec<String>) -> impl Fn(&str) + Sync {
    move |url: &str| {
        *opened.lock().unwrap() = url.to_owned();
        let q = query(url);
        let port = q["port"].clone();
        let state = q["state"].clone();
        let visits = visits.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let http = reqwest::Client::new();
            for v in visits {
                let v = v.replace("{state}", &state);
                let _ = http.get(format!("http://127.0.0.1:{port}{v}")).send().await;
            }
        });
    }
}

#[tokio::test]
async fn sign_in_end_to_end_with_pkce() {
    let s = server().await;
    let api = ApiClient::with_base(&s.uri(), Duration::from_secs(5));
    let opened = Arc::new(Mutex::new(String::new()));
    let open = browser(
        opened.clone(),
        vec![
            "/favicon.ico".into(),
            "/callback?code=stale&state=old-tab-state".into(),
            "/callback?code=the-code&state={state}".into(),
        ],
    );
    let session = sign_in(
        &api,
        &open,
        "Test PC",
        Duration::from_secs(10),
        Arc::new(AtomicBool::new(false)),
    )
    .await
    .unwrap();
    assert_eq!(session.secret(), "device-token");

    let url = opened.lock().unwrap().clone();
    assert!(
        url.starts_with(&format!("{}/api/auth/desktop/start?", s.uri())),
        "{url}"
    );
    let q = query(&url);
    assert_eq!(q["method"], "S256");
    let reqs = s.received_requests().await.unwrap();
    let token_req = reqs.iter().find(|r| r.url.path() == "/api/auth/desktop/token").unwrap();
    let body: serde_json::Value = serde_json::from_slice(&token_req.body).unwrap();
    assert_eq!(body["code"], "the-code", "the old tab's code must be ignored");
    assert_eq!(challenge_for(body["verifier"].as_str().unwrap()), q["challenge"]);
}

#[tokio::test]
async fn cancel_on_discords_screen() {
    let s = server().await;
    let api = ApiClient::with_base(&s.uri(), Duration::from_secs(5));
    let open = browser(
        Arc::default(),
        vec!["/callback?error=access_denied&state={state}".into()],
    );
    let err = sign_in(
        &api,
        &open,
        "PC",
        Duration::from_secs(10),
        Arc::new(AtomicBool::new(false)),
    )
    .await
    .unwrap_err();
    assert_eq!(err, FlowError::Denied);
}

#[tokio::test]
async fn gives_up_when_the_browser_never_comes_back() {
    let s = server().await;
    let api = ApiClient::with_base(&s.uri(), Duration::from_secs(5));
    let err = sign_in(
        &api,
        &|_| {},
        "PC",
        Duration::from_millis(400),
        Arc::new(AtomicBool::new(false)),
    )
    .await
    .unwrap_err();
    assert_eq!(err, FlowError::TimedOut);
}

#[tokio::test]
async fn the_user_can_cancel_the_wait() {
    let s = server().await;
    let api = ApiClient::with_base(&s.uri(), Duration::from_secs(5));
    let cancel = Arc::new(AtomicBool::new(false));
    let c = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        c.store(true, Ordering::SeqCst);
    });
    let started = std::time::Instant::now();
    let err = sign_in(&api, &|_| {}, "PC", Duration::from_secs(60), cancel)
        .await
        .unwrap_err();
    assert_eq!(err, FlowError::Cancelled);
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[tokio::test]
async fn pick_the_channel_outcomes() {
    let s = server().await;
    let api = ApiClient::with_base(&s.uri(), Duration::from_secs(5));
    let cases = [
        ("connected=1", Ok(())),
        ("error=wrong_account", Err(FlowError::WrongAccount)),
        ("error=no_channel", Err(FlowError::NoChannel)),
        ("error=access_denied", Err(FlowError::Denied)),
        ("error=discord_busy&wait=34", Err(FlowError::DiscordBusy(Some(34)))),
        ("error=discord_busy", Err(FlowError::DiscordBusy(None))),
    ];
    for (answer, expected) in cases {
        let opened = Arc::new(Mutex::new(String::new()));
        let open = browser(opened.clone(), vec![format!("/callback?{answer}&state={{state}}")]);
        let got = pick_channel(
            &api,
            "42",
            &open,
            Duration::from_secs(10),
            Arc::new(AtomicBool::new(false)),
        )
        .await;
        assert_eq!(got, expected, "{answer}");
        let url = opened.lock().unwrap().clone();
        assert!(
            url.contains("/api/vault/connect?return=desktop&port=") && url.ends_with("&uid=42"),
            "{url}"
        );
    }
}

#[test]
fn the_busy_message_names_the_wait_and_says_the_account_is_fine() {
    assert_eq!(
        FlowError::DiscordBusy(Some(34)).to_string(),
        "Discord is turning away DiscVault's server for a short while. Your account is fine. Try again in about 34 minutes."
    );
    assert!(FlowError::DiscordBusy(Some(1))
        .to_string()
        .ends_with("in about 1 minute."));
    assert!(FlowError::DiscordBusy(None).to_string().ends_with("in a few minutes."));
}
