//! The same manifest files the TypeScript tests read (packages/core/fixtures):
//! both sides must parse them identically and write them back unchanged.

use std::{fs, path::PathBuf};
use vault_core::{chunk_attachment_name, Manifest};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../packages/core/fixtures/manifests")
}

fn load(name: &str) -> (Manifest, serde_json::Value) {
    let text = fs::read_to_string(fixtures().join(name)).expect("fixture exists");
    (
        Manifest::parse(&text).expect("fixture parses"),
        serde_json::from_str(&text).unwrap(),
    )
}

#[test]
fn every_fixture_round_trips_unchanged() {
    let mut seen = 0;
    for entry in fs::read_dir(fixtures()).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|e| e == "json") {
            let (m, original) = load(path.file_name().unwrap().to_str().unwrap());
            let written: serde_json::Value = serde_json::from_str(&m.to_json()).unwrap();
            assert_eq!(written, original, "{}", path.display());
            for (i, c) in m.chunks.iter().enumerate() {
                assert_eq!(c.attachment_name, chunk_attachment_name(&m.file_id, i as u32));
            }
            seen += 1;
        }
    }
    assert!(seen >= 3, "expected the shared fixtures, found {seen}");
}

#[test]
fn cli_made_has_no_attachment_ids() {
    let (m, _) = load("cli-made.json");
    assert!(m.chunks.iter().all(|c| c.attachment_id.is_none()));
    assert!(m.has_file_hash());
}

#[test]
fn web_made_has_no_file_hash() {
    let (m, _) = load("web-made.json");
    assert!(!m.has_file_hash());
}

#[test]
fn new_manifests_keep_attachment_ids() {
    let (m, _) = load("with-attachment-ids.json");
    let ids: Vec<_> = m.chunks.iter().map(|c| c.attachment_id.as_deref()).collect();
    assert_eq!(ids, [Some("1582014009400000001"), Some("1582014091900000002")]);
}
