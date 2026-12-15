//! Shared servers against a fake DiscVault server (sharing plan A1, A3-A5):
//! servers, members, invites, folders, uploads into the right Discord server.

mod common;

use std::{
    sync::{atomic::AtomicBool, Arc},
    time::Duration,
};

use common::{fake_discord, TOKEN};
use serde_json::{json, Value};
use vault_core::{
    api::{direct_webhook, vault_for_guild, ApiClient, ApiError, PostedBy, Role, Session},
    download::{DownloadEngine, WebhookLinks},
    upload::UploadEngine,
    webhook::{WebhookClient, WebhookUrl},
};
use wiremock::{
    matchers::{body_json, header, method, path},
    Mock, MockServer, Request, ResponseTemplate,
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

fn api(server: &MockServer) -> ApiClient {
    ApiClient::with_base(&server.uri(), Duration::from_secs(5))
}

fn manifest() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../packages/core/fixtures/manifests/with-attachment-ids.json"
    ))
    .unwrap()
}

fn no_progress(_: vault_core::upload::Progress) {}

/// Requests the app sent, health checks left out.
async fn asked(server: &MockServer) -> Vec<Request> {
    server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|r| r.url.path() != "/api/health")
        .collect()
}

// ------------------------------------------------------------ an older server

#[tokio::test]
async fn an_older_server_still_works() {
    let server = awake_server().await;
    Mock::given(path("/api/v2/vault"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "vault": {"guildId": "1", "channelId": "2", "webhookId": "3", "connectedAt": "2026-12-14",
                      "webhookUrl": "https://discord.com/api/webhooks/3/tok"},
            "hasBotVault": false, "username": "tester"
        })))
        .mount(&server)
        .await;
    Mock::given(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"manifest": manifest(), "postedBy": "this-vault", "canDelete": true, "addedAt": "2026-12-14"}
        ]})))
        .mount(&server)
        .await;
    // no shared-server routes: a plain 404 page
    Mock::given(path("/api/v2/servers"))
        .respond_with(ResponseTemplate::new(404).set_body_string("<html>Not found</html>"))
        .mount(&server)
        .await;
    let api = api(&server);
    let state = api.vault(&session()).await.unwrap();
    let vaults = state.all();
    assert_eq!(vaults.len(), 1, "the one vault stands for all of them");
    let files = api.library(&session()).await.unwrap();
    let f = &files[0];
    assert_eq!((f.server_id.as_deref(), f.folder.as_str()), (None, ""));
    assert_eq!(
        (f.uploader.as_ref(), f.webhook_id.as_deref(), f.can_edit),
        (None, None, false)
    );
    assert_eq!(
        direct_webhook(f, &vaults).map(|w| w.id()),
        Some("3"),
        "this vault's file is still fetched directly"
    );
    assert!(matches!(api.servers(&session()).await, Err(ApiError::NotFound(_))));
}

// ------------------------------------------------------------ A1: new fields

