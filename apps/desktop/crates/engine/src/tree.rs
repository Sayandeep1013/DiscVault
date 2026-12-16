//! Folder trees on this PC, for whole-folder uploads and downloads (T3): what
//! a local folder holds and which of it goes up (`walk`), how a drive's tree
//! is named on Windows (`layout`, `safe_name`, `long_path`), and which plan
//! entry is which local file (`match_plan`). No network here.
//!
//! **What an upload leaves out** (each listed in the summary, with why):
//! - links: symbolic links and junctions are never followed (a link can loop,
//!   or lead out of the folder). Other reparse points, such as OneDrive files
//!   that live online only, are ordinary files and are read;
//! - hidden entries: the Windows "hidden" attribute, or a name starting with
//!   `.` (`.git`, `.DS_Store`);
//! - system entries: the Windows "system" attribute, and by name `desktop.ini`,
//!   `Thumbs.db`, `ehthumbs.db`, `ehthumbs_vista.db`, `$RECYCLE.BIN` and
//!   `System Volume Information` (any case);
//! - names the server can't take: a folder name over 64 characters, a folder
//!   path over 255, a file name over 300, control characters, or a name that
//!   isn't valid Unicode;
//! - entries that can't be read (no permission, gone meanwhile).
//!
//! The folders and files you pick yourself are taken as they are, except
//! links. Names keep their case. Empty folders are kept too.
//!
//! **Windows names on download** (`safe_name`):
//! - `< > : " / \ | ? *` and control characters become `_`;
//! - trailing dots and spaces are dropped (Windows would drop them silently);
//!   a name left empty becomes `_`;
//! - device names (`CON`, `PRN`, `AUX`, `NUL`, `COM0`-`COM9`, `LPT0`-`LPT9`,
//!   also with superscript digits, any case, with or without an extension)
//!   get `_` after them: `CON.txt` becomes `CON_.txt`;
//! - a name is at most 255 UTF-16 units (NTFS), cut before its extension;
//! - two names in one folder that differ only in case (or became equal through
//!   the rules above) are told apart: the first keeps its name, the next is
//!   `name (2).ext`, then `name (3).ext`. Folders are named first, then files
//!   oldest first, so a second run picks the same names;
//! - long paths: from 248 characters on (the limit for a folder; 260 for a
//!   file) a path is written with the `\\?\` prefix, which Windows takes up
//!   to about 32,000 characters. Every part is cleaned by the rules above
//!   first, as that prefix skips Windows' own cleaning.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
};

use vault_core::api::PlannedFile;

/// The server's limits on names (apps/web/src/lib/folders.ts).
const MAX_FOLDER_NAME: usize = 64;
const MAX_FOLDER_PATH: usize = 255;
const MAX_TITLE: usize = 300;
/// NTFS: one name, in UTF-16 units.
const MAX_LOCAL_NAME: usize = 255;
/// Beyond this a path needs the `\\?\` prefix: MAX_PATH is 260 with its NUL,
/// and a folder must leave room for an 8.3 name (248).
const MAX_PLAIN_PATH: usize = 247;

/// A file of a local folder that goes up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalFile {
    pub path: PathBuf,
    /// From the top folder, `/`-separated, the top folder's name first:
    /// `The Series/Book 1/Act 1.mp4`. A loose file is just its name.
    pub rel: String,
    pub size: u64,
}

/// An entry left out of an upload, with why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skipped {
    pub rel: String,
    pub reason: String,
}

/// What a local folder holds, in a stable order (by name, case ignored).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Walk {
    pub files: Vec<LocalFile>,
    /// Folders with nothing to upload in them, kept as folders (`rel` paths).
    pub empty_folders: Vec<String>,
    pub skipped: Vec<Skipped>,
}

impl Walk {
    pub fn bytes(&self) -> u64 {
        self.files.iter().map(|f| f.size).sum()
    }
}

/// What a directory entry is, as far as the rules care.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Facts {
    dir: bool,
    link: bool,
    hidden: bool,
    system: bool,
    size: u64,
}

fn facts(meta: &std::fs::Metadata) -> Facts {
    let (hidden, system) = attributes(meta);
    Facts {
        dir: meta.is_dir(),
        link: meta.file_type().is_symlink(),
        hidden,
        system,
        size: meta.len(),
    }
}

