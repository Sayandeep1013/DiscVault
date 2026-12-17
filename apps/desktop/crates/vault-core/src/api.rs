//! The DiscVault server: sign-in, the vault channels, the library, and the
//! shared servers (members, invites, folders).
//! The free server sleeps when idle; every call first makes sure it is awake.
//!
//! Fields the shared-servers routes added are read with defaults, so the app
//! still works against a server that doesn't have them yet: there the whole
//! library is one implicit server.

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

mod drive;
mod folders;
pub use drive::{DeletedIds, HandOff, Items, Listed, ListedFile, ListedFolder, Purge, Purged, Refusal, StillThere};
pub use folders::{
    BatchFile, BatchPlan, ExistingFile, Folder, PlannedFile, PlannedFolder, Trashed, BATCH_FILES_PER_REQUEST,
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
    /// 403: not allowed, e.g. the account was removed from that server.
    #[error("{0}")]
    Forbidden(String),
    /// 404: the route or the thing asked for isn't there. An older server
    /// answers this for the shared-server routes.
    #[error("{0}")]
    NotFound(String),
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
    /// The shared server this vault posts into (missing on an older server).
    #[serde(default)]
    pub server_id: Option<String>,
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
    /// The newest vault, as before shared servers.
    pub vault: Option<VaultInfo>,
    pub has_bot_vault: bool,
    pub username: String,
    /// One per Discord server where this account has an active webhook vault.
    /// Missing on an older server: then `vault` is the only one.
    #[serde(default)]
    pub vaults: Vec<VaultInfo>,
}

impl VaultState {
    /// Every active vault: `vaults`, or the single `vault` from an older server.
    pub fn all(&self) -> Vec<VaultInfo> {
        if self.vaults.is_empty() {
            self.vault.iter().cloned().collect()
        } else {
            self.vaults.clone()
        }
    }
}

/// The vault to upload into a Discord server with: one per guild.
pub fn vault_for_guild<'a>(vaults: &'a [VaultInfo], guild_id: &str) -> Option<&'a VaultInfo> {
    vaults.iter().find(|v| v.guild_id == guild_id && v.webhook.is_some())
}

/// The webhook the app can fetch a file's pieces with itself: the file's
/// `webhookId` is one of this account's active vaults. Everything else goes
/// through the server's links. An older server sends no `webhookId`; there
/// "this-vault" means the one vault it knows.
pub fn direct_webhook<'a>(file: &LibraryFile, vaults: &'a [VaultInfo]) -> Option<&'a WebhookUrl> {
    match &file.webhook_id {
        Some(id) => vaults.iter().find(|v| &v.webhook_id == id)?.webhook.as_ref(),
        None if file.posted_by == PostedBy::ThisVault => vaults.first()?.webhook.as_ref(),
        None => None,
    }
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
    /// Anything a newer server may add (another member's webhook): the server does it.
    #[serde(other)]
    Other,
}

/// Who uploaded a file into a shared server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Uploader {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryFile {
    pub manifest: Manifest,
    pub posted_by: PostedBy,
    pub can_delete: bool,
    pub added_at: String,
    /// The shared server it is in. `None` on an older server.
    #[serde(default)]
    pub server_id: Option<String>,
    /// `""` is the top level, else a path like `Movies/2024`.
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub uploader: Option<Uploader>,
    /// The webhook that posted its pieces.
    #[serde(default)]
    pub webhook_id: Option<String>,
    /// May move or rename it: the uploader, or the server's owner.
    #[serde(default)]
    pub can_edit: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Owner,
    /// Also any role a newer server adds.
    #[serde(other)]
    Member,
}

/// A DiscVault server: one Discord server's files, shared with its members.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Server {
    pub id: String,
    pub guild_id: String,
    pub name: String,
    pub role: Role,
    /// This account has an active webhook vault in this Discord server.
    #[serde(default)]
    pub can_upload: bool,
    #[serde(default)]
    pub member_count: u32,
    #[serde(default)]
    pub file_count: u32,
    #[serde(default)]
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub user_id: String,
    pub name: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    pub role: Role,
    #[serde(default)]
    pub can_upload: bool,
    #[serde(default)]
    pub joined_at: String,
}