#[tokio::test]
async fn reads_servers_vaults_and_file_places() {
    let server = awake_server().await;
    Mock::given(method("GET"))
        .and(path("/api/v2/servers"))
        .and(header("authorization", "Bearer device-token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"servers": [
            {"id": "sp_aaaaaaaaaaaa", "guildId": "701", "name": "River's server", "role": "owner",
             "canUpload": true, "memberCount": 3, "fileCount": 12, "totalBytes": 30000000000u64},
            {"id": "sp_bbbbbbbbbbbb", "guildId": "702", "name": "Film club", "role": "member",
             "canUpload": false, "memberCount": 9, "fileCount": 40, "totalBytes": 5, "somethingNew": 1}
        ]})))
        .mount(&server)
        .await;
    Mock::given(path("/api/v2/vault"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "vault": {"guildId": "701", "channelId": "2", "webhookId": "31", "connectedAt": "2026-12-14"},
            "hasBotVault": false, "username": "river",
            "vaults": [
                {"guildId": "701", "channelId": "2", "webhookId": "31", "connectedAt": "2026-12-14",
                 "serverId": "sp_aaaaaaaaaaaa", "webhookUrl": "https://discord.com/api/webhooks/31/tok1"},
                {"guildId": "703", "channelId": "4", "webhookId": "32", "connectedAt": "2026-12-10",
                 "serverId": "sp_cccccccccccc", "webhookUrl": "https://discord.com/api/webhooks/32/tok2"}
            ]
        })))
        .mount(&server)
        .await;
    Mock::given(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"manifest": manifest(), "postedBy": "this-vault", "canDelete": true, "addedAt": "2026-12-14",
             "serverId": "sp_aaaaaaaaaaaa", "folder": "Movies/2024", "uploader": {"id": "1", "name": "river"},
             "webhookId": "32", "canEdit": true},
            {"manifest": manifest(), "postedBy": "someone-else", "canDelete": false, "addedAt": "2026-12-13",
             "serverId": "sp_bbbbbbbbbbbb", "folder": "", "uploader": {"id": "2", "name": "Mira"},
             "webhookId": "99", "canEdit": false},
            {"manifest": manifest(), "postedBy": "bot", "canDelete": false, "addedAt": "2026-12-12",
             "serverId": "sp_bbbbbbbbbbbb", "uploader": null, "webhookId": null}
        ]})))
        .mount(&server)
        .await;
    let api = api(&server);

    let servers = api.servers(&session()).await.unwrap();
    assert_eq!(servers.len(), 2);
    assert_eq!(
        (servers[0].name.as_str(), servers[0].role, servers[0].can_upload),
        ("River's server", Role::Owner, true)
    );
    assert_eq!(
        (servers[1].role, servers[1].member_count, servers[1].file_count),
        (Role::Member, 9, 40)
    );
    assert_eq!(servers[0].total_bytes, 30_000_000_000);

    let vaults = api.vault(&session()).await.unwrap().all();
    assert_eq!(vaults.len(), 2);
    assert_eq!(vaults[1].server_id.as_deref(), Some("sp_cccccccccccc"));
    assert_eq!(
        vault_for_guild(&vaults, "703").map(|v| v.webhook_id.as_str()),
        Some("32")
    );
    assert!(
        vault_for_guild(&vaults, "702").is_none(),
        "no vault there: can't upload"
    );

    let files = api.library(&session()).await.unwrap();
    assert_eq!(files[0].folder, "Movies/2024");
    assert_eq!(files[0].uploader.as_ref().map(|u| u.name.as_str()), Some("river"));
    assert!(files[0].can_edit);
    assert_eq!(
        files[1].posted_by,
        PostedBy::Other,
        "an unknown poster is read, not refused"
    );
    // fetched directly only when its webhook is one of this account's vaults
    assert_eq!(direct_webhook(&files[0], &vaults).map(|w| w.id()), Some("32"));
    assert!(direct_webhook(&files[1], &vaults).is_none());
    assert!(direct_webhook(&files[2], &vaults).is_none());
}

// ------------------------------------------------------------ A3: members, invites

#[tokio::test]
async fn members_remove_and_leave() {
    let server = awake_server().await;
    Mock::given(method("GET"))
        .and(path("/api/v2/servers/sp_aaaaaaaaaaaa/members"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"members": [
            {"userId": "1", "name": "river", "avatarUrl": null, "role": "owner", "canUpload": true,
             "joinedAt": "2026-12-01T10:00:00Z"},
            {"userId": "2", "name": "Mira", "avatarUrl": "https://cdn.example/a.png", "role": "member",
             "canUpload": false, "joinedAt": "2026-12-15T10:00:00Z"}
        ]})))
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/v2/servers/sp_aaaaaaaaaaaa/members/2"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/v2/servers/sp_aaaaaaaaaaaa/members/1"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({"error": "The owner can't leave."})))
        .mount(&server)
        .await;
    let api = api(&server);
    let members = api.members(&session(), "sp_aaaaaaaaaaaa").await.unwrap();
    assert_eq!(members.len(), 2);
    assert_eq!((members[0].role, members[1].role), (Role::Owner, Role::Member));
    assert_eq!(members[1].avatar_url.as_deref(), Some("https://cdn.example/a.png"));
    api.remove_member(&session(), "sp_aaaaaaaaaaaa", "2").await.unwrap();
    assert_eq!(
        api.remove_member(&session(), "sp_aaaaaaaaaaaa", "1").await.unwrap_err(),
        ApiError::Forbidden("The owner can't leave.".into())
    );
    // ids that aren't ids never reach a URL
    assert!(api.members(&session(), "../files").await.is_err());
    assert!(api.remove_member(&session(), "sp_a", "1/../2").await.is_err());
    assert_eq!(asked(&server).await.len(), 3);
}