#[cfg(windows)]
fn attributes(meta: &std::fs::Metadata) -> (bool, bool) {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    const SYSTEM: u32 = 0x4;
    let a = meta.file_attributes();
    (a & HIDDEN != 0, a & SYSTEM != 0)
}

#[cfg(not(windows))]
fn attributes(_meta: &std::fs::Metadata) -> (bool, bool) {
    (false, false)
}

/// Names Windows (or a Mac) puts in folders by itself.
const SYSTEM_NAMES: [&str; 6] = [
    "desktop.ini",
    "thumbs.db",
    "ehthumbs.db",
    "ehthumbs_vista.db",
    "$recycle.bin",
    "system volume information",
];

/// Why an entry inside a picked folder is left out, if it is.
fn rule_out(name: &str, f: Facts) -> Option<&'static str> {
    if f.link {
        return Some("a link (links are not followed)");
    }
    if f.system || SYSTEM_NAMES.contains(&name.to_lowercase().as_str()) {
        return Some("a system file");
    }
    if f.hidden || name.starts_with('.') {
        return Some("hidden");
    }
    // a folder download's temp file (`folders::PART_SUFFIX`)
    if !f.dir && name.to_lowercase().ends_with(".dvpart") {
        return Some("a download that isn't finished");
    }
    None
}

/// Why the server would refuse this name, if it would. `dir_path`: the
/// folder path it is in (or is, for a folder), from the top folder.
fn refused_name(name: &str, dir: bool, dir_path: &str) -> Option<String> {
    if name.chars().any(char::is_control) {
        return Some("its name has control characters".into());
    }
    if name.trim().is_empty() {
        return Some("its name is empty".into());
    }
    if dir {
        if name.trim().chars().count() > MAX_FOLDER_NAME {
            return Some(format!("a folder name is at most {MAX_FOLDER_NAME} characters"));
        }
        if dir_path.chars().count() > MAX_FOLDER_PATH {
            return Some(format!("a folder path is at most {MAX_FOLDER_PATH} characters"));
        }
    } else if name.trim().chars().count() > MAX_TITLE {
        return Some(format!("a file name is at most {MAX_TITLE} characters"));
    }
    None
}

/// Reads the picked folders and files (blocking: run it off the async
/// threads). Each picked folder is the top of its own tree, under its name.
pub fn walk(picked: &[PathBuf]) -> Walk {
    walk_into(picked, "")
}

/// As `walk`, for an upload into the drive folder `base` (its full path,
/// `""`: the drive's top level). The server's folder path limit counts the
/// whole path in the drive, so `base` counts too.
pub fn walk_into(picked: &[PathBuf], base: &str) -> Walk {
    let base = base.trim_matches('/');
    let mut out = Walk::default();
    let mut tops: HashSet<String> = HashSet::new();
    for path in picked {
        let shown = path.display().to_string();
        let Some(name) = path.file_name().map(|n| n.to_str()) else {
            out.skipped.push(Skipped {
                rel: shown,
                reason: "pick a folder or file, not a drive".into(),
            });
            continue;
        };
        let Some(name) = name else {
            out.skipped.push(Skipped {
                rel: shown,
                reason: "its name isn't valid Unicode".into(),
            });
            continue;
        };
        let meta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) => {
                out.skipped.push(Skipped {
                    rel: name.to_owned(),
                    reason: format!("couldn't read it: {e}"),
                });
                continue;
            }
        };
        let f = facts(&meta);
        let reason = if f.link {
            Some("a link (links are not followed)".to_owned())
        } else {
            refused_name(name, f.dir, &in_drive(base, name))
        };
        if let Some(reason) = reason {
            out.skipped.push(Skipped {
                rel: name.to_owned(),
                reason,
            });
            continue;
        }
        // the server takes each path once, whatever its case
        if !tops.insert(name.trim().to_lowercase()) {
            out.skipped.push(Skipped {
                rel: name.to_owned(),
                reason: "another picked item has the same name".into(),
            });
            continue;
        }
        if f.dir {
            walk_dir(path, name, base, &mut out);
        } else {
            out.files.push(LocalFile {
                path: path.clone(),
                rel: name.to_owned(),
                size: f.size,
            });
        }
    }
    out
}

/// `rel` as a full path in the drive, inside `base`.
fn in_drive(base: &str, rel: &str) -> String {
    if base.is_empty() {
        rel.to_owned()
    } else {
        format!("{base}/{rel}")
    }
}

