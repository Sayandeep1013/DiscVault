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

/** Seconds a 429 asks to wait: the JSON body's retry_after, else the Retry-After header, else 1. */
function retryAfterSec(res: Response, body: { retry_after?: unknown }): number {
  if (typeof body.retry_after === "number" && body.retry_after > 0) return body.retry_after;
  const header = Number(res.headers.get("retry-after"));
  return Number.isFinite(header) && header > 0 ? header : 1;
}

/**
 * Waits out a webhook's own short rate limit before try `attempt + 1`. A long
 * wait, or too many tries, means Discord is turning this server away.
 */
async function waitOutRateLimit(wait: number, attempt: number): Promise<void> {
  if (wait > MAX_WEBHOOK_WAIT_SEC || attempt >= MAX_POST_TRIES) throw new DiscordBusyError(Math.ceil(wait));
  await new Promise((r) => setTimeout(r, wait * 1000));
}

/**
 * A call to the webhook itself (`rest` is what follows `/webhooks/{id}/{token}`,
 * e.g. "" or "/messages/123"), with no body or one that can be sent again.
 * Waits out short 429s like postWebhookFile; a long one throws DiscordBusyError.
 * Any other answer is returned as is. Errors never contain the token.
 */
export async function webhookFetch(webhookId: string, token: string, rest: string, init: RequestInit = {}): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await discordFetch(`/api/v10/webhooks/${webhookId}/${token}${rest}`, init);
    } catch (err) {
      throw new WebhookError(webhookId, 0, null, redact(`webhook ${webhookId}: ${String(err)}`, token));
    }
    if (res.status !== 429) return res;
    const body = (await res.json().catch(() => ({}))) as { retry_after?: unknown };
    await waitOutRateLimit(retryAfterSec(res, body), attempt);
  }
}

/**
 * Whether the webhook still exists in Discord (GET /webhooks/{id}/{token}).
 * "gone": 404 or 10015 Unknown Webhook. Discord's answer carries the token and
 * link, so only the name and channel are kept. Throws like webhookFetch.
 */
export async function checkWebhook(
  webhookId: string,
  token: string
): Promise<
  | { state: "ok"; name: string | null; channelId: string | null }
  | { state: "gone" | "failed"; status: number; code: number | null; message: string | null }
> {
  const res = await webhookFetch(webhookId, token, "");
  const body = (await res.json().catch(() => ({}))) as { name?: string; channel_id?: string; code?: number; message?: string };
  if (res.ok) return { state: "ok", name: body.name ?? null, channelId: body.channel_id ?? null };
  const code = typeof body.code === "number" ? body.code : null;
  return {
    state: res.status === 404 || code === 10015 ? "gone" : "failed",
    status: res.status,
    code,
    message: typeof body.message === "string" ? redact(body.message, token) : null,
  };
}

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
    const body = (await res.json().catch(() => ({}))) as { code?: number; message?: string; retry_after?: unknown };
    if (res.status === 429) {
      await waitOutRateLimit(retryAfterSec(res, body), attempt);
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
