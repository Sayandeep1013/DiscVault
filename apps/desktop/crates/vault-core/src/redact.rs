//! Webhook links carry their secret in the path. Anything that may be logged or
//! shown passes through here; only the webhook id is ever named.

/// Replaces the token in any `/webhooks/<id>/<token>` path, and any of `secrets`.
pub fn redact(text: &str, secrets: &[&str]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = rest.find("/webhooks/") {
        let (before, after) = rest.split_at(pos + "/webhooks/".len());
        out.push_str(before);
        let id_len = after.bytes().take_while(u8::is_ascii_digit).count();
        let (id, tail) = after.split_at(id_len);
        out.push_str(id);
        if id_len > 0 && tail.starts_with('/') {
            let token_len = tail[1..]
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                .count();
            if token_len > 0 {
                out.push_str("/[redacted]");
                rest = &tail[1 + token_len..];
                continue;
            }
        }
        rest = tail;
    }
    out.push_str(rest);
    for s in secrets.iter().filter(|s| !s.is_empty()) {
        out = out.replace(s, "[redacted]");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_tokens_from_paths() {
        assert_eq!(
            redact(
                "POST https://discord.com/api/v10/webhooks/555/abc-DEF_1.2?wait=true failed",
                &[]
            ),
            "POST https://discord.com/api/v10/webhooks/555/[redacted]?wait=true failed"
        );
        assert_eq!(
            redact("/webhooks/1/x and /webhooks/2/y", &[]),
            "/webhooks/1/[redacted] and /webhooks/2/[redacted]"
        );
        assert_eq!(redact("/webhooks/ nothing", &[]), "/webhooks/ nothing");
    }

    #[test]
    fn removes_named_secrets() {
        assert_eq!(redact("token SECRET here", &["SECRET"]), "token [redacted] here");
    }
}