/// Adds what `dir` holds. A folder with nothing to send is kept as an empty
/// folder. `base`: the drive folder the upload goes into.
fn walk_dir(dir: &Path, rel: &str, base: &str, out: &mut Walk) {
    let entries = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) => {
            out.skipped.push(Skipped {
                rel: rel.to_owned(),
                reason: format!("couldn't read it: {e}"),
            });
            // an unreadable folder still has its place
            out.empty_folders.push(rel.to_owned());
            return;
        }
    };
    let mut list: Vec<(String, PathBuf, Result<Facts, String>)> = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                out.skipped.push(Skipped {
                    rel: format!("{rel}/?"),
                    reason: format!("couldn't read an entry: {e}"),
                });
                continue;
            }
        };
        let path = entry.path();
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            out.skipped.push(Skipped {
                rel: format!("{rel}/{}", entry.file_name().to_string_lossy()),
                reason: "its name isn't valid Unicode".into(),
            });
            continue;
        };
        // symlink_metadata: a link is seen as a link, not as what it points to
        let f = std::fs::symlink_metadata(&path)
            .map(|m| facts(&m))
            .map_err(|e| e.to_string());
        list.push((name, path, f));
    }
    list.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()).then_with(|| a.0.cmp(&b.0)));

    let mut any = false;
    let mut seen: HashSet<String> = HashSet::new();
    for (name, path, f) in list {
        let child = format!("{rel}/{name}");
        let f = match f {
            Ok(f) => f,
            Err(e) => {
                out.skipped.push(Skipped {
                    rel: child,
                    reason: format!("couldn't read it: {e}"),
                });
                continue;
            }
        };
        let reason = rule_out(&name, f)
            .map(str::to_owned)
            .or_else(|| refused_name(&name, f.dir, &in_drive(base, &child)));
        if let Some(reason) = reason {
            out.skipped.push(Skipped { rel: child, reason });
            continue;
        }
        // "a " and "a" are one name to the server (it trims), as are "A" and "a"
        if !seen.insert(name.trim().to_lowercase()) {
            out.skipped.push(Skipped {
                rel: child,
                reason: "another entry here has the same name (the server ignores case and outer spaces)".into(),
            });
            continue;
        }
        if f.dir {
            walk_dir(&path, &child, base, out);
        } else {
            out.files.push(LocalFile {
                path,
                rel: child,
                size: f.size,
            });
        }
        // a folder below holds something, or is kept as an empty folder
        any = true;
    }
    if !any {
        out.empty_folders.push(rel.to_owned());
    }
}

// ------------------------------------------------------------ the plan

/// A local file and where the server put it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placed {
    /// Index into `Walk::files`.
    pub file: usize,
    pub plan: PlannedFile,
    /// Already there with the same size: not sent again.
    pub skip: bool,
}

/// Pairs each local file with its plan entry (by the path sent; case is
/// ignored when the exact path isn't found). Files the plan doesn't name come
/// back in the second list.
pub fn match_plan(files: &[LocalFile], plan: &[PlannedFile], skip_existing: bool) -> (Vec<Placed>, Vec<usize>) {
    let mut exact: HashMap<&str, &PlannedFile> = HashMap::new();
    let mut folded: HashMap<String, &PlannedFile> = HashMap::new();
    for p in plan {
        exact.insert(p.path.as_str(), p);
        folded.entry(fold(&p.path)).or_insert(p);
    }
    let mut placed = Vec::new();
    let mut missing = Vec::new();
    for (i, f) in files.iter().enumerate() {
        let found = exact
            .get(f.rel.as_str())
            .copied()
            .or_else(|| folded.get(&fold(&f.rel)).copied());
        match found {
            Some(p) => placed.push(Placed {
                file: i,
                plan: p.clone(),
                skip: skip_existing && p.existing.as_ref().is_some_and(|e| e.size == f.size),
            }),
            None => missing.push(i),
        }
    }
    (placed, missing)
}

/// For comparing paths as the server does: `\` as `/`, case ignored.
fn fold(path: &str) -> String {
    path.replace('\\', "/").to_lowercase()
}

// ------------------------------------------------------------ Windows names

/// Device names Windows reserves, with or without an extension.
const RESERVED: [&str; 6] = ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"];

