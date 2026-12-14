//! Delete queue against a fake Discord (plan C8).

mod common;

use std::{
    sync::{atomic::AtomicBool, Arc},
    time::Duration,
};

use common::{fake_discord_with_cdn, wait_until, TOKEN};
use serde_json::json;
use vault_core::{
    delete::{DeleteError, DeleteQueue, PendingDelete},
    upload::UploadEngine,
    webhook::{WebhookClient, WebhookError, WebhookUrl},
};
use wiremock::{matchers::path_regex, Mock, ResponseTemplate};

fn hook(id: &str) -> WebhookUrl {
    WebhookUrl::parse(&format!("https://discord.com/api/webhooks/{id}/{TOKEN}")).unwrap()
}

fn pending(file_id: &str, webhook_id: &str, ids: &[&str]) -> PendingDelete {
    PendingDelete {
        file_id: file_id.into(),
        title: file_id.into(),
        webhook_id: webhook_id.into(),
        message_ids: ids.iter().map(|s| s.to_string()).collect(),
        total: ids.len(),
        parked: false,
    }
}

/// Plan C8's check: killed midway (the task is aborted during a delete, so
/// nothing gets a chance to save), resumed from disk, every message removed.
#[tokio::test]
async fn a_killed_delete_resumes_and_removes_everything() {
    let (server, _posts, cdn) = fake_discord_with_cdn(Duration::from_millis(30)).await;
    let dir = tempfile::tempdir().unwrap();
    let client = Arc::new(WebhookClient::with_api(&server.uri(), 2).with_backoff_base(Duration::from_millis(1)));
    let hook = hook("555");

    // a real upload: 8 pieces and a manifest
    let src = dir.path().join("f.bin");
    std::fs::write(&src, vec![7u8; 8 * 100]).unwrap();
    let up = UploadEngine::new(client.clone(), hook.clone(), "1", "2", &dir.path().join("t"), 2).with_piece_size(100);
    let mut job = up.prepare(&src).await.unwrap();
    let done = up.run(&mut job, &AtomicBool::new(false), &|_| {}).await.unwrap();
    let mut all: Vec<String> = done
        .manifest
        .chunks
        .iter()
        .map(|c| c.discord_message_id.clone())
        .collect();
    all.push(done.manifest_message_id.clone());

    let list = dir.path().join("deletes.json");
    let mut q = DeleteQueue::load(&list).await;
    q.add(PendingDelete::for_file(
        &done.manifest,
        hook.id(),
        Some(&done.manifest_message_id),
    ))
    .await
    .unwrap();
    assert_eq!(q.items[0].total, 9);

    let (c, h, l) = (client.clone(), hook.clone(), list.clone());
    let running = tokio::spawn(async move {
        let mut q = DeleteQueue::load(&l).await;
        q.run_next(&c, &h, &AtomicBool::new(false), &|_| {}).await
    });
    wait_until(|| cdn.deletes.lock().unwrap().len() >= 4).await;
    running.abort();
    assert!(running.await.unwrap_err().is_cancelled());

    let mut q = DeleteQueue::load(&list).await;
    let left = q.items[0].message_ids.len();
    assert!((5..=6).contains(&left), "progress was saved up to the cut: {left} left");
    let finished = q
        .run_next(&client, &hook, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap();
    assert_eq!(finished.as_deref(), Some(done.manifest.file_id.as_str()));
    assert!(DeleteQueue::load(&list).await.items.is_empty());

    let deletes = cdn.deletes.lock().unwrap().clone();
    for id in &all {
        assert!(deletes.contains(id), "message {id} was never deleted");
    }
    assert!(
        deletes.len() <= all.len() + 1,
        "at most the one cut-off delete repeats: {deletes:?}"
    );
}

#[tokio::test]
async fn already_gone_messages_count_as_done() {
    let (server, _posts, _cdn) = fake_discord_with_cdn(Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let client = WebhookClient::with_api(&server.uri(), 1);
    let mut q = DeleteQueue::load(&dir.path().join("d.json")).await;
    q.add(pending("vv_x", "555", &["1", "2"])).await.unwrap();
    let done = q
        .run_next(&client, &hook("555"), &AtomicBool::new(false), &|_| {})
        .await
        .unwrap();
    assert_eq!(done.as_deref(), Some("vv_x"));
}

#[tokio::test]
async fn files_from_another_vault_are_left_for_the_server() {
    let dir = tempfile::tempdir().unwrap();
    let client = WebhookClient::with_api("http://127.0.0.1:9", 1);
    let mut q = DeleteQueue::load(&dir.path().join("d.json")).await;
    q.add(pending("vv_old", "555", &["1"])).await.unwrap();
    let now = hook("777");
    assert_eq!(
        q.run_next(&client, &now, &AtomicBool::new(false), &|_| {})
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        q.for_server(&now).map(|i| i.file_id.as_str()).collect::<Vec<_>>(),
        ["vv_old"]
    );
}

#[tokio::test]
async fn a_file_that_fails_for_good_does_not_block_the_others() {
    let (server, _posts, cdn) = fake_discord_with_cdn(Duration::ZERO).await;
    // this vault's webhook was deleted in Discord for one message's request
    Mock::given(path_regex("/messages/999$"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({"code": 10015, "message": "Unknown Webhook"})))
        .with_priority(1)
        .mount(&server)
        .await;
    let dir = tempfile::tempdir().unwrap();
    let client = WebhookClient::with_api(&server.uri(), 1).with_backoff_base(Duration::from_millis(1));
    let hook = hook("555");
    let list = dir.path().join("d.json");
    let mut q = DeleteQueue::load(&list).await;
    q.add(pending("vv_stuck", "555", &["999"])).await.unwrap();
    q.add(pending("vv_fine", "555", &["5"])).await.unwrap();

    let err = q
        .run_next(&client, &hook, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap_err();
    assert_eq!(err, DeleteError::Webhook(WebhookError::Gone));
    assert!(
        DeleteQueue::load(&list).await.items[0].parked,
        "parked, and saved that way"
    );
    let next = q
        .run_next(&client, &hook, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap();
    assert_eq!(next.as_deref(), Some("vv_fine"));
    assert_eq!(
        q.run_next(&client, &hook, &AtomicBool::new(false), &|_| {})
            .await
            .unwrap(),
        None
    );
    assert!(cdn.deletes.lock().unwrap().contains(&"5".to_owned()));

    q.retry_parked().await.unwrap();
    assert!(!q.items[0].parked);
}
