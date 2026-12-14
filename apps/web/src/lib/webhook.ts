// Webhook links carry their secret in the path. Everything that might be logged
// or shown goes through redact(); only the webhook id is ever named.

import { DiscordBusyError, discordFetch } from "./discord-http";

const WEBHOOK_PATH = /(\/webhooks\/\d+\/)[A-Za-z0-9_.-]+/g;

/** Replaces any webhook token in text (URLs, error messages) with "[redacted]". */
export function redact(text: string, ...secrets: string[]): string {
  let out = text.replace(WEBHOOK_PATH, "$1[redacted]");
  for (const s of secrets) if (s) out = out.split(s).join("[redacted]");
  return out;
}

export class WebhookError extends Error {
  constructor(
    readonly webhookId: string,
    readonly status: number,
    readonly code: number | null,
    message: string
  ) {
    super(message);
  }
  /** Discord deleted the webhook (or its channel): the user must pick a channel again. */
  get isGone(): boolean {
    return this.status === 404 || this.code === 10015;
  }
}

/** Posts a plain text message without pinging anyone or buzzing phones. */
export async function postWebhookMessage(webhookId: string, token: string, content: string): Promise<{ messageId: string }> {
  let res: Response;
  try {
    res = await discordFetch(`/api/v10/webhooks/${webhookId}/${token}?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, flags: 4096, allowed_mentions: { parse: [] } }),
    });
  } catch (err) {
    throw new WebhookError(webhookId, 0, null, redact(`webhook ${webhookId}: ${String(err)}`, token));
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { code?: number; message?: string };
    throw new WebhookError(
      webhookId,
      res.status,
      typeof body.code === "number" ? body.code : null,
      redact(`webhook ${webhookId}: HTTP ${res.status} ${body.message ?? ""}`.trim(), token)
    );
  }
  const msg = (await res.json()) as { id: string };
  return { messageId: msg.id };
}

/** Longest wait for a webhook's own rate limit (5 posts per ~1 s) before giving up. */
const MAX_WEBHOOK_WAIT_SEC = 10;
const MAX_POST_TRIES = 4;

export interface PostedFile {
  messageId: string;
  attachmentId: string;
  size: number;
}

/**
 * Posts one piece (or a manifest) through the webhook as a silent message with
 * one attachment, the same way the desktop app does: flags 4096, no mentions,
 * `?wait=true` so the message comes back. Waits out the webhook's own short
 * rate limits; a long 429 means Discord is turning this server away.
 * Errors never contain the token.
 */
export async function postWebhookFile(
  webhookId: string,
  token: string,
  filename: string,
  data: Uint8Array,
  contentType = "application/octet-stream"
): Promise<PostedFile> {
  const payload = JSON.stringify({
    flags: 4096,
    allowed_mentions: { parse: [] },
    attachments: [{ id: 0, filename }],
  });
  const blob = new Blob([new Uint8Array(data)], { type: contentType }); // one copy, shared by retries
  for (let attempt = 1; ; attempt++) {
    const form = new FormData();
    form.append("payload_json", payload);
    form.append("files[0]", blob, filename);
    let res: Response;
    try {
      res = await discordFetch(`/api/v10/webhooks/${webhookId}/${token}?wait=true`, { method: "POST", body: form });
    } catch (err) {
      throw new WebhookError(webhookId, 0, null, redact(`webhook ${webhookId}: ${String(err)}`, token));
    }
    if (res.ok) {
      const msg = (await res.json()) as { id: string; attachments?: Array<{ id: string; size: number }> };
      const att = msg.attachments?.[0];
      if (!att) throw new WebhookError(webhookId, res.status, null, `webhook ${webhookId}: no attachment in the posted message`);
      if (att.size !== data.byteLength) {
        throw new WebhookError(webhookId, res.status, null, `webhook ${webhookId}: Discord kept ${att.size} bytes of ${data.byteLength}`);
      }
      return { messageId: msg.id, attachmentId: att.id, size: att.size };
    }
    const body = (await res.json().catch(() => ({}))) as { code?: number; message?: string; retry_after?: number };
    if (res.status === 429) {
      const wait = typeof body.retry_after === "number" && body.retry_after > 0 ? body.retry_after : 1;
      if (wait > MAX_WEBHOOK_WAIT_SEC) throw new DiscordBusyError(Math.ceil(wait));
      if (attempt >= MAX_POST_TRIES) throw new DiscordBusyError(Math.ceil(wait));
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    throw new WebhookError(
      webhookId,
      res.status,
      typeof body.code === "number" ? body.code : null,
      redact(`webhook ${webhookId}: HTTP ${res.status} ${body.message ?? ""}`.trim(), token)
    );
  }
}

/** Deletes a webhook we were given but won't keep, so nothing is left behind. */
export async function deleteWebhook(webhookId: string, token: string): Promise<void> {
  try {
    await discordFetch(`/api/v10/webhooks/${webhookId}/${token}`, { method: "DELETE" });
  } catch {
    // best effort; the user can remove it under Server Settings → Integrations
  }
}
