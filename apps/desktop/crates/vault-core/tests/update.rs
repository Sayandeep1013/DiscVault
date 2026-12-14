//! Update check against a fake GitHub Releases API (plan A8). The repository
//! also holds CLI releases (`vX.Y.Z`); only `desktop-vX.Y.Z` ones count.

use serde_json::json;
use vault_core::update::{newer_release, Release, UpdateError};
use wiremock::{
    matchers::{header, method, path, query_param},
    Mock, MockServer, ResponseTemplate,
};

const REPO: &str = "owner/app";
const RELEASES: &str = "/repos/owner/app/releases";

async fn github(status: u16, body: serde_json::Value) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(RELEASES))
        .and(query_param("per_page", "30"))
        .and(header("accept", "application/vnd.github+json"))
        .and(header(
            "user-agent",
            concat!("DiscVault-desktop/", env!("CARGO_PKG_VERSION")),
        ))
        .respond_with(ResponseTemplate::new(status).set_body_json(body))
        .mount(&server)
        .await;
    server
}

fn release(tag: &str) -> serde_json::Value {
    json!({
        "tag_name": tag,
        "html_url": format!("https://github.com/owner/app/releases/tag/{tag}"),
        "draft": false,
        "prerelease": false,
    })
}

#[tokio::test]
async fn finds_a_newer_desktop_release_past_cli_releases() {
    let server = github(
        200,
        json!([release("v0.9.0"), release("desktop-v0.2.0"), release("desktop-v0.1.0")]),
    )
    .await;
    let found = newer_release(&server.uri(), REPO, "0.1.0").await.unwrap();
    assert_eq!(
        found,
        Some(Release {
            version: "0.2.0".into(),
            url: "https://github.com/owner/app/releases/tag/desktop-v0.2.0".into(),
        })
    );
}

#[tokio::test]
async fn same_version_is_not_an_update() {
    let server = github(200, json!([release("desktop-v0.1.0")])).await;
    assert_eq!(newer_release(&server.uri(), REPO, "0.1.0").await.unwrap(), None);
}

#[tokio::test]
async fn older_release_is_not_an_update() {
    let server = github(200, json!([release("desktop-v0.0.9")])).await;
    assert_eq!(newer_release(&server.uri(), REPO, "0.1.0").await.unwrap(), None);
}

#[tokio::test]
async fn cli_releases_are_never_desktop_updates() {
    let server = github(200, json!([release("v0.2.0"), release("v1.0.0")])).await;
    assert_eq!(newer_release(&server.uri(), REPO, "0.1.0").await.unwrap(), None);
}

#[tokio::test]
async fn skips_prereleases_and_drafts() {
    let mut pre = release("desktop-v0.9.0");
    pre["prerelease"] = json!(true);
    let mut draft = release("desktop-v0.8.0");
    draft["draft"] = json!(true);
    let server = github(200, json!([pre, draft, release("desktop-v0.1.1")])).await;
    let found = newer_release(&server.uri(), REPO, "0.1.0").await.unwrap().unwrap();
    assert_eq!(found.version, "0.1.1");
}

#[tokio::test]
async fn ignores_tags_that_are_not_versions() {
    let server = github(200, json!([release("desktop-vnightly")])).await;
    assert_eq!(newer_release(&server.uri(), REPO, "0.1.0").await.unwrap(), None);
}

#[tokio::test]
async fn no_releases_yet() {
    let server = github(200, json!([])).await;
    assert_eq!(newer_release(&server.uri(), REPO, "0.1.0").await.unwrap(), None);
    let server = github(404, json!({"message": "Not Found"})).await;
    assert_eq!(newer_release(&server.uri(), REPO, "0.1.0").await.unwrap(), None);
}

#[tokio::test]
async fn github_trouble_is_an_error() {
    let server = github(500, json!({"message": "oops"})).await;
    let err = newer_release(&server.uri(), REPO, "0.1.0").await.unwrap_err();
    assert_eq!(err, UpdateError::Server(500));
    assert!(err.to_string().starts_with("Couldn't check for updates: "));
}
