//! Download engine against a fake Discord and CDN (plan C6).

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
    download::{DownloadEngine, DownloadError, WebhookLinks},
    upload::UploadEngine,
    webhook::{WebhookClient, WebhookUrl},
    Manifest,
};
use wiremock::MockServer;

const PIECE: u64 = 1000;

fn engine(at_once: usize) -> DownloadEngine {
    DownloadEngine::new(at_once).with_backoff_base(Duration::from_millis(1))
}

fn sample(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i * 7 % 253) as u8).collect()
}

struct Rig {
    server: MockServer,
    cdn: common::Cdn,
    posts: common::Posts,
    client: Arc<WebhookClient>,
    hook: WebhookUrl,
    dir: tempfile::TempDir,
}

async fn rig() -> Rig {
    let (server, posts, cdn) = fake_discord_with_cdn(Duration::from_millis(2)).await;
    let client = Arc::new(WebhookClient::with_api(&server.uri(), 3).with_backoff_base(Duration::from_millis(1)));
    let hook = WebhookUrl::parse(&format!("https://discord.com/api/webhooks/555/{TOKEN}")).unwrap();
    Rig {
        server,
        cdn,
        posts,
        client,
        hook,
        dir: tempfile::tempdir().unwrap(),
    }
}

impl Rig {
    async fn upload(&self, data: &[u8]) -> Manifest {
        let path = self.dir.path().join("source.bin");
        std::fs::write(&path, data).unwrap();
        let e = UploadEngine::new(
            self.client.clone(),
            self.hook.clone(),
            "1",
            "2",
            &self.dir.path().join("t"),
            2,
        )
        .with_piece_size(PIECE);
        let mut job = e.prepare(&path).await.unwrap();
        e.run(&mut job, &AtomicBool::new(false), &|_| {})
            .await
            .unwrap()
            .manifest
    }
    fn links(&self) -> Arc<WebhookLinks> {
        Arc::new(WebhookLinks {
            client: self.client.clone(),
            hook: self.hook.clone(),
        })
    }
}

#[tokio::test]
async fn round_trip_gives_the_same_bytes() {
    let r = rig().await;
    let data = sample(4_321);
    let m = r.upload(&data).await;
    let dest = r.dir.path().join("Downloads").join("copy.bin");
    std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
    for at_once in [1, 3] {
        let got = engine(at_once)
            .run(&m, r.links(), &dest, &AtomicBool::new(false), &|_| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(&got).unwrap(), data);
        assert!(!DownloadEngine::part_path(&dest).exists());
    }
    let _ = &r.server;
}

#[tokio::test]
async fn a_damaged_piece_is_refused() {
    let r = rig().await;
    let m = r.upload(&sample(3_000)).await;
    r.cdn
        .damaged
        .lock()
        .unwrap()
        .insert(m.chunks[1].discord_message_id.clone());
    let dest = r.dir.path().join("copy.bin");
    let err = engine(1)
        .run(&m, r.links(), &dest, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap_err();
    assert_eq!(err, DownloadError::CorruptPiece(1));
    assert!(!dest.exists(), "a damaged file must never appear under its real name");
    // the good first piece stays for a later resume
    assert_eq!(
        std::fs::metadata(DownloadEngine::part_path(&dest)).unwrap().len(),
        PIECE
    );
}

#[tokio::test]
async fn resumes_without_fetching_kept_pieces_again() {
    let r = rig().await;
    let data = sample(5_500);
    let m = r.upload(&data).await;
    let dest = r.dir.path().join("copy.bin");

    let pause = AtomicBool::new(false);
    let err = engine(1)
        .run(&m, r.links(), &dest, &pause, &|p| {
            if p.pieces_done >= 2 {
                pause.store(true, Ordering::SeqCst);
            }
        })
        .await
        .unwrap_err();
    assert_eq!(err, DownloadError::Paused);
    let kept = std::fs::metadata(DownloadEngine::part_path(&dest)).unwrap().len();
    assert!(kept >= 2 * PIECE && kept.is_multiple_of(PIECE), "{kept}");
    let fetched_before = r.cdn.fetches.lock().unwrap().len();

    engine(2)
        .run(&m, r.links(), &dest, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    let fetched_after = r.cdn.fetches.lock().unwrap().len() - fetched_before;
    assert_eq!(
        fetched_after as u64,
        6 - kept / PIECE,
        "only the missing pieces are fetched"
    );
}

#[tokio::test]
async fn website_uploads_without_a_file_hash_still_download() {
    let r = rig().await;
    let data = sample(2_500);
    let mut m = r.upload(&data).await;
    m.file_sha256 = String::new(); // like a website upload
    let dest = r.dir.path().join("copy.bin");
    engine(2)
        .run(&m, r.links(), &dest, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), data);
}

#[tokio::test]
async fn a_wrong_file_hash_is_caught() {
    let r = rig().await;
    let mut m = r.upload(&sample(1_500)).await;
    m.file_sha256 = "0".repeat(64);
    let dest = r.dir.path().join("copy.bin");
    let err = engine(1)
        .run(&m, r.links(), &dest, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap_err();
    assert_eq!(err, DownloadError::FileHashMismatch);
    assert!(!dest.exists());
    assert!(
        !DownloadEngine::part_path(&dest).exists(),
        "a file that failed its check starts clean next time"
    );
    let _ = r.posts.names();
}

#[tokio::test]
async fn an_empty_file_downloads() {
    let r = rig().await;
    let m = r.upload(b"").await;
    let dest = r.dir.path().join("empty.txt");
    engine(1)
        .run(&m, r.links(), &dest, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), b"");
}

/// A `.part` with the same name but another file's bytes (or torn by a power
/// loss) is checked piece by piece and not trusted.
#[tokio::test]
async fn a_leftover_part_from_another_file_is_not_trusted() {
    let r = rig().await;
    let data = sample(3_500);
    let mut m = r.upload(&data).await;
    m.file_sha256 = String::new(); // a website upload: no whole-file check to catch it
    let dest = r.dir.path().join("photo.jpg");
    let mut leftover = data[..1000].to_vec(); // first piece right...
    leftover.extend(vec![9u8; 1500]); // ...then someone else's bytes
    std::fs::write(DownloadEngine::part_path(&dest), &leftover).unwrap();

    engine(2)
        .run(&m, r.links(), &dest, &AtomicBool::new(false), &|_| {})
        .await
        .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    let fetched = r.cdn.fetches.lock().unwrap().clone();
    assert!(
        !fetched.contains(&m.chunks[0].discord_message_id),
        "the good first piece is kept"
    );
    assert!(
        fetched.contains(&m.chunks[1].discord_message_id),
        "the bad second piece is fetched again"
    );
}

#[tokio::test]
async fn a_damaged_record_is_refused_without_crashing() {
    let r = rig().await;
    let mut m = r.upload(&sample(2_500)).await;
    m.chunks.pop(); // says 3 pieces, lists 2
    let err = engine(1)
        .run(
            &m,
            r.links(),
            &r.dir.path().join("x.bin"),
            &AtomicBool::new(false),
            &|_| {},
        )
        .await
        .unwrap_err();
    assert!(matches!(err, DownloadError::BadManifest(_)), "{err:?}");
}
