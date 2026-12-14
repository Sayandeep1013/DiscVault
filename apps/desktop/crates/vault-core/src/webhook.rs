//! Talks to a Discord webhook: post a piece, fetch a fresh link, delete.
//! Every error and log line is redacted; requests in flight are capped; Discord's
//! rate limits are followed; every post is silent (flags 4096).

use std::{fmt, sync::Arc, time::Duration};

use reqwest::{multipart, StatusCode};
use serde::Deserialize;
use tokio::sync::{Mutex, Semaphore};
use tokio::time::Instant;

use crate::redact::redact;

const DISCORD_API: &str = "https://discord.com/api/v10";
const SUPPRESS_NOTIFICATIONS: u32 = 1 << 12; // 4096
const MAX_TRIES: u32 = 6;

/// A webhook link. Printing it shows only the id.
#[derive(Clone, PartialEq, Eq)]
pub struct WebhookUrl {
    id: String,
    token: String,
}

impl WebhookUrl {
    /// Accepts `https://discord.com/api/webhooks/<id>/<token>` (any api version or host).
    pub fn parse(url: &str) -> Result<Self, WebhookError> {
        let path = url.split(['?', '#']).next().unwrap_or("");
        let mut parts = path.rsplit('/');
        let token = parts.next().unwrap_or("");
        let id = parts.next().unwrap_or("");
        let marker = parts.next().unwrap_or("");
        let token_ok = !token.is_empty()
            && token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'));
        if marker != "webhooks" || id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) || !token_ok {
            return Err(WebhookError::BadLink);
        }
        Ok(Self {
            id: id.to_owned(),
            token: token.to_owned(),
        })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    fn token(&self) -> &str {
        &self.token
    }
}

impl fmt::Debug for WebhookUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "webhook {}", self.id)
    }
}

impl fmt::Display for WebhookUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "webhook {}", self.id)
    }
}

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum WebhookError {
    #[error("not a Discord webhook link")]
    BadLink,
    /// The webhook or its channel was deleted in Discord.
    #[error("the vault channel was disconnected in Discord")]
    Gone,
    #[error("Discord refused the request ({status}, code {code}): {message}")]
    Rejected { status: u16, code: i64, message: String },
    #[error("Discord had a problem ({status}); tried {tries} times")]
    Server { status: u16, tries: u32 },
    #[error("still rate limited after {tries} tries")]
    RateLimited { tries: u32 },
    #[error("network problem: {0}")]
    Network(String),
    #[error("Discord's answer didn't make sense: {0}")]
    BadResponse(String),
}

impl WebhookError {
    /// Worth trying again later (network, Discord trouble, rate limits).
    pub fn is_temporary(&self) -> bool {
        matches!(self, Self::Server { .. } | Self::RateLimited { .. } | Self::Network(_))
    }
}

/// What Discord kept of a posted piece.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostedPiece {
    pub message_id: String,
    pub attachment_id: String,
    pub size: u64,
    /// A link that works for about a day. Never store it; fetch a fresh one.
    pub url: String,
}

#[derive(Deserialize)]
struct MessageJson {
    id: String,
    #[serde(default)]
    attachments: Vec<AttachmentJson>,
}

#[derive(Deserialize)]
struct AttachmentJson {
    id: String,
    size: u64,
    url: String,
}

#[derive(Deserialize)]
struct DiscordErrorJson {
    #[serde(default)]
    code: i64,
    #[serde(default)]
    message: String,
    #[serde(default)]
    retry_after: Option<f64>,
}

/// Something the user may want to see while it happens.
#[derive(Debug, Clone, PartialEq)]
pub enum ClientEvent {
    /// Discord asked us to slow down.
    SlowingDown { for_secs: f64 },
    /// A temporary failure; trying again.
    Retrying { attempt: u32, in_secs: f64 },
}

type EventSink = Arc<dyn Fn(ClientEvent) + Send + Sync>;

pub struct WebhookClient {
    http: reqwest::Client,
    api: String,
    in_flight: Arc<Semaphore>,
    /// Earliest time the next request may start, from X-RateLimit headers.
    not_before: Mutex<Option<Instant>>,
    backoff_base: Duration,
    events: Option<EventSink>,
}

impl WebhookClient {
    /// `pieces_at_once` is the "Pieces at once" setting (1-3).
    pub fn new(pieces_at_once: usize) -> Self {
        Self::with_api(DISCORD_API, pieces_at_once)
    }