fn is_reserved(stem: &str) -> bool {
    let s = stem.trim_end_matches(' ').to_uppercase();
    if RESERVED.contains(&s.as_str()) {
        return true;
    }
    let Some(rest) = s.strip_prefix("COM").or_else(|| s.strip_prefix("LPT")) else {
        return false;
    };
    let mut chars = rest.chars();
    matches!(
        (chars.next(), chars.next()),
        (Some('0'..='9' | '\u{b9}' | '\u{b2}' | '\u{b3}'), None)
    )
}

/// A name Windows accepts as it is (see the module's rules).
pub fn safe_name(name: &str) -> String {
    let mut s: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if (c as u32) < 0x20 => '_',
            c => c,
        })
        .collect();
    let kept = s.trim_end_matches(['.', ' ']).len();
    s.truncate(kept);
    if s.is_empty() {
        s.push('_');
    }
    // Windows reads a device name up to the first dot: `NUL.tar.gz` is `NUL`
    let first = s.find('.').filter(|&i| i > 0).unwrap_or(s.len());
    if is_reserved(&s[..first]) {
        s.insert(first, '_');
    }
    let (stem, ext) = last_ext(&s);
    fit(stem, ext, "")
}

/// `("Act 1", ".mp4")`; a name starting with its only dot has no extension.
fn last_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(0) | None => (name, ""),
        Some(i) => (&name[..i], &name[i..]),
    }
}

/// `stem + suffix + ext`, the stem cut so the whole is at most 255 UTF-16 units.
fn fit(stem: &str, ext: &str, suffix: &str) -> String {
    let units = |s: &str| s.encode_utf16().count();
    if units(stem) + units(suffix) + units(ext) <= MAX_LOCAL_NAME {
        return format!("{stem}{suffix}{ext}");
    }
    // a long "extension" (a dot early in a long name) isn't one: cut the whole
    let (stem, ext) = if units(ext) > 32 {
        (format!("{stem}{ext}"), "")
    } else {
        (stem.to_owned(), ext)
    };
    let room = MAX_LOCAL_NAME.saturating_sub(units(ext) + units(suffix));
    let mut cut = String::new();
    let mut used = 0;
    for c in stem.chars() {
        if used + c.len_utf16() > room {
            break;
        }
        used += c.len_utf16();
        cut.push(c);
    }
    let cut = cut.trim_end_matches(['.', ' ']);
    let cut = if cut.is_empty() { "_" } else { cut };
    format!("{cut}{suffix}{ext}")
}

/// Hands out names in one local folder, case ignored: `name`, then
/// `name (2)`, `name (3)`…
#[derive(Default)]
struct Names(HashSet<String>);

impl Names {
    fn take(&mut self, wanted: &str, keep_ext: bool) -> String {
        let safe = safe_name(wanted);
        if self.0.insert(safe.to_lowercase()) {
            return safe;
        }
        let (stem, ext) = if keep_ext { last_ext(&safe) } else { (safe.as_str(), "") };
        let mut n = 2;
        loop {
            let name = fit(stem, ext, &format!(" ({n})"));
            if self.0.insert(name.to_lowercase()) {
                return name;
            }
            n += 1;
        }
    }
}

/// A drive file to lay out: its id, its folder in the drive, its title and
/// when it was added (older files keep the plain name).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteFile {
    pub id: String,
    pub folder: String,
    pub title: String,
    pub added: String,
}

/// Where a drive's tree goes on this PC, as names under the local top folder.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Layout {
    /// Every folder, parents before children (each a list of local names).
    pub folders: Vec<Vec<String>>,
    /// File id → its local folder names and its local file name last.
    pub files: BTreeMap<String, Vec<String>>,
}

#[derive(Default)]
struct Node {
    /// Child folders by their name folded (lowercase), with the name as given.
    folders: BTreeMap<String, (String, Node)>,
    files: Vec<RemoteFile>,
}