#[tokio::test]
async fn makes_lists_and_revokes_invites() {
    let server = awake_server().await;
    let made = json!({"invite": {"hint": "Ab3_", "createdAt": "2026-12-16T10:00:00Z",
        "expiresAt": "2026-12-23T10:00:00Z", "maxUses": null, "uses": 0,
        "code": "Ab3_x-9QzPq1", "url": "https://dv.example/join/Ab3_x-9QzPq1"}});
    Mock::given(method("POST"))
        .and(path("/api/v2/servers/sp_aaaaaaaaaaaa/invites"))
        .and(body_json(json!({"expiresInDays": 7, "maxUses": null})))
        .respond_with(ResponseTemplate::new(200).set_body_json(made.clone()))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v2/servers/sp_aaaaaaaaaaaa/invites"))
        .and(body_json(json!({"expiresInDays": null, "maxUses": null})))
        .respond_with(ResponseTemplate::new(200).set_body_json(made))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/v2/servers/sp_aaaaaaaaaaaa/invites"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"invites": [
            {"hint": "Ab3_", "createdAt": "2026-12-16T10:00:00Z", "expiresAt": null, "maxUses": 5, "uses": 2}
        ]})))
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/v2/servers/sp_aaaaaaaaaaaa/invites/Ab3_"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .mount(&server)
        .await;
    let api = api(&server);
    let week = api
        .create_invite(&session(), "sp_aaaaaaaaaaaa", Some(7), None)
        .await
        .unwrap();
    assert_eq!(week.url, "https://dv.example/join/Ab3_x-9QzPq1");
    assert_eq!(week.invite.expires_at.as_deref(), Some("2026-12-23T10:00:00Z"));
    assert!(!format!("{week:?}").contains("x-9QzPq1"), "printing it hides the code");
    // never: null is sent, not left out (left out means the 7-day default)
    api.create_invite(&session(), "sp_aaaaaaaaaaaa", None, None)
        .await
        .unwrap();
    let live = api.invites(&session(), "sp_aaaaaaaaaaaa").await.unwrap();
    assert_eq!(
        (live[0].hint.as_str(), live[0].max_uses, live[0].uses),
        ("Ab3_", Some(5), 2)
    );
    api.revoke_invite(&session(), "sp_aaaaaaaaaaaa", "Ab3_").await.unwrap();
}

