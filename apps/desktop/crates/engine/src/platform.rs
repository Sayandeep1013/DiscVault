//! Windows bits (plan A6/A7): the saved sign-in in Credential Manager, keeping
//! the PC awake during transfers, the animation switch and the PC's name. Other
//! systems get stand-ins so the app still builds and its tests run there.

/// `DISCVAULT_PROFILE`, trimmed: a second, separate set of sign-ins on the
/// same PC (plan E2, the live tests). `None` for the real app.
pub fn profile() -> Option<String> {
    std::env::var("DISCVAULT_PROFILE")
        .ok()
        .map(|p| p.trim().to_owned())
        .filter(|p| !p.is_empty())
}

/// The credential of the one sign-in 0.1.x had: `DiscVault/session`, or
/// `DiscVault/session/<profile>`. It is never renamed or moved, so an update
/// keeps that account signed in and a 0.1.x copy still finds it.
pub fn legacy_target(profile: Option<&str>) -> String {
    match profile {
        Some(p) => format!("DiscVault/session/{p}"),
        None => "DiscVault/session".to_owned(),
    }
}

/// The credential of each account added since 0.2: `DiscVault/account/<id>`,
/// or `DiscVault/<profile>/account/<id>`. Nothing clashes with the legacy
/// names, profiles included.
pub fn account_target(profile: Option<&str>, user_id: &str) -> String {
    match profile {
        Some(p) => format!("DiscVault/{p}/account/{user_id}"),
        None => format!("DiscVault/account/{user_id}"),
    }
}

/// Where saved sign-ins are kept, by credential name ("target"). The app uses
/// [`SystemCredentials`]; tests and drivers use [`MemoryCredentials`], so they
/// never touch the real Credential Manager. A sign-in is a secret: nothing
/// here logs or prints one.
pub trait CredentialStore: Send + Sync {
    /// The secret saved under `target`. `Ok(None)` only when nothing is saved
    /// there; any other failure is an error, never "signed out".
    fn lookup(&self, target: &str) -> Result<Option<String>, String>;
    /// The secret saved under `target`, when it could be read.
    fn read(&self, target: &str) -> Option<String> {
        self.lookup(target).ok().flatten()
    }
    fn write(&self, target: &str, secret: &str) -> Result<(), String>;
    /// Nothing saved under `target` is fine too.
    fn delete(&self, target: &str);
    /// The targets saved whose names start with `prefix` (never the secrets).
    fn targets_with_prefix(&self, prefix: &str) -> Result<Vec<String>, String>;
}

/// Windows Credential Manager: generic credentials for this Windows user,
/// kept on this PC. Elsewhere, a stand-in kept for this run only.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemCredentials;

/// Saved sign-ins in memory, for tests.
#[derive(Default)]
pub struct MemoryCredentials {
    saved: std::sync::Mutex<std::collections::HashMap<String, String>>,
    /// Reads fail, as Credential Manager can for a moment.
    failing: std::sync::atomic::AtomicBool,
}

/// The targets only: a sign-in never shows up in a log or a failed test's output.
impl std::fmt::Debug for MemoryCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MemoryCredentials")
            .field("targets", &self.targets())
            .finish()
    }
}

impl MemoryCredentials {
    fn map(&self) -> std::sync::MutexGuard<'_, std::collections::HashMap<String, String>> {
        self.saved.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// From now on every read fails (`on`), or works again.
    pub fn fail_reads(&self, on: bool) {
        self.failing.store(on, std::sync::atomic::Ordering::SeqCst);
    }

    fn check(&self) -> Result<(), String> {
        if self.failing.load(std::sync::atomic::Ordering::SeqCst) {
            Err("Windows couldn't read the saved sign-in (a test's failure)".into())
        } else {
            Ok(())
        }
    }

    /// The targets saved, sorted (never the secrets).
    pub fn targets(&self) -> Vec<String> {
        let mut t: Vec<String> = self.map().keys().cloned().collect();
        t.sort();
        t
    }
}

impl CredentialStore for MemoryCredentials {
    fn lookup(&self, target: &str) -> Result<Option<String>, String> {
        self.check()?;
        Ok(self.map().get(target).cloned())
    }

    fn write(&self, target: &str, secret: &str) -> Result<(), String> {
        self.map().insert(target.to_owned(), secret.to_owned());
        Ok(())
    }

    fn delete(&self, target: &str) {
        self.map().remove(target);
    }

    fn targets_with_prefix(&self, prefix: &str) -> Result<Vec<String>, String> {
        self.check()?;
        Ok(self.targets().into_iter().filter(|t| t.starts_with(prefix)).collect())
    }
}

/// One account's saved sign-in: a credential store and the name it is kept under.
#[derive(Clone)]
pub struct SessionSlot {
    store: std::sync::Arc<dyn CredentialStore>,
    target: String,
}

impl SessionSlot {
    pub fn new(store: std::sync::Arc<dyn CredentialStore>, target: impl Into<String>) -> Self {
        Self {
            store,
            target: target.into(),
        }
    }

