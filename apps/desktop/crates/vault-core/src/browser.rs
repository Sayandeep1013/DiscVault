//! Sign in and Pick the channel through the system browser (plan C7).
//!
//! The app listens on 127.0.0.1 (a random port, never another address), opens
//! the browser at the DiscVault server, and waits for Discord to send the
//! browser back. Sign-in adds PKCE, so a stolen code is useless on its own.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::Instant,
};

use crate::api::{ApiClient, ApiError, Session};

pub const BROWSER_WAIT: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum FlowError {
    #[error("Sign-in wasn't finished. Try again.")]
    TimedOut,
    #[error("Cancelled.")]
    Cancelled,
    #[error("You pressed Cancel on Discord's screen.")]
    Denied,
    #[error("You picked the channel with a different Discord account. Sign in to Discord in your browser as the account you use here, then try again.")]
    WrongAccount,
    #[error("No channel was chosen. Try again and pick a channel.")]
    NoChannel,
    /// Discord is refusing DiscVault's server for a while (it answered 429); minutes when it said.
    #[error("{}", busy_text(.0))]
    DiscordBusy(Option<u32>),
    #[error("Discord or DiscVault had a problem ({0}). Try again in a minute.")]
    Failed(String),
    #[error("{0}")]
    Api(#[from] ApiError),
    #[error("Couldn't wait for the browser: {0}")]
    Listener(String),
}

fn busy_text(minutes: &Option<u32>) -> String {
    let when = match *minutes {
        Some(1) => "in about 1 minute".to_owned(),
        Some(n) if n > 0 => format!("in about {n} minutes"),
        _ => "in a few minutes".to_owned(),
    };
    format!("Discord is turning away DiscVault's server for a short while. Your account is fine. Try again {when}.")
}

/// The callback said Discord was busy: `error=discord_busy&wait=N`.
fn busy(cb: &Callback) -> Option<FlowError> {
    (cb.get("error") == Some("discord_busy"))
        .then(|| FlowError::DiscordBusy(cb.get("wait").and_then(|w| w.parse().ok())))
}

/// Random, URL-safe text from the system's secure source.
pub fn random_url_safe(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).expect("the system has a secure random source");
    base64url(&buf)
}

/// PKCE (RFC 7636, S256): the app keeps `verifier`, the browser carries `challenge`.
pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

impl Pkce {
    pub fn new() -> Self {
        let verifier = random_url_safe(32);
        let challenge = challenge_for(&verifier);
        Self { verifier, challenge }
    }
}

impl Default for Pkce {
    fn default() -> Self {
        Self::new()
    }
}

pub fn challenge_for(verifier: &str) -> String {
    base64url(&Sha256::digest(verifier.as_bytes()))
}

