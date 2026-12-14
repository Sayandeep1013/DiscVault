//! The DiscVault server: sign-in, the vault channel, the library.
//! The free server sleeps when idle; every call first makes sure it is awake.

use std::{fmt, sync::Arc, time::Duration};

use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::time::Instant;

use crate::{
    download::{DownloadError, LinkFuture, Links},
    manifest::Manifest,
    redact::redact,
    webhook::WebhookUrl,
};

pub const SERVER: &str = "https://discvault.onrender.com";

/// A device session. Printing it never shows the token.
#[derive(Clone, PartialEq, Eq)]
pub struct Session(String);

impl Session {
    pub fn new(token: String) -> Self {
        Self(token)
    }
    /// For saving in Windows Credential Manager only.
    pub fn secret(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Session {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Session(..)")
    }
}

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum ApiError {
    /// Woke it for the whole wait and it never answered.
    #[error("DiscVault's server isn't answering. Try again in a minute.")]
    Asleep,
    #[error("Please sign in again.")]
    SignedOut,
    #[error("{0}")]
    Conflict(String),
    #[error("Choose a vault channel first.")]
    NoVault,
    #[error("{0}")]
    Refused(String),
    #[error("DiscVault's server had a problem ({0}).")]
    Server(u16),
    #[error("No connection: {0}")]
    Network(String),
    #[error("Unexpected answer from DiscVault's server: {0}")]
    BadResponse(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    pub guild_id: String,
    pub channel_id: String,
    pub webhook_id: String,
    pub connected_at: String,
    #[serde(default, rename = "webhookUrl", deserialize_with = "webhook_url")]
    pub webhook: Option<WebhookUrl>,
}

fn webhook_url<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<WebhookUrl>, D::Error> {
    let s: Option<String> = Option::deserialize(d)?;
    s.map(|s| WebhookUrl::parse(&s).map_err(serde::de::Error::custom))
        .transpose()
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultState {
    pub vault: Option<VaultInfo>,
    pub has_bot_vault: bool,
    pub username: String,
}

/// Who posted a file, which decides who can fetch and delete its pieces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PostedBy {
    /// This vault's webhook: the app fetches and deletes itself.
    ThisVault,
    /// An older webhook of this user: the server does it.
    OldVault,
    /// A bot (website, CLI): the server does it.
    Bot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryFile {
    pub manifest: Manifest,
    pub posted_by: PostedBy,
    pub can_delete: bool,
    pub added_at: String,
}

/// Who this session belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Me {
    pub user_id: String,
    pub username: String,
}

#[derive(Deserialize)]
struct LibraryJson {
    files: Vec<LibraryFile>,
}

/// Who removes a deleted file's messages from Discord.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Removal {
    /// Posted by this vault's webhook: the app deletes these message ids itself.
    ByApp(Vec<String>),
    /// An older vault channel or a bot: the server does it.
    ByServer,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteJson {
    removed_by: String,
    #[serde(default)]
    message_ids: Vec<String>,
}

#[derive(Deserialize)]
struct LinksJson {
    links: Vec<LinkJson>,
}

#[derive(Deserialize)]
struct LinkJson {
    index: u32,
    url: String,
}

/// File ids go into URL paths; only the characters DiscVault's ids use pass.
fn path_safe(file_id: &str) -> Result<&str, ApiError> {
    let ok = !file_id.is_empty()
        && file_id.len() <= 64
        && file_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if ok {
        Ok(file_id)
    } else {
        Err(ApiError::Refused(format!("not a DiscVault file id: {file_id:?}")))
    }
}

#[derive(Deserialize)]
struct TokenJson {
    token: String,
}

#[derive(Deserialize)]
struct ErrorJson {
    #[serde(default)]
    error: String,
}

pub struct ApiClient {
    http: reqwest::Client,
    base: String,
    wake_for: Duration,
    awake_until: tokio::sync::Mutex<Option<Instant>>,
    /// Wait before repeating a request the server answered with 502-504.
    retry_pause: Duration,
}

impl ApiClient {
    pub fn new() -> Self {
        Self::with_base(SERVER, Duration::from_secs(90))
    }

    /// For tests: another server and a shorter wake-up wait.
    pub fn with_base(base: &str, wake_for: Duration) -> Self {
        let http = reqwest::Client::builder()
            .user_agent(concat!("DiscVault-desktop/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .build()
            .expect("HTTP client builds");
        Self {
            http,
            base: base.trim_end_matches('/').to_owned(),
            wake_for,
            awake_until: Default::default(),
            retry_pause: Duration::from_secs(2),
        }
    }

    /// For tests: a shorter wait before repeating a request.
    pub fn with_retry_pause(mut self, pause: Duration) -> Self {
        self.retry_pause = pause;
        self
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    /// Pings `/api/health` until the server answers, for up to the wake-up wait.
    /// Render's free server takes up to a minute to start. Skipped for 5 minutes
    /// after a good answer.
    pub async fn wake(&self) -> Result<(), ApiError> {
        if self.awake_until.lock().await.is_some_and(|t| Instant::now() < t) {
            return Ok(());
        }
        let deadline = Instant::now() + self.wake_for;
        let mut pause = Duration::from_millis(500);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(ApiError::Asleep);
            }
            let ping = self
                .http
                .get(format!("{}/api/health", self.base))
                .timeout(left.min(Duration::from_secs(70)));
            if let Ok(r) = ping.send().await {
                if r.status().is_success() {
                    *self.awake_until.lock().await = Some(Instant::now() + Duration::from_secs(300));
                    return Ok(());
                }
            }
            tokio::time::sleep(pause.min(deadline.saturating_duration_since(Instant::now()))).await;
            pause = (pause * 2).min(Duration::from_secs(5));
        }
    }

    /// The link the browser opens to sign in. `state` and `challenge` from PKCE.
    pub fn sign_in_url(&self, port: u16, state: &str, challenge: &str) -> String {
        format!(
            "{}/api/auth/desktop/start?port={port}&state={state}&challenge={challenge}&method=S256",
            self.base
        )
    }

    /// The link the browser opens to pick the vault channel. `user_id` makes the
    /// server refuse a channel picked while signed in to another Discord account.
    pub fn pick_channel_url(&self, port: u16, state: &str, user_id: &str) -> String {
        format!(
            "{}/api/vault/connect?return=desktop&port={port}&state={state}&uid={user_id}",
            self.base
        )
    }

    pub async fn exchange_code(&self, code: &str, verifier: &str, device_name: &str) -> Result<Session, ApiError> {
        self.wake().await?;
        let body = serde_json::json!({ "code": code, "verifier": verifier, "deviceName": device_name });
        let res = self
            .send(self.http.post(self.url("/api/auth/desktop/token")).json(&body), None)
            .await?;
        let t: TokenJson = json(&res)?;
        Ok(Session(t.token))
    }

    pub async fn me(&self, s: &Session) -> Result<Me, ApiError> {
        self.wake().await?;
        let res = self.send(self.http.get(self.url("/api/auth/me")), Some(s)).await?;
        json(&res)
    }

    pub async fn vault(&self, s: &Session) -> Result<VaultState, ApiError> {
        self.wake().await?;
        let res = self.send(self.http.get(self.url("/api/v2/vault")), Some(s)).await?;
        json(&res)
    }

    pub async fn library(&self, s: &Session) -> Result<Vec<LibraryFile>, ApiError> {
        self.wake().await?;
        let res = self.send(self.http.get(self.url("/api/v2/files")), Some(s)).await?;
        Ok(json::<LibraryJson>(&res)?.files)
    }

    /// Saves a finished upload. `Conflict`: the file id is taken, upload again.
    /// `NoVault`: the account has no vault channel (it was changed or removed).
    pub async fn save_file(
        &self,
        s: &Session,
        m: &Manifest,
        manifest_message_id: Option<&str>,
    ) -> Result<(), ApiError> {
        self.wake().await?;
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            manifest: &'a Manifest,
            #[serde(skip_serializing_if = "Option::is_none")]
            manifest_message_id: Option<&'a str>,
        }
        let body = Body {
            manifest: m,
            manifest_message_id,
        };
        self.send(self.http.post(self.url("/api/v2/files")).json(&body), Some(s))
            .await?;
        Ok(())
    }

    /// Ends this device's session on the server. Already ended counts as done.
    /// Deletes a file the user owns. It leaves the library at once; see [`Removal`]
    /// for who removes its messages from Discord.
    pub async fn delete_file(&self, s: &Session, file_id: &str) -> Result<Removal, ApiError> {
        self.wake().await?;
        let url = self.url(&format!("/api/v2/files/{}", path_safe(file_id)?));
        let res = self.send(self.http.delete(url), Some(s)).await?;
        let body: DeleteJson = json(&res)?;
        Ok(if body.removed_by == "app" {
            Removal::ByApp(body.message_ids)
        } else {
            Removal::ByServer
        })
    }

    /// A fresh download link for one piece of a file the app's webhook didn't post.
    pub async fn piece_link(&self, s: &Session, file_id: &str, index: u32) -> Result<String, ApiError> {
        self.wake().await?;
        let url = self.url(&format!(
            "/api/v2/files/{}/links?from={index}&count=1",
            path_safe(file_id)?
        ));
        let res = self.send(self.http.get(url), Some(s)).await?;
        let body: LinksJson = json(&res)?;
        body.links
            .into_iter()
            .find(|l| l.index == index)
            .map(|l| l.url)
            .ok_or_else(|| ApiError::BadResponse(format!("no link for piece {index}")))
    }

    pub async fn sign_out(&self, s: &Session) -> Result<(), ApiError> {
        self.wake().await?;
        match self.send(self.http.post(self.url("/api/auth/logout")), Some(s)).await {
            Ok(_) | Err(ApiError::SignedOut) => Ok(()),
            Err(e) => Err(e),
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    /// Sends, and once or twice more if the server answers 502-504 (Render
    /// restarting, the database waking): it wakes the server again in between.
    async fn send(&self, req: reqwest::RequestBuilder, s: Option<&Session>) -> Result<Vec<u8>, ApiError> {
        let mut tries = 0;
        loop {
            tries += 1;
            let Some(this) = req.try_clone() else {
                return self.send_once(req, s).await;
            };
            match self.send_once(this, s).await {
                Err(ApiError::Server(502..=504)) if tries < 3 => {
                    tokio::time::sleep(self.retry_pause * tries).await;
                    self.wake().await?;
                }
                other => return other,
            }
        }
    }

    async fn send_once(&self, req: reqwest::RequestBuilder, s: Option<&Session>) -> Result<Vec<u8>, ApiError> {
        let req = match s {
            Some(s) => req.bearer_auth(s.secret()),
            None => req,
        };
        let secret = s.map(|s| s.secret()).unwrap_or("");
        let res = req
            .send()
            .await
            .map_err(|e| ApiError::Network(redact(&e.without_url().to_string(), &[secret])))?;
        let status = res.status();
        let body = res.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
        if status.is_success() {
            return Ok(body);
        }
        let msg = serde_json::from_slice::<ErrorJson>(&body)
            .map(|e| e.error)
            .unwrap_or_default();
        let msg = redact(&msg, &[secret]);
        Err(match status {
            StatusCode::UNAUTHORIZED => ApiError::SignedOut,
            StatusCode::CONFLICT if msg.contains("vault channel") => ApiError::NoVault,
            StatusCode::CONFLICT => ApiError::Conflict(msg),
            s if s.is_server_error() => {
                // the server went back to sleep between wake() and now
                *self.awake_until.lock().await = None;
                ApiError::Server(s.as_u16())
            }
            _ => ApiError::Refused(if msg.is_empty() { format!("HTTP {status}") } else { msg }),
        })
    }
}

impl Default for ApiClient {
    fn default() -> Self {
        Self::new()
    }
}

fn json<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, ApiError> {
    serde_json::from_slice(body).map_err(|e| ApiError::BadResponse(e.to_string()))
}

/// Links for pieces posted by an older vault channel or a bot: the server fetches them.
pub struct ServerLinks {
    pub api: Arc<ApiClient>,
    pub session: Session,
}

impl Links for ServerLinks {
    fn link(&self, file_id: String, index: u32, _message_id: String) -> LinkFuture<'_> {
        Box::pin(async move {
            self.api
                .piece_link(&self.session, &file_id, index)
                .await
                .map_err(|e| DownloadError::NoLink {
                    index,
                    reason: e.to_string(),
                })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_never_prints_its_token() {
        assert_eq!(format!("{:?}", Session::new("abc123".into())), "Session(..)");
    }

    #[test]
    fn browser_links() {
        let api = ApiClient::with_base("https://dv.example/", Duration::from_secs(1));
        assert_eq!(
            api.sign_in_url(50123, "st", "ch"),
            "https://dv.example/api/auth/desktop/start?port=50123&state=st&challenge=ch&method=S256"
        );
        assert_eq!(
            api.pick_channel_url(50123, "st", "42"),
            "https://dv.example/api/vault/connect?return=desktop&port=50123&state=st&uid=42"
        );
    }
}
