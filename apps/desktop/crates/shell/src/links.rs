//! `discvault://` links (ARCHITECTURE §3.3, T5.2).
//!
//! - **Forms:** `discvault://join/<code>` (an invite: the drive's Join dialog
//!   with the code, looked up; joining still takes the Join button), and
//!   `discvault://drive/<drive>[/<folder>/…][?file=<id>]` (that drive or
//!   folder, with the file selected), the same shape as the website's
//!   `/drive/…` links. Anything else is ignored.
//! - **Registered** for this Windows user under `HKCU\Software\Classes\discvault`,
//!   pointing at the exe that runs, at every start (so a moved, portable or
//!   preview exe takes the links over) and in Velopack's install hook; removed
//!   in its uninstall hook when it still points at that exe.
//! - **Handed over:** Windows starts the exe with the link as its argument. That
//!   launch writes it to `link-inbox.txt` in the profile's data folder before
//!   asking for single-instance, so the copy already running finds it when it
//!   is asked to show its window (or this copy, at its own start). A link is
//!   only taken while fresh (two minutes), once.
//! - **Delivered:** the link waits here until the drive is on screen; the page
//!   is told (`discvault-link`) and takes it with `take_link`. Before sign-in it
//!   keeps waiting.

use std::{
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// The event that tells the page a link waits.
pub const EVENT: &str = "discvault-link";

const INBOX: &str = "link-inbox.txt";

/// A link older than this is from some other time: never acted on.
const FRESH_SECS: u64 = 120;

/// Where Windows looks up the scheme, under HKEY_CURRENT_USER.
#[cfg(windows)]
const KEY: &str = r"Software\Classes\discvault";

/// What a link asks for. JSON: `{ "kind": "join", "code": "…" }`,
/// `{ "kind": "drive", "drive": "sp_x", "path": ["The Series"], "file": "vv_a" }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DeepLink {
    Join {
        code: String,
    },
    Drive {
        drive: String,
        path: Vec<String>,
        file: Option<String>,
    },
}

