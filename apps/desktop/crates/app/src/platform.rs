//! Windows bits (plan A6/A7): the saved sign-in in Credential Manager, keeping
//! the PC awake during transfers, the animation switch and the PC's name. Other
//! systems get stand-ins so the app still builds and its tests run there.

/// The generic credential that holds the device session. `DISCVAULT_PROFILE`
/// gives a second, separate sign-in on the same PC (plan E2, and the live test).
#[cfg(windows)]
fn target() -> String {
    match std::env::var("DISCVAULT_PROFILE") {
        Ok(p) if !p.trim().is_empty() => format!("DiscVault/session/{}", p.trim()),
        _ => "DiscVault/session".to_owned(),
    }
}

/// A NUL-terminated wide string for the W functions.
#[cfg(windows)]
fn wide(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// The saved device session, if there is one.
#[cfg(windows)]
pub fn read_session() -> Option<String> {
    use windows_sys::Win32::Security::Credentials::{CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC};
    let target = wide(&target());
    let mut cred: *mut CREDENTIALW = std::ptr::null_mut();
    // SAFETY: `target` is NUL-terminated and outlives the call. On success CredReadW
    // points `cred` at one CREDENTIALW it allocated; it is freed below with CredFree.
    let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &raw mut cred) };
    if ok == 0 || cred.is_null() {
        return None;
    }
    // SAFETY: `cred` stays valid until CredFree, and its blob holds
    // CredentialBlobSize bytes (or is null when empty).
    let token = unsafe {
        let c = &*cred;
        if c.CredentialBlob.is_null() || c.CredentialBlobSize == 0 {
            None
        } else {
            let bytes = std::slice::from_raw_parts(c.CredentialBlob, c.CredentialBlobSize as usize);
            String::from_utf8(bytes.to_vec()).ok()
        }
    };
    // SAFETY: `cred` came from CredReadW and is freed exactly once; nothing borrows it any more.
    unsafe { CredFree(cred.cast_const().cast()) };
    token
}

/// Saves the device session for this Windows user on this PC.
#[cfg(windows)]
pub fn save_session(token: &str) -> Result<(), String> {
    use windows_sys::Win32::Security::Credentials::{
        CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };
    let mut target = wide(&target());
    let mut user = wide("DiscVault");
    let size = u32::try_from(token.len()).map_err(|_| "The sign-in is too long to save.".to_owned())?;
    // SAFETY: CREDENTIALW is plain data (integers and raw pointers); all zeroes is a valid empty value.
    let mut cred: CREDENTIALW = unsafe { std::mem::zeroed() };
    cred.Type = CRED_TYPE_GENERIC;
    cred.TargetName = target.as_mut_ptr();
    cred.UserName = user.as_mut_ptr();
    cred.CredentialBlobSize = size;
    cred.CredentialBlob = token.as_ptr().cast_mut();
    cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
    // SAFETY: every pointer in `cred` points into `target`, `user` or `token`, which all
    // outlive the call; CredWriteW only reads through them.
    let ok = unsafe { CredWriteW(&raw const cred, 0) };
    if ok == 0 {
        return Err(format!(
            "Couldn't save your sign-in in Windows: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

/// Removes the saved device session. Nothing saved is fine too.
#[cfg(windows)]
pub fn forget_session() {
    use windows_sys::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};
    let target = wide(&target());
    // SAFETY: `target` is NUL-terminated and outlives the call.
    unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
}

/// Keeps the PC from sleeping while `on` (uploads, downloads). Windows ties the
/// request to the calling thread, so call it from the UI thread, which lives as
/// long as the app.
#[cfg(windows)]
pub fn keep_awake(on: bool) {
    use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
    let flags = if on {
        ES_CONTINUOUS | ES_SYSTEM_REQUIRED
    } else {
        ES_CONTINUOUS
    };
    // SAFETY: only sets this thread's execution-state flags; no pointers involved.
    unsafe { SetThreadExecutionState(flags) };
}

/// Windows' own "Animation effects" switch (Settings, Accessibility, Visual
/// effects). Reduce motion starts out the other way round from it.
#[cfg(windows)]
pub fn windows_animates() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION};
    let mut on: i32 = 1;
    // SAFETY: SPI_GETCLIENTAREAANIMATION writes one BOOL to the pointer given.
    let ok = unsafe { SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, (&raw mut on).cast(), 0) };
    ok == 0 || on != 0
}

/// Stand-in for Credential Manager: kept for this run only.
#[cfg(not(windows))]
static SESSION: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

#[cfg(not(windows))]
pub fn read_session() -> Option<String> {
    SESSION
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone()
}

#[cfg(not(windows))]
pub fn save_session(token: &str) -> Result<(), String> {
    *SESSION.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(token.to_owned());
    Ok(())
}

#[cfg(not(windows))]
pub fn forget_session() {
    *SESSION.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
}

#[cfg(not(windows))]
pub fn keep_awake(_on: bool) {}

#[cfg(not(windows))]
pub fn windows_animates() -> bool {
    true
}

/// The name shown for this device in the signed-in devices list.
pub fn device_name() -> String {
    std::env::var("COMPUTERNAME")
        .ok()
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Windows PC".to_owned())
}