/// A live invite. Its code is never kept: only its first four characters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub hint: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub max_uses: Option<u32>,
    #[serde(default)]
    pub uses: u32,
}

/// An invite just made, with its code and link: shown this once. Printing it
/// never shows either.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewInvite {
    #[serde(flatten)]
    pub invite: Invite,
    pub code: String,
    pub url: String,
}

impl fmt::Debug for NewInvite {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "NewInvite({}..)", self.invite.hint)
    }
}

/// What an invite leads to, before joining.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitePreview {
    pub name: String,
    #[serde(default)]
    pub owner_name: String,
    #[serde(default)]
    pub member_count: u32,
    #[serde(default)]
    pub file_count: u32,
}

/// The invite code in a pasted link (`https://<host>/join/<code>`) or a bare
/// code. `None` when it isn't one.
pub fn invite_code(input: &str) -> Option<String> {
    // a link pasted from a sentence can bring its punctuation along
    let s = input.trim().trim_end_matches(['.', ',', ')', ']']);
    let code = match s.find("/join/") {
        Some(at) => s[at + "/join/".len()..].split(['?', '#', '/']).next().unwrap_or(""),
        None => s,
    };
    let ok = (4..=64).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then(|| code.to_owned())
}

/// A folder path as the server keeps it (plan section 3): split on `/`, each
/// part trimmed and empty parts dropped, each part 1-64 characters, no control
/// characters, not `.` or `..`; at most 255 characters. `""` is the top level.
pub fn clean_folder(input: &str) -> Result<String, String> {
    let mut parts = Vec::new();
    for part in input.trim().split('/').map(str::trim) {
        if part.is_empty() {
            continue;
        }
        if part == "." || part == ".." {
            return Err("A folder can't be called . or ..".into());
        }
        if part.chars().count() > 64 {
            return Err("Each folder name can be at most 64 characters.".into());
        }
        if part.chars().any(char::is_control) {
            return Err("Folder names can't have control characters.".into());
        }
        parts.push(part);
    }
    let path = parts.join("/");
    if path.chars().count() > 255 {
        return Err("That folder path is too long (at most 255 characters).".into());
    }
    Ok(path)
}

/// Who this session belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Me {
    pub user_id: String,
    pub username: String,
    /// The account's picture, for the account switcher (older servers: none).
    #[serde(default)]
    pub avatar_url: Option<String>,
}

#[derive(Deserialize)]
struct LibraryJson {
    files: Vec<LibraryFile>,
}

#[derive(Deserialize)]
struct ServersJson {
    servers: Vec<Server>,
}

#[derive(Deserialize)]
struct ServerJson {
    server: Server,
}

#[derive(Deserialize)]
struct MembersJson {
    members: Vec<Member>,
}

#[derive(Deserialize)]
struct InvitesJson {
    invites: Vec<Invite>,
}

#[derive(Deserialize)]
struct NewInviteJson {
    invite: NewInvite,
}

#[derive(Deserialize)]
struct PreviewJson {
    server: InvitePreview,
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
    if id_like(file_id) {
        Ok(file_id)
    } else {
        Err(ApiError::Refused(format!("not a DiscVault file id: {file_id:?}")))
    }
}

/// Server, user and invite ids in URL paths: the same characters.
fn path_part<'a>(what: &str, id: &'a str) -> Result<&'a str, ApiError> {
    if id_like(id) {
        Ok(id)
    } else {
        Err(ApiError::Refused(format!("not a DiscVault {what}")))
    }
}

/// A folder of `""` is the top level, and left out of a save.
fn top_level(folder: &&str) -> bool {
    folder.is_empty()
}

