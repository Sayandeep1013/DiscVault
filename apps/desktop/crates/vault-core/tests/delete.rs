//! Delete queue against a fake Discord (plan C8).

mod common;

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use common::{fake_discord_with_cdn, TOKEN};
use vault_core::{
    delete::{DeleteError, DeleteQueue, PendingDelete},
    upload::UploadEngine,
    webhook::{WebhookClient, WebhookUrl},
};

#[tokio::test]
async fn removes_every_message_once_across_a_restart() {
    let (server, _posts, cdn) = fake_discord_with_cdn(Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let client = Arc::new(WebhookClient::with_api(&server.uri(), 2).with_backoff_base(Duration::from_millis(1)));
    let hook = WebhookUrl::parse(&format!("https://discord.com/api/webhooks/555/{TOKEN}")).unwrap();

    // a real upload: 8 pieces and a manifest
    let src = dir.path().join("f.bin");
    std::fs::write(&src, vec![7u8; 8 * 100]).unwrap();
    let up = UploadEngine::new(client.clone(), hook.clone(), "1", "2", &dir.path().join("t"), 2).with_piece_size(100);
    let mut job = up.prepare(&src).await.unwrap();
    let done = up.run(&mut job, &AtomicBool::new(false), &|_| {}).await.unwrap();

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

    // stop after 3 messages, as if the app were closed
    let pause = AtomicBool::new(false);
    let err = q
        .run_next(&client, &hook, &pause, &|item| {
            if item.total - item.message_ids.len() >= 3 {
                pause.store(true, Ordering::SeqCst);
            }
        })
        .await
        .unwrap_err();
    assert_eq!(err, DeleteError::Paused);

    // next launch: the list comes back from disk and finishes
    let mut q = DeleteQueue::load(&list).await;
    assert_eq!(q.items[0].message_ids.len(), 6);
    let finished = q
        .run_next(&client, &hook, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap();
    assert_eq!(finished.as_deref(), Some(done.manifest.file_id.as_str()));
    assert!(DeleteQueue::load(&list).await.items.is_empty());

    let deletes = cdn.deletes.lock().unwrap().clone();
    assert_eq!(deletes.len(), 9, "each message deleted exactly once: {deletes:?}");
    let mut unique = deletes.clone();
    unique.sort();
    unique.dedup();
    assert_eq!(unique.len(), 9);
}

#[tokio::test]
async fn already_gone_messages_count_as_done() {
    let (server, _posts, _cdn) = fake_discord_with_cdn(Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let client = WebhookClient::with_api(&server.uri(), 1);
    let hook = WebhookUrl::parse(&format!("https://discord.com/api/webhooks/555/{TOKEN}")).unwrap();
    let mut q = DeleteQueue::load(&dir.path().join("d.json")).await;
    q.add(PendingDelete {
        file_id: "vv_x".into(),
        title: "x".into(),
        webhook_id: "555".into(),
        message_ids: vec!["1".into(), "2".into()],
        total: 2,
    })
    .await
    .unwrap();
    assert_eq!(
        q.run_next(&client, &hook, &AtomicBool::new(false), &|_| {})
            .await
            .unwrap()
            .as_deref(),
        Some("vv_x")
    );
}

#[tokio::test]
async fn files_from_another_vault_go_to_the_server() {
    let dir = tempfile::tempdir().unwrap();
    let client = WebhookClient::with_api("http://127.0.0.1:9", 1);
    let hook = WebhookUrl::parse(&format!("https://discord.com/api/webhooks/777/{TOKEN}")).unwrap();
    let mut q = DeleteQueue::load(&dir.path().join("d.json")).await;
    q.add(PendingDelete {
        file_id: "vv_x".into(),
        title: "x".into(),
        webhook_id: "555".into(),
        message_ids: vec!["1".into()],
        total: 1,
    })
    .await
    .unwrap();
    assert_eq!(
        q.run_next(&client, &hook, &AtomicBool::new(false), &|_| {})
            .await
            .unwrap_err(),
        DeleteError::OtherVault
    );
}
