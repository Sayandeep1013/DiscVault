//! Explorer drops as a tree (the `walk_paths` command, `Pickers.fromPaths` in
//! the screens). Tauri hands the page only the dropped paths; a path alone
//! can't say whether it is a folder or how big it is, so the page asks here.
//!
//! The answer has the shape of the screens' `DroppedTree`, the same one the
//! website builds from a browser drop: every file with its path relative to
//! the drop ("The Series/Book 1/Act 1.mp4") and its size, and every folder,
//! the dropped one and empty ones included. Folder links (symlinks,
//! junctions) are not followed, so a loop can't make the walk endless; they,
//! and whatever can't be read, are listed under `skipped` instead.

use std::{
    fs,
    path::{Path, PathBuf},
};

use discvault_engine::wire::CmdError;
use serde::Serialize;

/// More than this many files and folders in one drop is refused (a whole
/// drive dropped by mistake), rather than walked for minutes.
pub const MAX_ITEMS: usize = 200_000;

/// Where an entry's bytes come from: always its full path on the desktop
/// (`UploadSource` `{ kind: "path", path }` in @discvault/drive).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    Path { path: String },
}

/// One file of the drop (`UploadEntry` in the screens).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Entry {
    /// Relative to where the upload goes, `/`-separated.
    pub path: String,
    pub size: u64,
    pub source: Source,
}

/// What a drop holds (`DroppedTree` in the screens).
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedTree {
    pub entries: Vec<Entry>,
    /// Every folder, relative and `/`-separated, parents before children.
    pub folders: Vec<String>,
    pub has_folders: bool,
    /// Full paths left out: folder links, and what couldn't be read.
    pub skipped: Vec<String>,
}

/// Walks the dropped paths, in the order given; a folder's contents by name.
pub fn walk(paths: &[PathBuf]) -> Result<DroppedTree, CmdError> {
    let mut tree = DroppedTree::default();
    for path in paths {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| CmdError::new("not-a-file", format!("Drop files or folders, not {}.", path.display())))?
            .to_owned();
        let meta = fs::symlink_metadata(path)
            .map_err(|e| CmdError::new("unreadable", format!("Couldn't read {}: {e}", path.display())))?;
        visit(path, &name, &meta, &mut tree)?;
    }
    tree.has_folders = !tree.folders.is_empty();
    Ok(tree)
}

fn visit(path: &Path, rel: &str, meta: &fs::Metadata, tree: &mut DroppedTree) -> Result<(), CmdError> {
    if tree.entries.len() + tree.folders.len() >= MAX_ITEMS {
        return Err(CmdError::new(
            "too-many",
            format!("That drop holds more than {MAX_ITEMS} files and folders. Drop fewer at a time."),
        ));
    }
    let kind = meta.file_type();
    if kind.is_dir() {
        tree.folders.push(rel.to_owned());
        let mut children = match fs::read_dir(path) {
            Ok(dir) => dir.filter_map(Result::ok).collect::<Vec<_>>(),
            Err(_) => {
                tree.skipped.push(path.display().to_string());
                return Ok(());
            }
        };
        children.sort_by_key(fs::DirEntry::file_name);
        for child in children {
            let child_path = child.path();
            let (Some(name), Ok(child_meta)) = (
                child.file_name().to_str().map(str::to_owned),
                fs::symlink_metadata(&child_path),
            ) else {
                tree.skipped.push(child_path.display().to_string());
                continue;
            };
            visit(&child_path, &format!("{rel}/{name}"), &child_meta, tree)?;
        }
    } else if kind.is_symlink() {
        // a link to a file is uploaded as that file; a link to a folder is left out
        match fs::metadata(path) {
            Ok(target) if target.is_file() => push_file(path, rel, target.len(), tree),
            _ => tree.skipped.push(path.display().to_string()),
        }
    } else {
        push_file(path, rel, meta.len(), tree);
    }
    Ok(())
}

fn push_file(path: &Path, rel: &str, size: u64, tree: &mut DroppedTree) {
    match path.to_str() {
        Some(full) => tree.entries.push(Entry {
            path: rel.to_owned(),
            size,
            source: Source::Path { path: full.to_owned() },
        }),
        None => tree.skipped.push(path.display().to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh folder under the system temp folder, removed on drop.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos());
            let dir = std::env::temp_dir().join(format!("dv-walk-{tag}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn file(&self, rel: &str, bytes: usize) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, vec![7u8; bytes]).unwrap();
            p
        }

        fn dir(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(&p).unwrap();
            p
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn rows(tree: &DroppedTree) -> Vec<(&str, u64)> {
        tree.entries.iter().map(|e| (e.path.as_str(), e.size)).collect()
    }

    #[test]
    fn a_dropped_file_is_its_name_and_size() {
        let s = Scratch::new("file");
        let f = s.file("Act 1.mp4", 1234);
        let tree = walk(std::slice::from_ref(&f)).unwrap();
        assert_eq!(rows(&tree), vec![("Act 1.mp4", 1234)]);
        assert_eq!(
            tree.entries[0].source,
            Source::Path {
                path: f.to_str().unwrap().to_owned()
            }
        );
        assert!(tree.folders.is_empty());
        assert!(!tree.has_folders);
    }

    #[test]
    fn a_dropped_folder_keeps_its_tree_and_empty_folders() {
        let s = Scratch::new("tree");
        s.file("The Series/Book 1/Act 1.mp4", 10);
        s.file("The Series/Book 1/Act 2.mp4", 20);
        s.file("The Series/notes.txt", 3);
        s.dir("The Series/Book 2/Extras");
        let loose = s.file("cover.png", 5);
        let tree = walk(&[s.0.join("The Series"), loose]).unwrap();
        assert_eq!(
            rows(&tree),
            vec![
                ("The Series/Book 1/Act 1.mp4", 10),
                ("The Series/Book 1/Act 2.mp4", 20),
                ("The Series/notes.txt", 3),
                ("cover.png", 5),
            ]
        );
        assert_eq!(
            tree.folders,
            vec![
                "The Series",
                "The Series/Book 1",
                "The Series/Book 2",
                "The Series/Book 2/Extras"
            ]
        );
        assert!(tree.has_folders);
        assert!(tree.skipped.is_empty());
    }

    #[test]
    fn an_empty_folder_alone_is_still_a_folder() {
        let s = Scratch::new("empty");
        let d = s.dir("Nothing yet");
        let tree = walk(&[d]).unwrap();
        assert!(tree.entries.is_empty());
        assert_eq!(tree.folders, vec!["Nothing yet"]);
        assert!(tree.has_folders);
    }

    #[test]
    fn a_missing_path_is_an_error() {
        let s = Scratch::new("missing");
        let err = walk(&[s.0.join("gone.bin")]).unwrap_err();
        assert_eq!(err.code, "unreadable");
    }

    #[test]
    fn it_serializes_as_the_screens_dropped_tree() {
        let tree = DroppedTree {
            entries: vec![Entry {
                path: "a/b.txt".into(),
                size: 2,
                source: Source::Path {
                    path: "D:/x/a/b.txt".into(),
                },
            }],
            folders: vec!["a".into()],
            has_folders: true,
            skipped: vec![],
        };
        assert_eq!(
            serde_json::to_value(&tree).unwrap(),
            serde_json::json!({
                "entries": [{ "path": "a/b.txt", "size": 2, "source": { "kind": "path", "path": "D:/x/a/b.txt" } }],
                "folders": ["a"],
                "hasFolders": true,
                "skipped": []
            })
        );
    }
}