fn id_like(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// What the server removed for [`ApiClient::delete_webhook_messages`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WebhookDeleted {
    /// Removed now, or already gone.
    pub done: Vec<String>,
    /// Still there: try again later.
    pub failed: Vec<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum IdsOrCount {
    Ids(Vec<String>),
    Count(u64),
}

#[derive(Deserialize)]
struct WebhookDeleteJson {
    #[serde(default)]
    failed: Option<IdsOrCount>,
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
        self.save_file_to(s, m, manifest_message_id, None, "").await
    }

    /// Saves a finished upload into a shared server: `guild_id` names which of
    /// the account's vaults posted it, `folder` where it goes (`""`: the top
    /// level). Both are left out when not given, as an older server expects.
    /// `Forbidden` (403): the account was removed from that server.
    pub async fn save_file_to(
        &self,
        s: &Session,
        m: &Manifest,
        manifest_message_id: Option<&str>,
        guild_id: Option<&str>,
        folder: &str,
    ) -> Result<(), ApiError> {
        self.wake().await?;
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            manifest: &'a Manifest,
            #[serde(skip_serializing_if = "Option::is_none")]
            manifest_message_id: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            guild_id: Option<&'a str>,
            #[serde(skip_serializing_if = "top_level")]
            folder: &'a str,
        }
        let body = Body {
            manifest: m,
            manifest_message_id,
            guild_id,
            folder,
        };
        self.send(self.http.post(self.url("/api/v2/files")).json(&body), Some(s))
            .await?;
        Ok(())
    }

    /// Moves or renames a file (its uploader, or the server's owner). `None`
    /// leaves that part as it is.
    pub async fn edit_file(
        &self,
        s: &Session,
        file_id: &str,
        title: Option<&str>,
        folder: Option<&str>,
    ) -> Result<(), ApiError> {
        self.wake().await?;
        #[derive(Serialize)]
        struct Body<'a> {
            #[serde(skip_serializing_if = "Option::is_none")]
            title: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            folder: Option<&'a str>,
        }
        let url = self.url(&format!("/api/v2/files/{}", path_safe(file_id)?));
        self.send(self.http.patch(url).json(&Body { title, folder }), Some(s))
            .await?;
        Ok(())
    }

    // ------------------------------------------------------------ shared servers

    /// The servers this account is a member of. `NotFound` from a server
    /// without shared servers: treat the library as one implicit server.
    pub async fn servers(&self, s: &Session) -> Result<Vec<Server>, ApiError> {
        self.wake().await?;
        let res = self.send(self.http.get(self.url("/api/v2/servers")), Some(s)).await?;
        Ok(json::<ServersJson>(&res)?.servers)
    }

    /// Renames a server (its owner).
    pub async fn rename_server(&self, s: &Session, server_id: &str, name: &str) -> Result<Server, ApiError> {
        self.wake().await?;
        let url = self.url(&format!("/api/v2/servers/{}", path_part("server id", server_id)?));
        let body = serde_json::json!({ "name": name });
        let res = self.send(self.http.patch(url).json(&body), Some(s)).await?;
        Ok(json::<ServerJson>(&res)?.server)
    }

    pub async fn members(&self, s: &Session, server_id: &str) -> Result<Vec<Member>, ApiError> {
        self.wake().await?;
        let url = self.url(&format!(
            "/api/v2/servers/{}/members",
            path_part("server id", server_id)?
        ));
        let res = self.send(self.http.get(url), Some(s)).await?;
        Ok(json::<MembersJson>(&res)?.members)
    }

    /// Removes a member (the owner), or leaves (your own user id; the owner can't).
    pub async fn remove_member(&self, s: &Session, server_id: &str, user_id: &str) -> Result<(), ApiError> {
        self.wake().await?;
        let url = self.url(&format!(
            "/api/v2/servers/{}/members/{}",
            path_part("server id", server_id)?,
            path_part("user id", user_id)?
        ));
        self.send(self.http.delete(url), Some(s)).await?;
        Ok(())
    }

    /// Makes an invite (the owner). `expires_in_days`: 1, 7 or 30, `None` for
    /// never; `max_uses`: `None` for unlimited. Its code is in the answer only.
    pub async fn create_invite(
        &self,
        s: &Session,
        server_id: &str,
        expires_in_days: Option<u32>,
        max_uses: Option<u32>,
    ) -> Result<NewInvite, ApiError> {
        self.wake().await?;
        let url = self.url(&format!(
            "/api/v2/servers/{}/invites",
            path_part("server id", server_id)?
        ));
        // null means never / unlimited, so both are always sent
        let body = serde_json::json!({ "expiresInDays": expires_in_days, "maxUses": max_uses });
        let res = self.send(self.http.post(url).json(&body), Some(s)).await?;
        Ok(json::<NewInviteJson>(&res)?.invite)
    }

    /// The live invites of a server (the owner).
    pub async fn invites(&self, s: &Session, server_id: &str) -> Result<Vec<Invite>, ApiError> {
        self.wake().await?;
        let url = self.url(&format!(
            "/api/v2/servers/{}/invites",
            path_part("server id", server_id)?
        ));
        let res = self.send(self.http.get(url), Some(s)).await?;
        Ok(json::<InvitesJson>(&res)?.invites)
    }

    /// Has the server remove messages one of this account's own webhooks
    /// posted (active or not, also in a server it left): for deletes whose
    /// webhook URL this PC no longer knows. At most 50 ids a call.
    /// `NotFound("Webhook not found")`: not this account's webhook; any other
    /// `NotFound`: a server without this route yet. `Conflict`: the webhook
    /// is gone in Discord.
    pub async fn delete_webhook_messages(
        &self,
        s: &Session,
        webhook_id: &str,
        message_ids: &[String],
    ) -> Result<WebhookDeleted, ApiError> {
        if message_ids.is_empty() || message_ids.len() > 50 {
            return Err(ApiError::Refused("1 to 50 message ids at a time".into()));
        }
        self.wake().await?;
        let url = self.url(&format!(
            "/api/v2/webhooks/{}/messages/delete",
            path_part("webhook id", webhook_id)?
        ));
        let body = serde_json::json!({ "messageIds": message_ids });
        let res = self.send(self.http.post(url).json(&body), Some(s)).await?;
        let reply: WebhookDeleteJson = json(&res)?;
        // ids (or, from a server that sends counts, all-or-nothing): what
        // failed stays queued, the rest (deleted, or already gone) is done
        let failed: Vec<String> = match reply.failed {
            None | Some(IdsOrCount::Count(0)) => Vec::new(),
            Some(IdsOrCount::Ids(ids)) => ids.into_iter().filter(|id| message_ids.contains(id)).collect(),
            Some(IdsOrCount::Count(_)) => message_ids.to_vec(),
        };
        let done = message_ids.iter().filter(|id| !failed.contains(id)).cloned().collect();
        Ok(WebhookDeleted { done, failed })
    }

    /// Revokes the live invites with this hint (the owner).
    pub async fn revoke_invite(&self, s: &Session, server_id: &str, hint: &str) -> Result<(), ApiError> {
        self.wake().await?;
        let url = self.url(&format!(
            "/api/v2/servers/{}/invites/{}",
            path_part("server id", server_id)?,
            path_part("invite hint", hint)?
        ));
        self.send(self.http.delete(url), Some(s)).await?;
        Ok(())
    }

    /// What an invite code leads to; needs no sign-in. `NotFound`: invalid or expired.
    pub async fn invite_preview(&self, code: &str) -> Result<InvitePreview, ApiError> {
        self.wake().await?;
        let url = self.url(&format!("/api/v2/invites/{}", path_part("invite code", code)?));
        let res = self.send_with(self.http.get(url), None, code).await?;
        Ok(json::<PreviewJson>(&res)?.server)
    }

    /// Joins the server an invite leads to. Already a member counts as joined.
    pub async fn accept_invite(&self, s: &Session, code: &str) -> Result<Server, ApiError> {
        self.wake().await?;
        let url = self.url(&format!("/api/v2/invites/{}/accept", path_part("invite code", code)?));
        let res = self.send_with(self.http.post(url), Some(s), code).await?;
        Ok(json::<ServerJson>(&res)?.server)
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
        self.send_with(req, s, "").await
    }

    /// `secret`: one more thing (an invite code) kept out of every error.
    async fn send_with(
        &self,
        req: reqwest::RequestBuilder,
        s: Option<&Session>,
        secret: &str,
    ) -> Result<Vec<u8>, ApiError> {
        let mut tries = 0;
        loop {
            tries += 1;
            let Some(this) = req.try_clone() else {
                return self.send_once(req, s, secret).await;
            };
            match self.send_once(this, s, secret).await {
                Err(ApiError::Server(502..=504)) if tries < 3 => {
                    tokio::time::sleep(self.retry_pause * tries).await;
                    self.wake().await?;
                }
                other => return other,
            }
        }
    }

    async fn send_once(
        &self,
        req: reqwest::RequestBuilder,
        s: Option<&Session>,
        extra: &str,
    ) -> Result<Vec<u8>, ApiError> {
        let req = match s {
            Some(s) => req.bearer_auth(s.secret()),
            None => req,
        };
        let secret = s.map(|s| s.secret()).unwrap_or("");
        let res = req
            .send()
            .await
            .map_err(|e| ApiError::Network(redact(&e.without_url().to_string(), &[secret, extra])))?;
        let status = res.status();
        let body = res.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
        if status.is_success() {
            return Ok(body);
        }
        let msg = serde_json::from_slice::<ErrorJson>(&body)
            .map(|e| e.error)
            .unwrap_or_default();
        let msg = redact(&msg, &[secret, extra]);
        Err(match status {
            StatusCode::UNAUTHORIZED => ApiError::SignedOut,
            StatusCode::NOT_FOUND => ApiError::NotFound(if msg.is_empty() { format!("HTTP {status}") } else { msg }),
            StatusCode::CONFLICT if msg.contains("vault channel") => ApiError::NoVault,
            StatusCode::CONFLICT => ApiError::Conflict(msg),
            StatusCode::FORBIDDEN => ApiError::Forbidden(if msg.is_empty() { format!("HTTP {status}") } else { msg }),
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
    fn a_role_a_newer_server_adds_reads_as_member() {
        let roles: Vec<Role> = serde_json::from_str(r#"["owner", "member", "moderator"]"#).unwrap();
        assert_eq!(roles, [Role::Owner, Role::Member, Role::Member]);
    }

    #[test]
    fn invite_codes_from_links_or_bare() {
        assert_eq!(invite_code("Ab3_x-9QzPq1").as_deref(), Some("Ab3_x-9QzPq1"));
        assert_eq!(
            invite_code("  https://discvault.onrender.com/join/Ab3_x-9QzPq1 ").as_deref(),
            Some("Ab3_x-9QzPq1")
        );
        assert_eq!(
            invite_code("https://dv.example/join/Ab3_x-9QzPq1?from=chat#top").as_deref(),
            Some("Ab3_x-9QzPq1")
        );
        assert_eq!(
            invite_code("https://dv.example/join/Ab3_x-9QzPq1/").as_deref(),
            Some("Ab3_x-9QzPq1")
        );
        assert_eq!(
            invite_code("(see https://dv.example/join/Ab3_x-9QzPq1).").as_deref(),
            Some("Ab3_x-9QzPq1")
        );
        assert_eq!(invite_code("Ab3_x-9QzPq1],").as_deref(), Some("Ab3_x-9QzPq1"));
        for bad in ["", "abc", "https://dv.example/join/", "../../etc", "has space", "a/b/c"] {
            assert_eq!(invite_code(bad), None, "{bad}");
        }
    }

    #[test]
    fn folders_follow_the_servers_rule() {
        assert_eq!(clean_folder("").unwrap(), "");
        assert_eq!(clean_folder("  /Movies//2024/ ").unwrap(), "Movies/2024");
        assert_eq!(clean_folder("Movies / 2024").unwrap(), "Movies/2024");
        assert_eq!(clean_folder(" / ").unwrap(), "");
        assert_eq!(clean_folder("旅行/写真").unwrap(), "旅行/写真");
        assert!(clean_folder("a/../b").is_err());
        assert!(clean_folder(".").is_err());
        assert!(clean_folder(&"x".repeat(65)).is_err());
        assert!(clean_folder("bell\u{7}here").is_err());
        let long = vec!["y".repeat(60); 5].join("/");
        assert!(clean_folder(&long).is_err());
    }

    #[test]
    fn a_new_invite_never_prints_its_code() {
        let n = NewInvite {
            invite: Invite {
                hint: "Ab3_".into(),
                created_at: String::new(),
                expires_at: None,
                max_uses: None,
                uses: 0,
            },
            code: "Ab3_x-9QzPq1".into(),
            url: "https://dv.example/join/Ab3_x-9QzPq1".into(),
        };
        let shown = format!("{n:?}");
        assert!(!shown.contains("x-9QzPq1"), "{shown}");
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