/// Lays out a drive folder's tree: `root` is the folder's drive path (`""`:
/// the whole drive), `folders` every folder path under it (empty ones
/// included), `files` every file under it. Drive paths are compared case
/// ignored, as the server does.
pub fn layout(root: &str, folders: &[String], files: &[RemoteFile]) -> Layout {
    let strip = |path: &str| -> Option<Vec<String>> {
        let parts: Vec<String> = path.split('/').filter(|p| !p.is_empty()).map(str::to_owned).collect();
        let top: Vec<&str> = root.split('/').filter(|p| !p.is_empty()).collect();
        if parts.len() < top.len()
            || !parts
                .iter()
                .zip(&top)
                .all(|(a, b)| a.to_lowercase() == b.to_lowercase())
        {
            return None;
        }
        Some(parts[top.len()..].to_vec())
    };
    let mut tree = Node::default();
    for f in folders {
        if let Some(parts) = strip(f) {
            node_at(&mut tree, &parts);
        }
    }
    for f in files {
        if let Some(parts) = strip(&f.folder) {
            node_at(&mut tree, &parts).files.push(f.clone());
        }
    }
    let mut out = Layout::default();
    place(&tree, &mut Vec::new(), &mut out);
    out
}

/// The node for a folder path, made on the way when missing.
fn node_at<'a>(tree: &'a mut Node, parts: &[String]) -> &'a mut Node {
    let mut at = tree;
    for p in parts {
        at = &mut at
            .folders
            .entry(p.to_lowercase())
            .or_insert_with(|| (p.clone(), Node::default()))
            .1;
    }
    at
}

fn place(node: &Node, at: &mut Vec<String>, out: &mut Layout) {
    let mut names = Names::default();
    // folders first, in name order, then files oldest first
    let mut folders: Vec<&(String, Node)> = node.folders.values().collect();
    folders.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()).then_with(|| a.0.cmp(&b.0)));
    let mut files: Vec<&RemoteFile> = node.files.iter().collect();
    files.sort_by(|a, b| a.added.cmp(&b.added).then_with(|| a.id.cmp(&b.id)));
    let mut children = Vec::new();
    for (name, child) in folders {
        let local = names.take(name, false);
        children.push((local, child));
    }
    for f in files {
        let local = names.take(&f.title, true);
        let mut path = at.clone();
        path.push(local);
        out.files.insert(f.id.clone(), path);
    }
    for (local, child) in children {
        at.push(local);
        out.folders.push(at.clone());
        place(child, at, out);
        at.pop();
    }
}

/// A path Windows opens whatever its length: past 259 characters an absolute
/// path gets the `\\?\` prefix (`\\?\UNC\` for a network path). Elsewhere, or
/// when short, it is left as it is.
pub fn long_path(path: &Path) -> PathBuf {
    if cfg!(windows) {
        if let Some(s) = path.to_str() {
            if s.chars().count() > MAX_PLAIN_PATH {
                if let Some(v) = verbatim(s) {
                    return PathBuf::from(v);
                }
            }
        }
    }
    path.to_owned()
}

/// `C:\a` → `\\?\C:\a`, `\\server\share\a` → `\\?\UNC\server\share\a`;
/// `None` for a relative path. `/` is read as `\`, and `.` parts are dropped
/// (the prefix takes the path as it is).
fn verbatim(path: &str) -> Option<String> {
    if path.starts_with(r"\\?\") || path.starts_with(r"\\.\") {
        return Some(path.to_owned());
    }
    let p = path.replace('/', "\\");
    let clean = |rest: &str| {
        rest.split('\\')
            .filter(|s| !s.is_empty() && *s != ".")
            .collect::<Vec<_>>()
            .join("\\")
    };
    if let Some(unc) = p.strip_prefix(r"\\") {
        return Some(format!(r"\\?\UNC\{}", clean(unc)));
    }
    let b = p.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\' {
        return Some(format!(r"\\?\{}\{}", &p[..2], clean(&p[3..])));
    }
    None
}

