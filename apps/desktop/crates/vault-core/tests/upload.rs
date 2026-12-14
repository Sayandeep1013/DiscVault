//! Upload engine against a fake Discord (plan C5).

mod common;

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use common::{fake_discord, wait_until, TOKEN};
use vault_core::{
    chunk_attachment_name,
    hash::sha256_hex,
    manifest_filename,
    upload::{saved_jobs, UploadEngine, UploadError},
    webhook::{WebhookClient, WebhookUrl},
    Manifest,
};
use wiremock::MockServer;

const PIECE: u64 = 1000;

fn engine(server: &MockServer, dir: &std::path::Path, hook_id: &str, at_once: usize) -> UploadEngine {
    let client = Arc::new(WebhookClient::with_api(&server.uri(), at_once).with_backoff_base(Duration::from_millis(1)));
    let hook = WebhookUrl::parse(&format!("https://discord.com/api/webhooks/{hook_id}/{TOKEN}")).unwrap();
    UploadEngine::new(client, hook, "111", "222", &dir.join("transfers"), at_once).with_piece_size(PIECE)
}

fn sample(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i * 31 % 251) as u8).collect()
}

fn no_progress(_: vault_core::upload::Progress) {}

#[tokio::test]
async fn uploads_every_piece_then_the_manifest() {
    let (server, posts) = fake_discord(Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let data = sample(5_500);
    let path = dir.path().join("Holiday video.mp4");
    std::fs::write(&path, &data).unwrap();

    let e = engine(&server, dir.path(), "555", 2);
    let mut job = e.prepare(&path).await.unwrap();
    assert_eq!(job.total, 6);
    let done = e.run(&mut job, &AtomicBool::new(false), &no_progress).await.unwrap();
    let m = &done.manifest;

    m.check().unwrap();
    assert_eq!(
        (m.title.as_str(), m.mime_type.as_str(), m.size),
        ("Holiday video.mp4", "video/mp4", 5_500)
    );
    assert_eq!(m.file_sha256, sha256_hex(&data));
    let mut joined = Vec::new();
    for (i, c) in m.chunks.iter().enumerate() {
        let bytes = posts.bytes_of(&c.attachment_name);
        assert_eq!(c.chunk_sha256, sha256_hex(&bytes));
        assert_eq!(
            (c.discord_guild_id.as_str(), c.discord_channel_id.as_str()),
            ("111", "222")
        );
        assert!(c.attachment_id.is_some());
        assert_eq!(i, c.index as usize);
        joined.extend(bytes);
    }
    assert_eq!(joined, data, "pieces join back into the file");

    let names = posts.names();
    assert_eq!(names.len(), 7);
    assert_eq!(names.last().unwrap(), &manifest_filename(&m.file_id));
    let posted = Manifest::parse(&String::from_utf8(posts.bytes_of(&manifest_filename(&m.file_id))).unwrap()).unwrap();
    assert_eq!(&posted, m);
}

#[tokio::test]
async fn pauses_and_resumes_sending_each_piece_once() {
    let (server, posts) = fake_discord(Duration::from_millis(5)).await;
    let dir = tempfile::tempdir().unwrap();
    let data = sample(5_999);
    let path = dir.path().join("big.bin");
    std::fs::write(&path, &data).unwrap();

    let e = engine(&server, dir.path(), "555", 1);
    let mut job = e.prepare(&path).await.unwrap();
    let pause = AtomicBool::new(false);
    let err = e
        .run(&mut job, &pause, &|p| {
            if p.pieces_done >= 3 {
                pause.store(true, Ordering::SeqCst);
            }
        })
        .await
        .unwrap_err();
    assert_eq!(err, UploadError::Paused);
    assert!((3..6).contains(&job.done.len()), "{}", job.done.len());

    // the app was closed: everything comes back from the saved state
    let saved = saved_jobs(&dir.path().join("transfers")).await;
    assert_eq!(saved, vec![job.clone()]);
    let mut resumed = saved.into_iter().next().unwrap();
    let e2 = engine(&server, dir.path(), "555", 1);
    let done = e2
        .run(&mut resumed, &AtomicBool::new(false), &no_progress)
        .await
        .unwrap();

    assert_eq!(done.manifest.file_sha256, sha256_hex(&data));
    let names = posts.names();
    for c in &done.manifest.chunks {
        assert_eq!(
            names.iter().filter(|n| **n == c.attachment_name).count(),
            1,
            "{}",
            c.attachment_name
        );
    }
    assert_eq!(names.len(), 6 + 1);
}

#[tokio::test]
async fn a_changed_file_must_start_over() {
    let (server, _posts) = fake_discord(Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("doc.pdf");
    std::fs::write(&path, sample(3_000)).unwrap();

    let e = engine(&server, dir.path(), "555", 1);
    let mut job = e.prepare(&path).await.unwrap();
    let pause = AtomicBool::new(false);
    let _ = e
        .run(&mut job, &pause, &|p| {
            if p.pieces_done >= 1 {
                pause.store(true, Ordering::SeqCst);
            }
        })
        .await;
    assert!(!job.done.is_empty());

    // same size, different first piece (the modified time may not change within a second)
    let mut changed = sample(3_000);
    changed[0] ^= 0xff;
    std::fs::write(&path, &changed).unwrap();
    let mut again = job.clone();
    again.modified_secs = std::fs::metadata(&path)
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    assert_eq!(
        e.run(&mut again, &AtomicBool::new(false), &no_progress)
            .await
            .unwrap_err(),
        UploadError::FileChanged
    );

    // a different size is caught before anything is read
    std::fs::write(&path, sample(3_001)).unwrap();
    assert_eq!(
        e.run(&mut job.clone(), &AtomicBool::new(false), &no_progress)
            .await
            .unwrap_err(),
        UploadError::FileChanged
    );
}

#[tokio::test]
async fn a_different_vault_must_start_over() {
    let (server, _posts) = fake_discord(Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.txt");
    std::fs::write(&path, b"hello").unwrap();
    let mut job = engine(&server, dir.path(), "555", 1).prepare(&path).await.unwrap();
    let other = engine(&server, dir.path(), "777", 1);
    assert_eq!(
        other
            .run(&mut job, &AtomicBool::new(false), &no_progress)
            .await
            .unwrap_err(),
        UploadError::VaultChanged
    );
}

#[tokio::test]
async fn holds_at_most_pieces_at_once_in_memory() {
    let (server, _posts) = fake_discord(Duration::from_millis(30)).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("x.bin");
    std::fs::write(&path, sample(10_000)).unwrap();
    for at_once in [1, 2, 3] {
        let e = engine(&server, dir.path(), "555", at_once);
        let mut job = e.prepare(&path).await.unwrap();
        e.run(&mut job, &AtomicBool::new(false), &no_progress).await.unwrap();
        assert!(
            e.buffers.peak() <= at_once,
            "peak {} with {at_once} at once",
            e.buffers.peak()
        );
        assert!(e.buffers.peak() >= 1);
    }
}

#[tokio::test]
async fn an_empty_file_is_just_a_manifest() {
    let (server, posts) = fake_discord(Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("empty.txt");
    std::fs::write(&path, b"").unwrap();
    let e = engine(&server, dir.path(), "555", 2);
    let mut job = e.prepare(&path).await.unwrap();
    let done = e.run(&mut job, &AtomicBool::new(false), &no_progress).await.unwrap();
    assert_eq!(done.manifest.total_chunks, 0);
    assert_eq!(done.manifest.file_sha256, sha256_hex(b""));
    assert_eq!(posts.names().len(), 1);
}

/// Plan C5's check: the engine is killed (its task aborted) while piece 4 of 6
/// is being posted, then a new engine resumes from the saved job.
#[tokio::test]
async fn a_killed_upload_resumes_without_resending_finished_pieces() {
    let (server, posts) = fake_discord(Duration::from_millis(40)).await;
    let dir = tempfile::tempdir().unwrap();
    let data = sample(5_500);
    let path = dir.path().join("video.mp4");
    std::fs::write(&path, &data).unwrap();

    let first = engine(&server, dir.path(), "555", 1);
    let job = first.prepare(&path).await.unwrap();
    let fourth = chunk_attachment_name(&job.file_id, 3);
    let mut running_job = job.clone();
    let running = tokio::spawn(async move { first.run(&mut running_job, &AtomicBool::new(false), &no_progress).await });
    wait_until(|| posts.names().contains(&fourth)).await;
    running.abort();
    assert!(running.await.unwrap_err().is_cancelled());

    let mut saved = saved_jobs(&dir.path().join("transfers")).await.remove(0);
    assert_eq!(
        saved.done.keys().copied().collect::<Vec<_>>(),
        [0, 1, 2],
        "pieces 1-3 were recorded"
    );
    let done = engine(&server, dir.path(), "555", 1)
        .run(&mut saved, &AtomicBool::new(false), &no_progress)
        .await
        .unwrap();

    let names = posts.names();
    let sent = |i: u32| {
        names
            .iter()
            .filter(|n| **n == chunk_attachment_name(&job.file_id, i))
            .count()
    };
    assert_eq!(
        [sent(0), sent(1), sent(2)],
        [1, 1, 1],
        "finished pieces are not sent again"
    );
    assert_eq!(sent(3), 2, "the piece cut off mid-post is sent again");
    assert_eq!([sent(4), sent(5)], [1, 1]);
    assert_eq!(
        names.iter().filter(|n| **n == manifest_filename(&job.file_id)).count(),
        1
    );

    let mut joined = Vec::new();
    for c in &done.manifest.chunks {
        joined.extend(posts.bytes_of_message(&c.discord_message_id));
    }
    assert_eq!(joined, data, "the resumed upload joins back into the same file");
    assert_eq!(done.manifest.file_sha256, sha256_hex(&data));
}

/// All pieces are up but the manifest isn't (its post failed). Resume re-reads
/// every piece to rebuild the file hash; pausing during that must not post a
/// manifest with a partial hash.
#[tokio::test]
async fn pausing_while_re_reading_does_not_post_a_wrong_manifest() {
    let (server, posts) = fake_discord(Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("x.bin");
    std::fs::write(&path, sample(3_500)).unwrap();
    let e = engine(&server, dir.path(), "555", 2);
    let mut job = e.prepare(&path).await.unwrap();
    e.run(&mut job, &AtomicBool::new(false), &no_progress).await.unwrap();
    job.posted = None; // as if the manifest's post had failed
    let before = posts.names().len();

    let err = e.run(&mut job, &AtomicBool::new(true), &no_progress).await.unwrap_err();
    assert_eq!(err, UploadError::Paused);
    assert_eq!(posts.names().len(), before, "nothing posted");
}

/// The finalize queue: a job whose manifest is posted stays saved until the
/// library has it; running it again just hands back the result.
#[tokio::test]
async fn a_posted_upload_is_kept_until_saved_and_never_posted_twice() {
    let (server, posts) = fake_discord(Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("x.bin");
    std::fs::write(&path, sample(2_500)).unwrap();
    let e = engine(&server, dir.path(), "555", 2);
    let mut job = e.prepare(&path).await.unwrap();
    let first = e.run(&mut job, &AtomicBool::new(false), &no_progress).await.unwrap();

    let mut saved = saved_jobs(&dir.path().join("transfers")).await.remove(0);
    assert!(saved.is_posted());
    std::fs::remove_file(&path).unwrap(); // the original may be gone by now
    let before = posts.names().len();
    let again = e.run(&mut saved, &AtomicBool::new(false), &no_progress).await.unwrap();
    assert_eq!(again, first);
    assert_eq!(posts.names().len(), before);
}