#[tokio::test]
async fn previews_and_accepts_an_invite() {
    let server = awake_server().await;
    Mock::given(method("GET"))
        .and(path("/api/v2/invites/Ab3_x-9QzPq1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"server":
            {"name": "Film club", "ownerName": "Mira", "memberCount": 9, "fileCount": 40}})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v2/invites/Ab3_x-9QzPq1/accept"))
        .and(header("authorization", "Bearer device-token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"server":
            {"id": "sp_bbbbbbbbbbbb", "guildId": "702", "name": "Film club", "role": "member",
             "canUpload": false, "memberCount": 10, "fileCount": 40, "totalBytes": 5}})))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/v2/invites/Zz9_expired0"))
        .respond_with(
            ResponseTemplate::new(404).set_body_json(json!({"error": "This invite is invalid or has expired"})),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v2/invites/Rm0_removed0/accept"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({"error": "You were removed from this server"})))
        .mount(&server)
        .await;
    let api = api(&server);
    let preview = api.invite_preview("Ab3_x-9QzPq1").await.unwrap();
    assert_eq!(
        (preview.name.as_str(), preview.owner_name.as_str(), preview.member_count),
        ("Film club", "Mira", 9)
    );
    let preview_request = asked(&server).await.remove(0);
    assert!(
        !preview_request.headers.contains_key("authorization"),
        "the preview needs no sign-in"
    );
    let joined = api.accept_invite(&session(), "Ab3_x-9QzPq1").await.unwrap();
    assert_eq!((joined.id.as_str(), joined.role), ("sp_bbbbbbbbbbbb", Role::Member));
    assert_eq!(
        api.invite_preview("Zz9_expired0").await.unwrap_err(),
        ApiError::NotFound("This invite is invalid or has expired".into())
    );
    assert_eq!(
        api.accept_invite(&session(), "Rm0_removed0").await.unwrap_err(),
        ApiError::Forbidden("You were removed from this server".into())
    );
}

#[tokio::test]
async fn an_invite_code_never_appears_in_errors() {
    let code = "Se3_cret-Cod";
    let server = awake_server().await;
    // the server echoes the code back in its error text
    Mock::given(path(format!("/api/v2/invites/{code}")))
        .respond_with(ResponseTemplate::new(400).set_body_json(json!({"error": format!("bad invite {code}")})))
        .mount(&server)
        .await;
    Mock::given(path(format!("/api/v2/invites/{code}/accept")))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({"error": format!("oops {code}")})))
        .mount(&server)
        .await;
    let api = api(&server).with_retry_pause(Duration::from_millis(5));
    let errors = [
        api.invite_preview(code).await.unwrap_err(),
        api.accept_invite(&session(), code).await.unwrap_err(),
    ];
    for err in errors {
        let text = format!("{err} {err:?}");
        assert!(!text.contains(code), "{text}");
    }

    // no server at all: the connection error must not carry it either
    let closed = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let api = ApiClient::with_base(&format!("http://127.0.0.1:{closed}"), Duration::from_millis(300));
    let err = api.invite_preview(code).await.unwrap_err();
    assert!(!format!("{err} {err:?}").contains(code));
}

// ------------------------------------------------------------ A5: move and rename

