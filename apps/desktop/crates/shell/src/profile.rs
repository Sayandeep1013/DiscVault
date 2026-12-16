//! `DiscVaultNext.exe` keeps out of the installed DiscVault's way.
//!
//! It follows the same rules as the released app (ARCHITECTURE §4.3): the data
//! folder comes from `store::data_dir()`, the sign-in from Credential Manager
//! and the single-instance names from `platform`, all keyed by
//! `DISCVAULT_PROFILE`. Only the defaults differ: with no profile given it runs
//! as profile `next`, so it has its own credential (`DiscVault/session/next`),
//! its own "running" mutex (`Local\DiscVault.running.next`) and its own folder
//! (`%APPDATA%\DiscVault\profiles\next`, which on the owner's PC sits on the
//! drive the data folder is junctioned to). The installed DiscVault never
//! reads any of these. `DiscVault.exe` doesn't call this: it keeps 0.1.x's
//! names, so an updated copy stays signed in (CI's `migration` job).

use std::path::PathBuf;

use discvault_engine::store;

/// The profile the preview runs as when none is given.
pub const PREVIEW_PROFILE: &str = "next";

/// Sets `DISCVAULT_PROFILE` and `DISCVAULT_DATA_DIR` for this process unless
/// they are set already (CI sets both). Call first in `main`, before any
/// thread starts. Returns the data folder.
pub fn isolate() -> PathBuf {
    let profile = match std::env::var("DISCVAULT_PROFILE") {
        Ok(p) if !p.trim().is_empty() => p.trim().to_owned(),
        _ => {
            // edition 2021: set_var is safe; nothing else runs yet
            std::env::set_var("DISCVAULT_PROFILE", PREVIEW_PROFILE);
            PREVIEW_PROFILE.to_owned()
        }
    };
    if std::env::var_os("DISCVAULT_DATA_DIR").is_none_or(|d| d.is_empty()) {
        let dir = store::data_dir().join("profiles").join(folder_name(&profile));
        std::env::set_var("DISCVAULT_DATA_DIR", &dir);
    }
    store::data_dir()
}

/// A profile name as a folder name: letters, digits, `-` and `_` only.
fn folder_name(profile: &str) -> String {
    let name: String = profile
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if name.is_empty() {
        PREVIEW_PROFILE.to_owned()
    } else {
        name
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_names_make_safe_folders() {
        assert_eq!(folder_name("next"), "next");
        assert_eq!(folder_name("ci-2"), "ci-2");
        assert_eq!(folder_name("../x"), "___x");
        assert_eq!(folder_name(""), "next");
    }
}