    /// The 0.1.x sign-in in Credential Manager (`DISCVAULT_PROFILE` honoured).
    pub fn legacy() -> Self {
        Self::new(
            std::sync::Arc::new(SystemCredentials),
            legacy_target(profile().as_deref()),
        )
    }

    pub fn target(&self) -> &str {
        &self.target
    }

    pub fn read(&self) -> Option<String> {
        self.store.read(&self.target)
    }

    /// As [`read`](Self::read), but a failed read is an error, not "none".
    pub fn lookup(&self) -> Result<Option<String>, String> {
        self.store.lookup(&self.target)
    }

    pub fn save(&self, token: &str) -> Result<(), String> {
        self.store.write(&self.target, token)
    }

    pub fn forget(&self) {
        self.store.delete(&self.target);
    }
}

impl std::fmt::Debug for SessionSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionSlot").field("target", &self.target).finish()
    }
}

/// The saved 0.1.x device session, if there is one (the egui app's only sign-in).
pub fn read_session() -> Option<String> {
    SessionSlot::legacy().read()
}

/// Saves the 0.1.x device session for this Windows user on this PC.
pub fn save_session(token: &str) -> Result<(), String> {
    SessionSlot::legacy().save(token)
}

/// Removes the saved 0.1.x device session. Nothing saved is fine too.
pub fn forget_session() {
    SessionSlot::legacy().forget();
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

/// A failed Credential Manager call, from the thread's last error.
#[cfg(windows)]
fn last_cred_error(what: &str) -> (bool, String) {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    // SAFETY: reads this thread's last error, set by the call just before.
    let code = unsafe { GetLastError() };
    let message = std::io::Error::from_raw_os_error(i32::try_from(code).unwrap_or(i32::MAX));
    (code == ERROR_NOT_FOUND, format!("Windows couldn't {what} ({message})"))
}

#[cfg(windows)]
impl CredentialStore for SystemCredentials {
    fn lookup(&self, target: &str) -> Result<Option<String>, String> {
        use windows_sys::Win32::Security::Credentials::{CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC};
        let target = wide(target);
        let mut cred: *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: `target` is NUL-terminated and outlives the call. On success CredReadW
        // points `cred` at one CREDENTIALW it allocated; it is freed below with CredFree.
        let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &raw mut cred) };
        if ok == 0 {
            // only "there is none" means signed out; anything else can't say
            let (none, error) = last_cred_error("read the saved sign-in");
            return if none { Ok(None) } else { Err(error) };
        }
        if cred.is_null() {
            return Err("Windows couldn't read the saved sign-in".into());
        }
        // SAFETY: `cred` stays valid until CredFree, and its blob holds
        // CredentialBlobSize bytes (or is null when empty).
        let token = unsafe {
            let c = &*cred;
            if c.CredentialBlob.is_null() || c.CredentialBlobSize == 0 {
                Ok(None)
            } else {
                let bytes = std::slice::from_raw_parts(c.CredentialBlob, c.CredentialBlobSize as usize);
                String::from_utf8(bytes.to_vec())
                    .map(Some)
                    .map_err(|_| "The saved sign-in isn't one DiscVault wrote".to_owned())
            }
        };
        // SAFETY: `cred` came from CredReadW and is freed exactly once; nothing borrows it any more.
        unsafe { CredFree(cred.cast_const().cast()) };
        token
    }

    fn targets_with_prefix(&self, prefix: &str) -> Result<Vec<String>, String> {
        use windows_sys::Win32::Security::Credentials::{CredEnumerateW, CredFree, CREDENTIALW};
        let filter = wide(&format!("{prefix}*"));
        let mut count: u32 = 0;
        let mut list: *mut *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: `filter` is NUL-terminated and outlives the call. On success CredEnumerateW
        // points `list` at `count` credential pointers in one block, freed below with CredFree.
        let ok = unsafe { CredEnumerateW(filter.as_ptr(), 0, &raw mut count, &raw mut list) };
        if ok == 0 {
            let (none, error) = last_cred_error("list the saved sign-ins");
            return if none { Ok(Vec::new()) } else { Err(error) };
        }
        let mut names = Vec::new();
        if !list.is_null() {
            // SAFETY: `list` holds `count` pointers to CREDENTIALW, each TargetName a
            // NUL-terminated wide string, all valid until the one CredFree below.
            unsafe {
                for i in 0..count as usize {
                    let c = *list.add(i);
                    if c.is_null() || (*c).TargetName.is_null() {
                        continue;
                    }
                    let name = (*c).TargetName;
                    let mut len = 0;
                    while *name.add(len) != 0 {
                        len += 1;
                    }
                    names.push(String::from_utf16_lossy(std::slice::from_raw_parts(name, len)));
                }
                CredFree(list.cast_const().cast());
            }
        }
        Ok(names.into_iter().filter(|t| t.starts_with(prefix)).collect())
    }

    fn write(&self, target: &str, secret: &str) -> Result<(), String> {
        use windows_sys::Win32::Security::Credentials::{
            CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
        };
        let mut target = wide(target);
        let mut user = wide("DiscVault");
        let size = u32::try_from(secret.len()).map_err(|_| "The sign-in is too long to save.".to_owned())?;
        // SAFETY: CREDENTIALW is plain data (integers and raw pointers); all zeroes is a valid empty value.
        let mut cred: CREDENTIALW = unsafe { std::mem::zeroed() };
        cred.Type = CRED_TYPE_GENERIC;
        cred.TargetName = target.as_mut_ptr();
        cred.UserName = user.as_mut_ptr();
        cred.CredentialBlobSize = size;
        cred.CredentialBlob = secret.as_ptr().cast_mut();
        cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
        // SAFETY: every pointer in `cred` points into `target`, `user` or `secret`, which all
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

    fn delete(&self, target: &str) {
        use windows_sys::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};
        let target = wide(target);
        // SAFETY: `target` is NUL-terminated and outlives the call.
        unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
    }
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