#[tokio::test]
async fn moves_and_renames_a_file() {
    let server = awake_server().await;
    Mock::given(method("PATCH"))
        .and(path("/api/v2/files/vv_a1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .mount(&server)
        .await;
    Mock::given(method("PATCH"))
        .and(path("/api/v2/files/vv_theirs"))
        .respond_with(
            ResponseTemplate::new(403)
                .set_body_json(json!({"error": "Only the uploader or the server's owner can change this file."})),
        )
        .mount(&server)
        .await;
    let api = api(&server);
    api.edit_file(&session(), "vv_a1", Some("Goa 2026.mp4"), Some("Movies/2026"))
        .await
        .unwrap();
    api.edit_file(&session(), "vv_a1", None, Some("")).await.unwrap();
    api.edit_file(&session(), "vv_a1", Some("Goa.mp4"), None).await.unwrap();
    assert!(matches!(
        api.edit_file(&session(), "vv_theirs", Some("x"), None).await,
        Err(ApiError::Forbidden(_))
    ));
    let bodies: Vec<Value> = asked(&server)
        .await
        .iter()
        .take(3)
        .map(|r| serde_json::from_slice(&r.body).unwrap())
        .collect();
    assert_eq!(bodies[0], json!({"title": "Goa 2026.mp4", "folder": "Movies/2026"}));
    assert_eq!(
        bodies[1],
        json!({"folder": ""}),
        "moving to the top level sends an empty folder"
    );
    assert_eq!(bodies[2], json!({"title": "Goa.mp4"}));
    assert!(api.edit_file(&session(), "../x", None, None).await.is_err());
}

// ------------------------------------------------------------ A4: upload into a server

/// Two vaults in two Discord servers: uploading into the second uses its own
/// webhook only, and the save names that guild and the folder.
#[tokio::test]
async fn uploads_with_that_servers_webhook_and_saves_its_guild_and_folder() {
    let site = awake_server().await;
    Mock::given(path("/api/v2/vault"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "vault": null, "hasBotVault": false, "username": "river",
            "vaults": [
                {"guildId": "701", "channelId": "2", "webhookId": "501", "connectedAt": "2026-12-14",
                 "webhookUrl": format!("https://discord.com/api/webhooks/501/{TOKEN}")},
                {"guildId": "702", "channelId": "4", "webhookId": "502", "connectedAt": "2026-12-10",
                 "webhookUrl": format!("https://discord.com/api/webhooks/502/{TOKEN}")}
            ]
        })))
        .mount(&site)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .mount(&site)
        .await;
    let (discord, posts) = fake_discord(Duration::ZERO).await;
    let api = api(&site);

    let vaults = api.vault(&session()).await.unwrap().all();
    let into = vault_for_guild(&vaults, "702").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("Film night.mkv");
    std::fs::write(&file, vec![7u8; 2_500]).unwrap();
    let client = Arc::new(WebhookClient::with_api(&discord.uri(), 2));
    let engine = UploadEngine::new(
        client,
        into.webhook.clone().unwrap(),
        &into.guild_id,
        &into.channel_id,
        &dir.path().join("transfers"),
        2,
    )
    .with_piece_size(1000);
    let mut job = engine.prepare(&file).await.unwrap();
    assert_eq!((job.guild_id.as_str(), job.webhook_id.as_str()), ("702", "502"));
    let done = engine
        .run(&mut job, &AtomicBool::new(false), &no_progress)
        .await
        .unwrap();
    api.save_file_to(
        &session(),
        &done.manifest,
        Some(&done.manifest_message_id),
        Some(&job.guild_id),
        "Movies/2024",
    )
    .await
    .unwrap();

    let hooks: Vec<String> = discord
        .received_requests()
        .await
        .unwrap()
        .iter()
        .map(|r| r.url.path().to_owned())
        .collect();
    assert_eq!(hooks.len(), 4, "3 pieces and the manifest");
    assert_eq!(posts.names().len(), 4);
    assert!(
        hooks.iter().all(|p| p.starts_with("/webhooks/502/")),
        "only the second server's webhook: {hooks:?}"
    );
    assert!(done.manifest.chunks.iter().all(|c| c.discord_guild_id == "702"));

    let save = asked(&site)
        .await
        .into_iter()
        .find(|r| r.method.as_str() == "POST")
        .unwrap();
    let body: Value = serde_json::from_slice(&save.body).unwrap();
    assert_eq!(body["guildId"], "702");
    assert_eq!(body["folder"], "Movies/2024");
    assert_eq!(body["manifestMessageId"], done.manifest_message_id.as_str());
    assert_eq!(body["manifest"]["fileId"], done.manifest.file_id.as_str());
}

/// An older server gets the save it always got: no guild, no folder.
#[tokio::test]
async fn a_plain_save_sends_no_guild_or_folder() {
    let server = awake_server().await;
    Mock::given(method("POST"))
        .and(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
        .mount(&server)
        .await;
    let m = vault_core::Manifest::parse(include_str!(
        "../../../../../packages/core/fixtures/manifests/web-made.json"
    ))
    .unwrap();
    let api = api(&server);
    api.save_file(&session(), &m, Some("123")).await.unwrap();
    api.save_file_to(&session(), &m, None, Some("701"), "").await.unwrap();
    let bodies: Vec<Value> = asked(&server)
        .await
        .iter()
        .map(|r| serde_json::from_slice(&r.body).unwrap())
        .collect();
    assert!(bodies[0].get("guildId").is_none() && bodies[0].get("folder").is_none());
    assert_eq!(bodies[1]["guildId"], "701");
    assert!(bodies[1].get("folder").is_none(), "the top level is left out");
}

/// Removed from the server while uploading: the save is refused with 403,
/// which the app tells apart from other refusals.
#[tokio::test]
async fn a_save_into_a_server_you_left_is_forbidden() {
    let server = awake_server().await;
    Mock::given(method("POST"))
        .and(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({"error": "You were removed from this server"})))
        .mount(&server)
        .await;
    let m = vault_core::Manifest::parse(include_str!(
        "../../../../../packages/core/fixtures/manifests/web-made.json"
    ))
    .unwrap();
    assert_eq!(
        api(&server)
            .save_file_to(&session(), &m, None, Some("701"), "")
            .await
            .unwrap_err(),
        ApiError::Forbidden("You were removed from this server".into())
    );
}

