// Webhook links carry their secret in the path. Everything that might be logged
// or shown goes through redact(); only the webhook id is ever named.

const DISCORD_API = "https://discord.com/api/v10";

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
  const url = `${DISCORD_API}/webhooks/${webhookId}/${token}?wait=true`;
  let res: Response;
  try {
    res = await fetch(url, {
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

/** Deletes a webhook we were given but won't keep, so nothing is left behind. */
export async function deleteWebhook(webhookId: string, token: string): Promise<void> {
  try {
    await fetch(`${DISCORD_API}/webhooks/${webhookId}/${token}`, { method: "DELETE" });
  } catch {
    // best effort; the user can remove it under Server Settings → Integrations
  }
}
