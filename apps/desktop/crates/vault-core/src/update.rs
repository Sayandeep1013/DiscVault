//! Update check against GitHub Releases (plan A8). It only tells: installing a
//! newer version stays a download the user starts from the release page.

use std::time::Duration;

use reqwest::{header::ACCEPT, StatusCode};
use serde::Deserialize;

pub const GITHUB_API: &str = "https://api.github.com";
pub const REPO: &str = "Sayandeep1013/DiscVault";

/// A published release newer than the running app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    /// `major.minor.patch`, without a leading `v`.
    pub version: String,
    /// The release page on GitHub.
    pub url: String,
}

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum UpdateError {
    #[error("Couldn't check for updates: no connection ({0}).")]
    Network(String),
    #[error("Couldn't check for updates: GitHub had a problem ({0}).")]
    Server(u16),
    #[error("Couldn't check for updates: unexpected answer from GitHub ({0}).")]
    BadResponse(String),
}

#[derive(Deserialize)]
struct Latest {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

/// The latest release of `repo`, if it is newer than `current`. No releases yet,
/// drafts, pre-releases and tags that aren't `major.minor.patch` all mean `None`.
pub async fn newer_release(api_base: &str, repo: &str, current: &str) -> Result<Option<Release>, UpdateError> {
    let http = reqwest::Client::builder()
        .user_agent(concat!("DiscVault-desktop/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| UpdateError::Network(e.to_string()))?;
    let url = format!("{}/repos/{repo}/releases/latest", api_base.trim_end_matches('/'));
    let response = http
        .get(url)
        .header(ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| UpdateError::Network(e.without_url().to_string()))?;
    let status = response.status();
    if status == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(UpdateError::Server(status.as_u16()));
    }
    let body = response
        .bytes()
        .await
        .map_err(|e| UpdateError::Network(e.without_url().to_string()))?;
    let latest: Latest = serde_json::from_slice(&body).map_err(|e| UpdateError::BadResponse(e.to_string()))?;
    if latest.draft || latest.prerelease || !is_newer(&latest.tag_name, current) {
        return Ok(None);
    }
    Ok(Some(Release {
        version: bare(&latest.tag_name).to_owned(),
        url: latest.html_url,
    }))
}

/// The tag without spaces or one leading `v`.
fn bare(tag: &str) -> &str {
    let tag = tag.trim();
    tag.strip_prefix(['v', 'V']).unwrap_or(tag)
}

fn parse(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = bare(version).split('.').map(|p| {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        p.parse::<u64>().ok()
    });
    let parsed = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(parsed)
}

/// True only when both parse and `tag` is strictly higher than `current`.
fn is_newer(tag: &str, current: &str) -> bool {
    match (parse(tag), parse(current)) {
        (Some(tag), Some(current)) => tag > current,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_major_minor_patch() {
        assert!(is_newer("0.2.0", "0.1.9"));
        assert!(is_newer("v1.0.0", "0.9.9"));
        assert!(is_newer("V0.1.10", "0.1.9"));
        assert!(is_newer("0.1.1", "v0.1.0"));
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("v0.1.0", "0.1.0"));
        assert!(!is_newer("0.0.9", "0.1.0"));
        assert!(!is_newer("1.0", "0.1.0"));
        assert!(!is_newer("1.0.0.1", "0.1.0"));
        assert!(!is_newer("1.0.0-beta", "0.1.0"));
        assert!(!is_newer("1.+0.0", "0.1.0"));
        assert!(!is_newer("latest", "0.1.0"));
        assert!(!is_newer("1.0.0", "not a version"));
    }
}