// ------------------------------------------------------------ A4: fetch through the vault that posted it

/// Two vaults in two Discord servers: a file the older vault posted is
/// fetched through that vault's own webhook, never the newest one. A file
/// some other webhook posted goes through the server's links; on an older
/// server (no webhookId) "this-vault" still means the newest vault.
#[tokio::test]
async fn a_file_is_fetched_through_the_webhook_that_posted_it() {
    let (discord, _posts, _cdn) = common::fake_discord_with_cdn(Duration::ZERO).await;
    let client = Arc::new(WebhookClient::with_api(&discord.uri(), 2).with_backoff_base(Duration::from_millis(1)));
    let older = WebhookUrl::parse(&format!("https://discord.com/api/webhooks/501/{TOKEN}")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("Trip.zip");
    let data: Vec<u8> = (0..2_500u32).map(|i| (i * 7 % 253) as u8).collect();
    std::fs::write(&source, &data).unwrap();
    let engine =
        UploadEngine::new(client.clone(), older, "701", "2", &dir.path().join("transfers"), 2).with_piece_size(1000);
    let mut job = engine.prepare(&source).await.unwrap();
    let manifest = engine
        .run(&mut job, &AtomicBool::new(false), &no_progress)
        .await
        .unwrap()
        .manifest;
    let manifest = serde_json::to_value(&manifest).unwrap();
    let before = discord.received_requests().await.unwrap().len();

    let site = awake_server().await;
    Mock::given(path("/api/v2/vault"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "vault": {"guildId": "702", "channelId": "4", "webhookId": "502", "connectedAt": "2026-12-15",
                      "webhookUrl": format!("https://discord.com/api/webhooks/502/{TOKEN}")},
            "hasBotVault": false, "username": "river",
            "vaults": [
                {"guildId": "702", "channelId": "4", "webhookId": "502", "connectedAt": "2026-12-15",
                 "serverId": "sp_bbbbbbbbbbbb", "webhookUrl": format!("https://discord.com/api/webhooks/502/{TOKEN}")},
                {"guildId": "701", "channelId": "2", "webhookId": "501", "connectedAt": "2026-12-01",
                 "serverId": "sp_aaaaaaaaaaaa", "webhookUrl": format!("https://discord.com/api/webhooks/501/{TOKEN}")}
            ]
        })))
        .mount(&site)
        .await;
    Mock::given(path("/api/v2/files"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"files": [
            {"manifest": manifest, "postedBy": "old-vault", "canDelete": true, "addedAt": "2026-12-01",
             "serverId": "sp_aaaaaaaaaaaa", "folder": "", "uploader": {"id": "1", "name": "river"},
             "webhookId": "501", "canEdit": true},
            {"manifest": manifest, "postedBy": "old-vault", "canDelete": false, "addedAt": "2026-12-02",
             "serverId": "sp_aaaaaaaaaaaa", "folder": "", "uploader": {"id": "2", "name": "Mira"},
             "webhookId": "999", "canEdit": false},
            {"manifest": manifest, "postedBy": "this-vault", "canDelete": true, "addedAt": "2026-12-03"}
        ]})))
        .mount(&site)
        .await;
    let api = api(&site);
    let vaults = api.vault(&session()).await.unwrap().all();
    let files = api.library(&session()).await.unwrap();

    let hook = direct_webhook(&files[0], &vaults).expect("one of my vaults posted it");
    assert_eq!(hook.id(), "501", "the older vault's own webhook, not the newest");
    assert!(
        direct_webhook(&files[1], &vaults).is_none(),
        "another webhook posted it: the server's links"
    );
    assert_eq!(
        direct_webhook(&files[2], &vaults).map(|h| h.id()),
        Some("502"),
        "an older server: this-vault is the newest vault"
    );

    let dest = dir.path().join("copy.zip");
    let got = DownloadEngine::new(2)
        .with_backoff_base(Duration::from_millis(1))
        .run(
            &files[0].manifest,
            Arc::new(WebhookLinks {
                client,
                hook: hook.clone(),
            }),
            &dest,
            &AtomicBool::new(false),
            &|_| {},
        )
        .await
        .unwrap();
    assert_eq!(std::fs::read(got).unwrap(), data);
    let reads: Vec<String> = discord.received_requests().await.unwrap()[before..]
        .iter()
        .filter(|r| r.method.as_str() == "GET" && r.url.path().starts_with("/webhooks/"))
        .map(|r| r.url.path().to_owned())
        .collect();
    assert_eq!(reads.len(), 3, "a fresh link for each piece");
    assert!(
        reads.iter().all(|p| p.starts_with("/webhooks/501/")),
        "every piece through the webhook that posted it"
    );
}