/// A path as people read it: without the `\\?\` prefix.
pub fn shown(path: &Path) -> String {
    let s = path.display().to_string();
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    s.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use vault_core::api::ExistingFile;

    fn write(path: &Path, bytes: usize) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, vec![7u8; bytes]).unwrap();
    }

    #[test]
    fn a_walk_keeps_every_folder_names_and_case() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path().join("The Series");
        write(&top.join("Book 1/Session 1/Act 1.mp4"), 3);
        write(&top.join("Book 1/Session 1/act 2.MP4"), 4);
        write(&top.join("Book 2/Session 1/Act 1.mp4"), 5);
        std::fs::create_dir_all(top.join("Book 2/Empty/Deeper")).unwrap();
        write(&top.join("Book 1/.hidden.txt"), 1);
        write(&top.join(".git/config"), 1);
        write(&top.join("Book 1/desktop.ini"), 1);
        write(&top.join("Thumbs.db"), 1);

        let w = walk(std::slice::from_ref(&top));
        let rels: Vec<&str> = w.files.iter().map(|f| f.rel.as_str()).collect();
        assert_eq!(
            rels,
            [
                "The Series/Book 1/Session 1/Act 1.mp4",
                "The Series/Book 1/Session 1/act 2.MP4",
                "The Series/Book 2/Session 1/Act 1.mp4",
            ]
        );
        assert_eq!(w.bytes(), 12);
        assert_eq!(w.empty_folders, ["The Series/Book 2/Empty/Deeper"]);
        let mut skipped: Vec<(&str, &str)> = w.skipped.iter().map(|s| (s.rel.as_str(), s.reason.as_str())).collect();
        skipped.sort();
        assert_eq!(
            skipped,
            [
                ("The Series/.git", "hidden"),
                ("The Series/Book 1/.hidden.txt", "hidden"),
                ("The Series/Book 1/desktop.ini", "a system file"),
                ("The Series/Thumbs.db", "a system file"),
            ]
        );
    }

    #[test]
    fn a_picked_file_goes_up_by_its_name_and_a_twin_name_is_left_out() {
        let dir = tempfile::tempdir().unwrap();
        write(&dir.path().join("a/Notes.txt"), 2);
        write(&dir.path().join("b/notes.txt"), 2);
        let w = walk(&[dir.path().join("a/Notes.txt"), dir.path().join("b/notes.txt")]);
        assert_eq!(w.files.len(), 1);
        assert_eq!(w.files[0].rel, "Notes.txt");
        assert_eq!(w.skipped[0].rel, "notes.txt");
    }

    #[test]
    fn names_the_server_refuses_are_left_out_with_why() {
        let long = "x".repeat(65);
        assert!(refused_name(&long, true, &long).unwrap().contains("64"));
        assert!(refused_name(&long, false, "").is_none());
        assert!(refused_name(&"y".repeat(301), false, "").unwrap().contains("300"));
        let deep = format!("{}/z", "a/".repeat(130));
        assert!(refused_name("z", true, &deep).unwrap().contains("255"));
        assert!(refused_name("a\u{7}b", false, "").unwrap().contains("control"));
    }

    #[test]
    fn the_folder_path_limit_counts_the_drive_folder_it_goes_into() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path().join("Top");
        // "Top/<60>/<60>" is 125 characters: fine at the drive's top level
        let (a, b) = ("a".repeat(60), "b".repeat(60));
        write(&top.join(&a).join(&b).join("f.txt"), 1);
        let w = walk(std::slice::from_ref(&top));
        assert!(w.skipped.is_empty(), "{:?}", w.skipped);
        assert_eq!(w.files.len(), 1);

        // inside a drive folder whose path is 200 characters, "<base>/Top/<60>" is
        // 265: the server would refuse it, so it is left out here, with why
        let base = format!(
            "{}/{}/{}/{}",
            "c".repeat(50),
            "d".repeat(50),
            "e".repeat(50),
            "f".repeat(47)
        );
        assert_eq!(base.chars().count(), 200);
        let w = walk_into(std::slice::from_ref(&top), &base);
        assert!(w.files.is_empty(), "{:?}", w.files);
        assert_eq!(w.skipped.len(), 1, "{:?}", w.skipped);
        assert_eq!(w.skipped[0].rel, format!("Top/{a}"));
        assert!(w.skipped[0].reason.contains("255"), "{}", w.skipped[0].reason);
        // "Top" itself (204) still fits: it stays, as an empty folder
        assert_eq!(w.empty_folders, ["Top"]);
    }

    #[test]
    fn a_folder_downloads_temp_file_never_goes_up() {
        let file = Facts {
            dir: false,
            link: false,
            hidden: false,
            system: false,
            size: 1,
        };
        assert_eq!(
            rule_out("Act 1.mp4.dvpart", file),
            Some("a download that isn't finished")
        );
        assert_eq!(
            rule_out("Act 1.mp4.DVPART", file),
            Some("a download that isn't finished")
        );
        assert_eq!(rule_out("Act 1.mp4.part", file), None);
        assert_eq!(rule_out("x.dvpart", Facts { dir: true, ..file }), None);
    }

    #[test]
    fn the_rules_for_what_is_left_out() {
        let plain = Facts {
            dir: false,
            link: false,
            hidden: false,
            system: false,
            size: 1,
        };
        assert_eq!(rule_out("Act 1.mp4", plain), None);
        assert_eq!(rule_out(".DS_Store", plain), Some("hidden"));
        assert_eq!(rule_out("DESKTOP.INI", plain), Some("a system file"));
        assert_eq!(rule_out("x", Facts { hidden: true, ..plain }), Some("hidden"));
        assert_eq!(rule_out("x", Facts { system: true, ..plain }), Some("a system file"));
        assert_eq!(
            rule_out("x", Facts { link: true, ..plain }),
            Some("a link (links are not followed)")
        );
    }

    #[cfg(unix)]
    #[test]
    fn links_are_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path().join("Top");
        write(&top.join("a.txt"), 1);
        std::os::unix::fs::symlink(&top, top.join("loop")).unwrap();
        let w = walk(std::slice::from_ref(&top));
        assert_eq!(w.files.len(), 1);
        assert_eq!(w.skipped[0].rel, "Top/loop");
    }

    #[cfg(windows)]
    #[test]
    fn hidden_and_system_attributes_count() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path().join("Top");
        write(&top.join("seen.txt"), 1);
        write(&top.join("secret.txt"), 1);
        let status = std::process::Command::new("attrib")
            .arg("+h")
            .arg(top.join("secret.txt"))
            .status()
            .unwrap();
        assert!(status.success());
        let w = walk(std::slice::from_ref(&top));
        assert_eq!(w.files.len(), 1);
        assert_eq!(w.files[0].rel, "Top/seen.txt");
        assert_eq!(w.skipped[0].reason, "hidden");
    }

    fn planned(path: &str, size: u64, existing: Option<u64>) -> PlannedFile {
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
        PlannedFile {
            path: path.to_owned(),
            name: name.to_owned(),
            folder: folder.to_owned(),
            folder_id: None,
            size,
            existing: existing.map(|size| ExistingFile {
                file_id: "vv_old".into(),
                size,
            }),
        }
    }

    fn local(rel: &str, size: u64) -> LocalFile {
        LocalFile {
            path: PathBuf::from(rel),
            rel: rel.to_owned(),
            size,
        }
    }

    #[test]
    fn the_plan_is_matched_and_files_already_there_are_skipped() {
        let files = [
            local("S/a.bin", 3),
            local("S/B/c.bin", 5),
            local("S/B/d.bin", 6),
            local("S/e.bin", 1),
        ];
        let plan = [
            planned("S/a.bin", 3, Some(3)),   // same size: skip
            planned("s/b/C.BIN", 5, None),    // found with case ignored
            planned("S/B/d.bin", 6, Some(2)), // other size: send
        ];
        let (placed, missing) = match_plan(&files, &plan, true);
        let got: Vec<(usize, bool)> = placed.iter().map(|p| (p.file, p.skip)).collect();
        assert_eq!(got, [(0, true), (1, false), (2, false)]);
        assert_eq!(missing, [3]);
        let (placed, _) = match_plan(&files, &plan, false);
        assert!(placed.iter().all(|p| !p.skip));
    }

    #[test]
    fn windows_names() {
        assert_eq!(safe_name("Act 1.mp4"), "Act 1.mp4");
        assert_eq!(safe_name("a<b>c:d\"e/f\\g|h?i*j"), "a_b_c_d_e_f_g_h_i_j");
        assert_eq!(safe_name("tab\there"), "tab_here");
        assert_eq!(safe_name("Notes. . "), "Notes");
        assert_eq!(safe_name("..."), "_");
        assert_eq!(safe_name("CON"), "CON_");
        assert_eq!(safe_name("con.txt"), "con_.txt");
        assert_eq!(safe_name("NUL.tar.gz"), "NUL_.tar.gz");
        assert_eq!(safe_name("COM1"), "COM1_");
        assert_eq!(safe_name("lpt9.log"), "lpt9_.log");
        assert_eq!(safe_name("COM\u{b9}"), "COM\u{b9}_");
        assert_eq!(safe_name("COM10"), "COM10");
        assert_eq!(safe_name("CONSOLE.txt"), "CONSOLE.txt");
        assert_eq!(safe_name("Ünïcødé ✓.txt"), "Ünïcødé ✓.txt");
        let long = format!("{}.mkv", "a".repeat(400));
        let cut = safe_name(&long);
        assert_eq!(cut.encode_utf16().count(), 255);
        assert!(cut.ends_with("a.mkv"));
    }

    #[test]
    fn names_that_differ_only_in_case_are_told_apart() {
        let mut n = Names::default();
        assert_eq!(n.take("Act 1.mp4", true), "Act 1.mp4");
        assert_eq!(n.take("act 1.MP4", true), "act 1 (2).MP4");
        assert_eq!(n.take("ACT 1.mp4", true), "ACT 1 (3).mp4");
        assert_eq!(n.take("Book.", false), "Book");
        assert_eq!(n.take("book", false), "book (2)");
    }

    fn remote(id: &str, folder: &str, title: &str, added: &str) -> RemoteFile {
        RemoteFile {
            id: id.into(),
            folder: folder.into(),
            title: title.into(),
            added: added.into(),
        }
    }

    #[test]
    fn a_drive_tree_is_laid_out_under_its_folder() {
        let folders = [
            "The Series".to_owned(),
            "The Series/Book 1".to_owned(),
            "The Series/Book 1/Session 1".to_owned(),
            "The Series/Empty".to_owned(),
            "Elsewhere".to_owned(),
        ];
        let files = [
            remote("f2", "The Series/Book 1/Session 1", "Act 1.mp4", "2026-12-02"),
            remote("f1", "The Series/Book 1/Session 1", "act 1.mp4", "2026-12-01"),
            remote("f3", "the series/book 1", "CON.txt", "2026-12-01"),
            remote("f4", "Elsewhere", "x.bin", "2026-12-01"),
            remote("f5", "The Series", "Book 1", "2026-12-01"),
        ];
        let l = layout("The Series", &folders, &files);
        let v = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(l.folders, [v(&["Book 1"]), v(&["Book 1", "Session 1"]), v(&["Empty"])]);
        // the older one keeps the name
        assert_eq!(l.files["f1"], v(&["Book 1", "Session 1", "act 1.mp4"]));
        assert_eq!(l.files["f2"], v(&["Book 1", "Session 1", "Act 1 (2).mp4"]));
        assert_eq!(l.files["f3"], v(&["Book 1", "CON_.txt"]));
        // a file named like a folder beside it
        assert_eq!(l.files["f5"], v(&["Book 1 (2)"]));
        assert!(!l.files.contains_key("f4"));
        // the whole drive
        let all = layout("", &folders, &files);
        assert_eq!(all.files["f4"], v(&["Elsewhere", "x.bin"]));
        // the same input lays out the same way
        assert_eq!(layout("The Series", &folders, &files), l);
    }

    #[test]
    fn long_paths_get_the_prefix() {
        assert_eq!(verbatim(r"C:\Downloads\a"), Some(r"\\?\C:\Downloads\a".to_owned()));
        assert_eq!(verbatim("D:/x/./y"), Some(r"\\?\D:\x\y".to_owned()));
        assert_eq!(verbatim(r"\\nas\share\a"), Some(r"\\?\UNC\nas\share\a".to_owned()));
        assert_eq!(verbatim(r"\\?\C:\a"), Some(r"\\?\C:\a".to_owned()));
        assert_eq!(verbatim(r"relative\a"), None);
        assert_eq!(shown(Path::new(r"\\?\C:\a")), r"C:\a");
        assert_eq!(shown(Path::new(r"\\?\UNC\nas\s")), r"\\nas\s");
        let short = Path::new(r"C:\a\b.txt");
        assert_eq!(long_path(short), short);
        if cfg!(windows) {
            let long = format!(r"C:\{}\b.txt", "d".repeat(300));
            assert!(long_path(Path::new(&long)).to_str().unwrap().starts_with(r"\\?\C:\"));
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_path_over_260_characters_is_written_and_read() {
        let dir = tempfile::tempdir().unwrap();
        let mut path = dir.path().to_owned();
        for i in 0..6 {
            path.push(format!("{i}-{}", "x".repeat(60)));
        }
        let dirs = long_path(&path);
        std::fs::create_dir_all(&dirs).unwrap();
        let file = long_path(&path.join("Act 1.mp4"));
        assert!(file.to_str().unwrap().len() > 260);
        std::fs::write(&file, b"abc").unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"abc");
    }
}