/// The names of the "DiscVault is running" mutex and the "show your window"
/// event. Each `DISCVAULT_PROFILE` is its own app, so a test profile can run
/// next to the real one (plan E2).
#[cfg(windows)]
fn instance_names() -> (String, String) {
    let suffix = profile().map(|p| format!(".{p}")).unwrap_or_default();
    (
        format!("Local\\DiscVault.running{suffix}"),
        format!("Local\\DiscVault.show{suffix}"),
    )
}

/// Makes this the only DiscVault for this Windows user. Closing the window
/// leaves the app running in the tray, so opening DiscVault again from the
/// Start menu must bring that one back, not start a second copy that would
/// pick up the same unfinished uploads.
///
/// Returns false when another copy is already running: it has been asked to
/// show its window, and this process should end. Otherwise `on_show` is called
/// (on its own thread) each time a later launch asks for the window.
#[cfg(windows)]
pub fn single_instance(on_show: impl Fn() + Send + 'static) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, WAIT_OBJECT_0},
        System::Threading::{
            CreateEventW, CreateMutexW, OpenEventW, SetEvent, WaitForSingleObject, EVENT_MODIFY_STATE, INFINITE,
        },
        UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY},
    };
    let (running, show) = instance_names();
    let (running, show) = (wide(&running), wide(&show));
    // SAFETY: the name is NUL-terminated and outlives the call. The handle is
    // never closed: Windows drops the mutex when this process ends.
    let mutex = unsafe { CreateMutexW(std::ptr::null(), 0, running.as_ptr()) };
    // SAFETY: reads this thread's last error, set by CreateMutexW just above.
    let already = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    if mutex.is_null() {
        // can't tell; better two copies than none
        return true;
    }
    if already {
        // SAFETY: the name is NUL-terminated; the handle is closed below.
        let event = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, show.as_ptr()) };
        if !event.is_null() {
            // SAFETY: plain calls on a handle we own. This process was started by
            // the user, so it may hand the right to come to the front to the other.
            unsafe {
                AllowSetForegroundWindow(ASFW_ANY);
                SetEvent(event);
                CloseHandle(event);
            }
        }
        return false;
    }
    // SAFETY: an auto-reset event, not signalled; the name is NUL-terminated.
    let event = unsafe { CreateEventW(std::ptr::null(), 0, 0, show.as_ptr()) };
    if event.is_null() {
        return true;
    }
    // a HANDLE is a raw pointer, so it crosses to the thread as a number
    let event = event as usize;
    let _ = std::thread::Builder::new()
        .name("show-window".into())
        .spawn(move || loop {
            // SAFETY: the event handle stays open for the life of the process.
            let woke = unsafe { WaitForSingleObject(event as _, INFINITE) };
            if woke != WAIT_OBJECT_0 {
                return;
            }
            on_show();
        });
    true
}

/// Stand-in for Credential Manager: kept for this run only.
#[cfg(not(windows))]
static SAVED: std::sync::LazyLock<MemoryCredentials> = std::sync::LazyLock::new(MemoryCredentials::default);

#[cfg(not(windows))]
impl CredentialStore for SystemCredentials {
    fn lookup(&self, target: &str) -> Result<Option<String>, String> {
        SAVED.lookup(target)
    }

    fn targets_with_prefix(&self, prefix: &str) -> Result<Vec<String>, String> {
        SAVED.targets_with_prefix(prefix)
    }

    fn write(&self, target: &str, secret: &str) -> Result<(), String> {
        SAVED.write(target, secret)
    }

    fn delete(&self, target: &str) {
        SAVED.delete(target);
    }
}

#[cfg(not(windows))]
pub fn keep_awake(_on: bool) {}

#[cfg(not(windows))]
pub fn windows_animates() -> bool {
    true
}

#[cfg(not(windows))]
pub fn single_instance(_on_show: impl Fn() + Send + 'static) -> bool {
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