// ------------------------------------------------------------ deletes through the server

/// For deletes whose webhook URL this PC no longer knows: the server removes
/// the messages of the account's own webhook. Its 404 for an unknown webhook
/// is told apart from a server without the route.
#[tokio::test]
async fn the_server_removes_an_own_webhooks_messages() {
    let server = awake_server().await;
    Mock::given(method("POST"))
        .and(path("/api/v2/webhooks/501/messages/delete"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"deleted": ["11", "12"], "gone": ["13"], "failed": ["14"]})),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v2/webhooks/502/messages/delete"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"deleted": 2, "gone": 0, "failed": 0})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v2/webhooks/503/messages/delete"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({"error": "Webhook not found"})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/v2/webhooks/504/messages/delete"))
        .respond_with(ResponseTemplate::new(409).set_body_json(json!({"error": "That webhook is gone in Discord"})))
        .mount(&server)
        .await;
    // 505: no route at all (an older server answers its own 404 page)
    let api = api(&server);
    let ids = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<String>>();

    let r = api
        .delete_webhook_messages(&session(), "501", &ids(&["11", "12", "13", "14"]))
        .await
        .unwrap();
    assert_eq!((r.done, r.failed), (ids(&["11", "12", "13"]), ids(&["14"])));
    let r = api
        .delete_webhook_messages(&session(), "502", &ids(&["21", "22"]))
        .await
        .unwrap();
    assert!(r.failed.is_empty() && r.done.len() == 2);
    assert_eq!(
        api.delete_webhook_messages(&session(), "503", &ids(&["31"]))
            .await
            .unwrap_err(),
        ApiError::NotFound("Webhook not found".into())
    );
    assert!(matches!(
        api.delete_webhook_messages(&session(), "504", &ids(&["41"])).await,
        Err(ApiError::Conflict(_))
    ));
    match api.delete_webhook_messages(&session(), "505", &ids(&["51"])).await {
        Err(ApiError::NotFound(msg)) => assert_ne!(msg, "Webhook not found"),
        other => panic!("expected a bare 404, got {other:?}"),
    }
    let sent: Value = serde_json::from_slice(&asked(&server).await[0].body).unwrap();
    assert_eq!(sent, json!({"messageIds": ["11", "12", "13", "14"]}));
    assert!(api.delete_webhook_messages(&session(), "501", &[]).await.is_err());
    assert!(api
        .delete_webhook_messages(&session(), "501", &ids(&["1"; 51]))
        .await
        .is_err());
}