fn base64url(data: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(data.len() * 4 / 3 + 2);
    for chunk in data.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        let take = chunk.len() + 1;
        for i in 0..take {
            out.push(ABC[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// What the browser brought back to `/callback`.
/// No Debug: it holds the one-time sign-in code.
#[derive(Clone, PartialEq, Eq)]
pub struct Callback(pub HashMap<String, String>);

impl Callback {
    pub fn get(&self, k: &str) -> Option<&str> {
        self.0.get(k).map(String::as_str)
    }
}

/// A one-shot listener on 127.0.0.1.
pub struct Loopback {
    listener: TcpListener,
    port: u16,
}

impl Loopback {
    pub async fn bind() -> Result<Self, FlowError> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| FlowError::Listener(e.to_string()))?;
        let port = listener
            .local_addr()
            .map_err(|e| FlowError::Listener(e.to_string()))?
            .port();
        Ok(Self { listener, port })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Waits for `/callback` with the expected state. Anything else (a favicon,
    /// an old tab) gets a short answer and the wait goes on.
    pub async fn wait(&self, state: &str, limit: Duration, cancel: &AtomicBool) -> Result<Callback, FlowError> {
        let deadline = Instant::now() + limit;
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err(FlowError::Cancelled);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(FlowError::TimedOut);
            }
            // wake every 250 ms to notice Cancel
            let accepted = tokio::time::timeout(left.min(Duration::from_millis(250)), self.listener.accept()).await;
            let Ok(Ok((mut stream, _))) = accepted else { continue };
            let mut buf = vec![0u8; 8192];
            let n = match tokio::time::timeout(Duration::from_secs(1), stream.read(&mut buf)).await {
                Ok(Ok(n)) => n,
                _ => continue,
            };
            let head = String::from_utf8_lossy(&buf[..n]);
            let target = head
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("");
            let (path, query) = target.split_once('?').unwrap_or((target, ""));
            let params = Callback(parse_query(query));
            if path != "/callback" || params.get("state") != Some(state) {
                respond(&mut stream, 404, "This link is no longer in use. Go back to DiscVault.").await;
                continue;
            }
            let page = if params.get("error").is_some() {
                "Something went wrong. Go back to DiscVault to see what to do."
            } else {
                "Done. You can close this tab and go back to DiscVault."
            };
            respond(&mut stream, 200, page).await;
            return Ok(params);
        }
    }
}

async fn respond(stream: &mut tokio::net::TcpStream, status: u16, text: &str) {
    let body = format!(
        "<!doctype html><meta charset=utf-8><title>DiscVault</title>\
         <body style=\"font:18px system-ui,sans-serif;background:#17448c;color:#f2f6ff;\
         display:grid;place-items:center;height:100vh;margin:0\"><p>{text}</p>"
    );
    let reason = if status == 200 { "OK" } else { "Not Found" };
    let msg = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(msg.as_bytes()).await;
    let _ = stream.shutdown().await;
}

fn parse_query(q: &str) -> HashMap<String, String> {
    q.split('&')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (percent_decode(k), percent_decode(v)))
        .collect()
}

fn percent_decode(s: &str) -> String {
    fn hex(b: u8) -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => match (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                (Some(h), Some(l)) => {
                    out.push((h << 4) | l);
                    i += 2;
                }
                _ => out.push(b'%'),
            },
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Opens the browser to sign in and waits for the session.
pub async fn sign_in(
    api: &ApiClient,
    open_browser: &(dyn Fn(&str) + Sync),
    device_name: &str,
    limit: Duration,
    cancel: Arc<AtomicBool>,
) -> Result<Session, FlowError> {
    api.wake().await?;
    let lb = Loopback::bind().await?;
    let pkce = Pkce::new();
    let state = random_url_safe(16);
    open_browser(&api.sign_in_url(lb.port(), &state, &pkce.challenge));
    let cb = lb.wait(&state, limit, &cancel).await?;
    if let Some(e) = busy(&cb) {
        return Err(e);
    }
    match (cb.get("code"), cb.get("error")) {
        (Some(code), _) => Ok(api.exchange_code(code, &pkce.verifier, device_name).await?),
        (_, Some("access_denied")) => Err(FlowError::Denied),
        (_, e) => Err(FlowError::Failed(e.unwrap_or("no code").to_owned())),
    }
}

/// Opens Discord's "Add a webhook to" screen and waits until the channel is connected.
pub async fn pick_channel(
    api: &ApiClient,
    user_id: &str,
    open_browser: &(dyn Fn(&str) + Sync),
    limit: Duration,
    cancel: Arc<AtomicBool>,
) -> Result<(), FlowError> {
    api.wake().await?;
    let lb = Loopback::bind().await?;
    let state = random_url_safe(16);
    open_browser(&api.pick_channel_url(lb.port(), &state, user_id));
    let cb = lb.wait(&state, limit, &cancel).await?;
    if let Some(e) = busy(&cb) {
        return Err(e);
    }
    match (cb.get("connected"), cb.get("error")) {
        (Some("1"), _) => Ok(()),
        (_, Some("access_denied")) => Err(FlowError::Denied),
        (_, Some("wrong_account")) => Err(FlowError::WrongAccount),
        (_, Some("no_channel")) => Err(FlowError::NoChannel),
        (_, e) => Err(FlowError::Failed(e.unwrap_or("not connected").to_owned())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc7636_example() {
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn pkce_shapes() {
        let p = Pkce::new();
        assert_eq!(p.verifier.len(), 43);
        assert_eq!(p.challenge.len(), 43);
        assert_ne!(Pkce::new().verifier, p.verifier);
        assert_eq!(random_url_safe(16).len(), 22);
    }

    #[test]
    fn query_decoding() {
        let q = parse_query("code=a%2Bb&state=x_y-z&error=access%20denied&x=%zz");
        assert_eq!(q["code"], "a+b");
        assert_eq!(q["state"], "x_y-z");
        assert_eq!(q["error"], "access denied");
        assert_eq!(q["x"], "%zz");
    }
}