/// Ids in a link: letters, digits, `-`, `_` and `.` (some letter or digit), at most 128.
fn id_ok(s: &str) -> bool {
    s.len() <= 128
        && s.bytes().any(|b| b.is_ascii_alphanumeric())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Invite codes: letters, digits, `-` and `_`, at most 64.
fn code_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// A folder name in a link's path: no slashes or control characters, not `.` or `..`.
fn folder_ok(s: &str) -> bool {
    !s.trim().is_empty()
        && s.len() <= 255
        && s != "."
        && s != ".."
        && !s.chars().any(|c| c == '/' || c == '\\' || c.is_control())
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Reads a `discvault://` link (any case for the scheme and the kind, with or
/// without `//`, a trailing `/` or a `#…`). `None` for anything else.
pub fn parse(url: &str) -> Option<DeepLink> {
    let url = url.trim();
    if url.len() > 2048 {
        return None;
    }
    let scheme = url.get(..10)?;
    if !scheme.eq_ignore_ascii_case("discvault:") {
        return None;
    }
    let rest = url[10..].trim_start_matches('/');
    let rest = rest.split('#').next().unwrap_or_default();
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let mut parts = path.split('/').filter(|p| !p.is_empty());
    let what = parts.next()?;
    if what.eq_ignore_ascii_case("join") {
        let code = percent_decode(parts.next()?)?;
        (parts.next().is_none() && code_ok(&code)).then_some(DeepLink::Join { code })
    } else if what.eq_ignore_ascii_case("drive") {
        let drive = percent_decode(parts.next()?)?;
        if !id_ok(&drive) {
            return None;
        }
        let path = parts
            .map(|p| percent_decode(p).filter(|p| folder_ok(p)))
            .collect::<Option<Vec<_>>>()?;
        if path.len() > 64 {
            return None;
        }
        let mut file = None;
        for pair in query.split('&') {
            if let Some(("file", value)) = pair.split_once('=') {
                let id = percent_decode(value)?;
                if !id_ok(&id) {
                    return None;
                }
                file = Some(id);
            }
        }
        Some(DeepLink::Drive { drive, path, file })
    } else {
        None
    }
}

/// The first `discvault://` link among a launch's arguments, as given.
pub fn from_args(args: &[String]) -> Option<&str> {
    args.iter().skip(1).map(String::as_str).find(|a| parse(a).is_some())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Leaves the link for the copy that runs (or for this one's start). Written
/// whole: a temporary file renamed over the inbox.
pub fn post(dir: &Path, url: &str) {
    let _ = std::fs::create_dir_all(dir);
    let tmp = dir.join(format!("{INBOX}.{}", std::process::id()));
    if std::fs::write(&tmp, format!("{}\n{}", now_secs(), url.trim())).is_ok()
        && std::fs::rename(&tmp, dir.join(INBOX)).is_err()
    {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// The link in the inbox, if it's fresh; the inbox is emptied either way.
pub fn take_inbox(dir: &Path) -> Option<DeepLink> {
    let path = dir.join(INBOX);
    let text = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    read_inbox(&text, now_secs())
}

fn read_inbox(text: &str, now: u64) -> Option<DeepLink> {
    let (when, url) = text.split_once('\n')?;
    let when: u64 = when.trim().parse().ok()?;
    if when > now + FRESH_SECS || now.saturating_sub(when) > FRESH_SECS {
        return None;
    }
    parse(url)
}

/// The link waiting for the page.
static PENDING: Mutex<Option<DeepLink>> = Mutex::new(None);

/// Takes a link from the inbox, keeps it for the page and tells the page.
/// Returns whether there was one.
pub fn receive(app: &AppHandle, dir: &Path) -> bool {
    let Some(link) = take_inbox(dir) else { return false };
    tracing::info!(
        "a discvault:// link arrived ({})",
        match &link {
            DeepLink::Join { .. } => "join",
            DeepLink::Drive { .. } => "drive",
        }
    );
    *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = Some(link);
    let _ = app.emit(EVENT, ());
    true
}

/// The link waiting for the drive, once (the page asks when the drive opens
/// and when it's told one arrived).
#[tauri::command]
pub fn take_link() -> Option<DeepLink> {
    PENDING.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// What Windows runs for a link: this exe with the link as its argument.
pub fn command_for(exe: &Path) -> String {
    format!("\"{}\" \"%1\"", exe.display())
}

/// Whether this copy should own the scheme: the installed app and the preview
/// do; a copy started with a profile of its own (tests, live drivers) doesn't,
/// since a clicked link would start the exe without that profile. CI's e2e asks
/// for it with `DISCVAULT_REGISTER_LINKS=1` (test-hooks builds only).
pub fn should_register(profile_given: bool) -> bool {
    !profile_given || asked_by_test()
}

#[cfg(feature = "test-hooks")]
fn asked_by_test() -> bool {
    std::env::var("DISCVAULT_REGISTER_LINKS").is_ok_and(|v| v == "1")
}

#[cfg(not(feature = "test-hooks"))]
fn asked_by_test() -> bool {
    false
}

/// Points `discvault://` at this exe for this Windows user, unless it does
/// already. Returns whether anything was written.
#[cfg(windows)]
pub fn register(exe: &Path) -> Result<bool, String> {
    let command = command_for(exe);
    let open = format!(r"{KEY}\shell\open\command");
    if reg::read(&open, None).as_deref() == Some(command.as_str()) && reg::read(KEY, Some("URL Protocol")).is_some() {
        return Ok(false);
    }
    reg::write(KEY, None, "URL:DiscVault link")?;
    reg::write(KEY, Some("URL Protocol"), "")?;
    reg::write(
        &format!(r"{KEY}\DefaultIcon"),
        None,
        &format!("\"{}\",0", exe.display()),
    )?;
    reg::write(&open, None, &command)?;
    Ok(true)
}

/// Removes the scheme if it still opens this exe (Velopack's uninstall hook).
#[cfg(windows)]
pub fn unregister(exe: &Path) {
    let open = format!(r"{KEY}\shell\open\command");
    if reg::read(&open, None).is_some_and(|c| c.eq_ignore_ascii_case(&command_for(exe))) {
        reg::delete_tree(KEY);
    }
}

#[cfg(not(windows))]
pub fn register(_exe: &Path) -> Result<bool, String> {
    Ok(false)
}

#[cfg(not(windows))]
pub fn unregister(_exe: &Path) {}

/// At start: the scheme opens this exe from now on (repaired if it moved).
pub fn register_this_exe() {
    match std::env::current_exe()
        .map_err(|e| e.to_string())
        .and_then(|exe| register(&exe))
    {
        Ok(true) => tracing::info!("discvault:// links open this copy now"),
        Ok(false) => {}
        Err(e) => tracing::warn!("couldn't register discvault:// links: {e}"),
    }
}

/// The current user's registry: values as text (`REG_SZ`).
#[cfg(windows)]
mod reg {
    use windows_sys::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{RegDeleteTreeW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ},
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// A value under `HKCU\<key>`; `None` for the key's default value.
    pub fn read(key: &str, name: Option<&str>) -> Option<String> {
        let key = wide(key);
        let name = name.map(wide);
        let name_ptr = name.as_ref().map_or(std::ptr::null(), |n| n.as_ptr());
        let mut len: u32 = 0;
        // SAFETY: NUL-terminated strings that outlive the call; asks only for the size.
        let rc = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name_ptr,
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut len,
            )
        };
        if rc != ERROR_SUCCESS || len == 0 {
            return None;
        }
        let mut buf = vec![0u16; (len as usize).div_ceil(2)];
        // SAFETY: `buf` holds `len` bytes; the strings are NUL-terminated.
        let rc = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name_ptr,
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut len,
            )
        };
        if rc != ERROR_SUCCESS {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..end]))
    }

    /// Writes a text value, making the key if it isn't there.
    pub fn write(key: &str, name: Option<&str>, value: &str) -> Result<(), String> {
        let k = wide(key);
        let n = name.map(wide);
        let name_ptr = n.as_ref().map_or(std::ptr::null(), |n| n.as_ptr());
        let data = wide(value);
        // SAFETY: NUL-terminated strings; `data` is `data.len() * 2` bytes.
        let rc = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                k.as_ptr(),
                name_ptr,
                REG_SZ,
                data.as_ptr().cast(),
                (data.len() * 2) as u32,
            )
        };
        if rc == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(format!(r"HKCU\{key} {}: error {rc}", name.unwrap_or("(default)")))
        }
    }

    pub fn delete_tree(key: &str) {
        let k = wide(key);
        // SAFETY: a NUL-terminated string that outlives the call.
        unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, k.as_ptr()) };
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn drive(drive: &str, path: &[&str], file: Option<&str>) -> Option<DeepLink> {
        Some(DeepLink::Drive {
            drive: drive.into(),
            path: path.iter().map(|p| (*p).to_owned()).collect(),
            file: file.map(str::to_owned),
        })
    }

    #[test]
    fn join_links_carry_their_code() {
        let join = |c: &str| Some(DeepLink::Join { code: c.into() });
        assert_eq!(parse("discvault://join/AbCd1234efgh"), join("AbCd1234efgh"));
        assert_eq!(parse("  DiscVault://JOIN/AbCd1234efgh/  "), join("AbCd1234efgh"));
        assert_eq!(parse("discvault:join/AbCd_1234-fg"), join("AbCd_1234-fg"));
        assert_eq!(parse("discvault://join/AbCd1234efgh?from=site#x"), join("AbCd1234efgh"));
        for bad in [
            "discvault://join",
            "discvault://join/",
            "discvault://join/a/b",
            "discvault://join/ab%2Fcd",
            "discvault://join/ab cd",
            "discvault://join/%zz",
            "https://discvault.onrender.com/join/AbCd1234efgh",
            "discvault://leave/AbCd1234efgh",
            "",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
        assert_eq!(parse(&format!("discvault://join/{}", "a".repeat(65))), None);
    }

    #[test]
    fn drive_links_go_to_a_folder_and_a_file() {
        assert_eq!(parse("discvault://drive/sp_x"), drive("sp_x", &[], None));
        assert_eq!(parse("discvault://drive/sp_x/"), drive("sp_x", &[], None));
        assert_eq!(
            parse("discvault://drive/sp_x/The%20Series/Book%201?file=vv_abc"),
            drive("sp_x", &["The Series", "Book 1"], Some("vv_abc"))
        );
        assert_eq!(
            parse("discvault://drive/sp_x?other=1&file=vv_a"),
            drive("sp_x", &[], Some("vv_a"))
        );
        assert_eq!(
            parse("discvault://drive/sp_x/Fotos%20%C3%A9t%C3%A9"),
            drive("sp_x", &["Fotos été"], None)
        );
        for bad in [
            "discvault://drive",
            "discvault://drive/sp%2Fx",
            "discvault://drive/../x",
            "discvault://drive/sp_x/..",
            "discvault://drive/sp_x/a%2Fb",
            "discvault://drive/sp_x/a%5Cb",
            "discvault://drive/sp_x/%0A",
            "discvault://drive/sp_x?file=../x",
            "discvault://drive/sp_x?file=%zz",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_launch_finds_its_link_among_its_arguments() {
        let args = |a: &[&str]| a.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            from_args(&args(&["DiscVault.exe", "discvault://join/AbCd1234efgh"])),
            Some("discvault://join/AbCd1234efgh")
        );
        assert_eq!(from_args(&args(&["DiscVault.exe", "--hidden"])), None);
        // the exe's own path is never taken for a link
        assert_eq!(from_args(&args(&["discvault://join/AbCd1234efgh"])), None);
        assert_eq!(from_args(&args(&["DiscVault.exe", "discvault://nope"])), None);
    }

    #[test]
    fn the_inbox_hands_a_fresh_link_over_once() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(take_inbox(dir.path()), None);
        post(dir.path(), "discvault://join/AbCd1234efgh");
        assert_eq!(
            take_inbox(dir.path()),
            Some(DeepLink::Join {
                code: "AbCd1234efgh".into()
            })
        );
        assert_eq!(take_inbox(dir.path()), None);
        // the newest wins
        post(dir.path(), "discvault://join/AAAAAAAAAAAA");
        post(dir.path(), "discvault://drive/sp_x");
        assert_eq!(take_inbox(dir.path()), drive("sp_x", &[], None));
    }

    #[test]
    fn an_old_link_is_never_acted_on() {
        let link = "discvault://join/AbCd1234efgh";
        assert!(read_inbox(&format!("1000\n{link}"), 1000 + FRESH_SECS).is_some());
        assert_eq!(read_inbox(&format!("1000\n{link}"), 1001 + FRESH_SECS), None);
        assert_eq!(read_inbox(&format!("{}\n{link}", 1001 + FRESH_SECS), 1000), None);
        assert_eq!(read_inbox(link, 1000), None);
        assert_eq!(read_inbox(&format!("soon\n{link}"), 1000), None);
    }

    #[test]
    fn windows_runs_this_exe_with_the_link() {
        let exe = PathBuf::from(r"E:\Apps\DiscVault\current\DiscVault.exe");
        assert_eq!(command_for(&exe), r#""E:\Apps\DiscVault\current\DiscVault.exe" "%1""#);
    }

    #[test]
    fn only_copies_without_a_profile_of_their_own_take_the_scheme() {
        assert!(should_register(false));
        assert!(!should_register(true));
    }

    #[test]
    fn links_read_as_the_page_expects() {
        let json = serde_json::to_value(parse("discvault://drive/sp_x/A?file=vv_a").unwrap()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "kind": "drive", "drive": "sp_x", "path": ["A"], "file": "vv_a" })
        );
        let json = serde_json::to_value(parse("discvault://join/AbCd1234efgh").unwrap()).unwrap();
        assert_eq!(json, serde_json::json!({ "kind": "join", "code": "AbCd1234efgh" }));
    }
}