    /// For tests: another API base and fast backoff.
    pub fn with_api(api: &str, pieces_at_once: usize) -> Self {
        let http = reqwest::Client::builder()
            .user_agent(concat!("DiscVault-desktop/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(300))
            .build()
            .expect("HTTP client builds");
        Self {
            http,
            api: api.trim_end_matches('/').to_owned(),
            in_flight: Arc::new(Semaphore::new(pieces_at_once.clamp(1, 3))),
            not_before: Mutex::new(None),
            backoff_base: Duration::from_secs(1),
            events: None,
        }
    }

    pub fn with_backoff_base(mut self, base: Duration) -> Self {
        self.backoff_base = base;
        self
    }

    pub fn on_event(mut self, sink: impl Fn(ClientEvent) + Send + Sync + 'static) -> Self {
        self.events = Some(Arc::new(sink));
        self
    }

    /// Posts one piece (or a manifest) as a silent message with one attachment.
    pub async fn post_file(
        &self,
        hook: &WebhookUrl,
        filename: &str,
        bytes: impl Into<bytes::Bytes>,
        content_type: &str,
    ) -> Result<PostedPiece, WebhookError> {
        let bytes: bytes::Bytes = bytes.into(); // retries share it; no copies
        let expected = bytes.len() as u64;
        let payload = serde_json::json!({
            "flags": SUPPRESS_NOTIFICATIONS,
            "allowed_mentions": { "parse": [] },
            "attachments": [{ "id": 0, "filename": filename }],
        })
        .to_string();
        let url = format!("{}/webhooks/{}/{}?wait=true", self.api, hook.id(), hook.token());
        let body = self
            .send(hook, || {
                let part = multipart::Part::stream_with_length(reqwest::Body::from(bytes.clone()), expected)
                    .file_name(filename.to_owned())
                    .mime_str(content_type)
                    .expect("valid content type");
                let form = multipart::Form::new()
                    .text("payload_json", payload.clone())
                    .part("files[0]", part);
                self.http.post(&url).multipart(form)
            })
            .await?;
        let msg: MessageJson = parse(&body, hook)?;
        let att = msg
            .attachments
            .into_iter()
            .next()
            .ok_or_else(|| WebhookError::BadResponse("no attachment in the posted message".into()))?;
        if att.size != expected {
            return Err(WebhookError::BadResponse(format!(
                "Discord kept {} bytes of {expected}",
                att.size
            )));
        }
        Ok(PostedPiece {
            message_id: msg.id,
            attachment_id: att.id,
            size: att.size,
            url: att.url,
        })
    }

    /// A fresh download link for a message this webhook posted.
    pub async fn fresh_link(&self, hook: &WebhookUrl, message_id: &str) -> Result<PostedPiece, WebhookError> {
        let url = format!(
            "{}/webhooks/{}/{}/messages/{}",
            self.api,
            hook.id(),
            hook.token(),
            digits(message_id)?
        );
        let body = self.send(hook, || self.http.get(&url)).await?;
        let msg: MessageJson = parse(&body, hook)?;
        let att = msg
            .attachments
            .into_iter()
            .next()
            .ok_or_else(|| WebhookError::BadResponse("the message has no attachment".into()))?;
        Ok(PostedPiece {
            message_id: msg.id,
            attachment_id: att.id,
            size: att.size,
            url: att.url,
        })
    }

    /// Deletes a message this webhook posted. Already gone counts as done.
    pub async fn delete_message(&self, hook: &WebhookUrl, message_id: &str) -> Result<(), WebhookError> {
        let url = format!(
            "{}/webhooks/{}/{}/messages/{}",
            self.api,
            hook.id(),
            hook.token(),
            digits(message_id)?
        );
        match self.send(hook, || self.http.delete(&url)).await {
            Ok(_) => Ok(()),
            Err(WebhookError::Rejected { code: 10008, .. }) => Ok(()), // Unknown Message
            Err(e) => Err(e),
        }
    }

    /// One request with the in-flight cap, rate limits, retries and redaction.
    async fn send(
        &self,
        hook: &WebhookUrl,
        build: impl Fn() -> reqwest::RequestBuilder,
    ) -> Result<Vec<u8>, WebhookError> {
        let _permit = self.in_flight.acquire().await.expect("semaphore is never closed");
        let mut tries = 0;
        loop {
            tries += 1;
            self.wait_for_bucket().await;
            let res = match build().send().await {
                Ok(r) => r,
                Err(e) => {
                    let msg = redact(&e.without_url().to_string(), &[hook.token()]);
                    tracing::warn!(webhook = hook.id(), "request failed: {msg}");
                    if tries >= MAX_TRIES {
                        return Err(WebhookError::Network(msg));
                    }
                    self.back_off(tries).await;
                    continue;
                }
            };
            self.note_bucket(&res).await;
            let status = res.status();
            let body = res.bytes().await.map(|b| b.to_vec()).unwrap_or_default();

            if status.is_success() {
                return Ok(body);
            }
            let err: DiscordErrorJson = serde_json::from_slice(&body).unwrap_or(DiscordErrorJson {
                code: 0,
                message: String::new(),
                retry_after: None,
            });
            if status == StatusCode::TOO_MANY_REQUESTS {
                let wait = err.retry_after.unwrap_or(1.0).clamp(0.0, 600.0);
                tracing::info!(webhook = hook.id(), "rate limited, waiting {wait:.1}s");
                self.emit(ClientEvent::SlowingDown { for_secs: wait });
                if tries >= MAX_TRIES {
                    return Err(WebhookError::RateLimited { tries });
                }
                tokio::time::sleep(Duration::from_secs_f64(wait)).await;
                continue;
            }
            if (status == StatusCode::NOT_FOUND && err.code != 10008) || err.code == 10015 {
                return Err(WebhookError::Gone);
            }
            if status.is_server_error() {
                tracing::warn!(webhook = hook.id(), "Discord answered {status}");
                if tries >= MAX_TRIES {
                    return Err(WebhookError::Server {
                        status: status.as_u16(),
                        tries,
                    });
                }
                self.back_off(tries).await;
                continue;
            }
            return Err(WebhookError::Rejected {
                status: status.as_u16(),
                code: err.code,
                message: redact(&err.message, &[hook.token()]),
            });
        }
    }

    async fn back_off(&self, tries: u32) {
        let wait = self.backoff_base * 2u32.pow(tries.saturating_sub(1).min(4)); // 1, 2, 4, 8, 16 s
        self.emit(ClientEvent::Retrying {
            attempt: tries + 1,
            in_secs: wait.as_secs_f64(),
        });
        tokio::time::sleep(wait).await;
    }

    async fn wait_for_bucket(&self) {
        let until = *self.not_before.lock().await;
        if let Some(t) = until {
            tokio::time::sleep_until(t).await;
        }
    }

    /// When Discord says the bucket is empty, hold the next request until it resets.
    async fn note_bucket(&self, res: &reqwest::Response) {
        let header = |name: &str| res.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_owned);
        let remaining = header("x-ratelimit-remaining").and_then(|v| v.parse::<u32>().ok());
        let reset_after = header("x-ratelimit-reset-after").and_then(|v| v.parse::<f64>().ok());
        let mut nb = self.not_before.lock().await;
        *nb = match (remaining, reset_after) {
            (Some(0), Some(secs)) => Some(Instant::now() + Duration::from_secs_f64(secs.clamp(0.0, 60.0))),
            _ => None,
        };
    }

    fn emit(&self, e: ClientEvent) {
        if let Some(sink) = &self.events {
            sink(e);
        }
    }
}

fn digits(id: &str) -> Result<&str, WebhookError> {
    if !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) {
        Ok(id)
    } else {
        Err(WebhookError::BadResponse(format!("not a message id: {id:?}")))
    }
}

fn parse<T: serde::de::DeserializeOwned>(body: &[u8], hook: &WebhookUrl) -> Result<T, WebhookError> {
    serde_json::from_slice(body).map_err(|e| WebhookError::BadResponse(redact(&e.to_string(), &[hook.token()])))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_links_and_never_prints_the_token() {
        let w = WebhookUrl::parse("https://discord.com/api/webhooks/123456/AbC-dEf_9.x").unwrap();
        assert_eq!(w.id(), "123456");
        assert_eq!(format!("{w} {w:?}"), "webhook 123456 webhook 123456");
        assert!(WebhookUrl::parse("https://discord.com/api/v10/webhooks/1/tok?wait=true").is_ok());
        assert_eq!(
            WebhookUrl::parse("https://example.com/x/1/tok"),
            Err(WebhookError::BadLink)
        );
        assert_eq!(
            WebhookUrl::parse("https://discord.com/api/webhooks/abc/tok"),
            Err(WebhookError::BadLink)
        );
    }
}
