import { encryptToken } from "./crypto";
import { exchangeCodeForGrant, getDiscordUser, type DiscordUser } from "./discord-oauth";
import { saveWebhookVault, upsertUser } from "./db";
import { deleteWebhook, postWebhookMessage, redact } from "./webhook";
import { DiscordBusyError } from "./discord-http";

export type ConnectError = "access_denied" | "no_channel" | "wrong_account" | "connect_failed" | "discord_busy";

export const CONNECT_SCOPE = "identify webhook.incoming";

const WELCOME =
  "DiscVault is connected to this channel. Files you add show up here as pieces " +
  "(up to 9 MB each); open them from the DiscVault app or website. You can mute this channel.";

/**
 * Finishes "Pick the channel": trades the code, checks who signed in, stores the
 * webhook (encrypted) as the user's active vault and posts a short note in it.
 */
export async function completeConnect(
  code: string,
  expectUserId: string | null
): Promise<{ ok: true; user: DiscordUser } | { ok: false; error: ConnectError; waitMinutes?: number | null }> {
  let grant: Awaited<ReturnType<typeof exchangeCodeForGrant>>;
  try {
    grant = await exchangeCodeForGrant(code);
  } catch (err) {
    console.error("[connect] code exchange failed:", err instanceof Error ? err.message : String(err));
    if (err instanceof DiscordBusyError) return { ok: false, error: "discord_busy", waitMinutes: err.waitMinutes };
    return { ok: false, error: "connect_failed" };
  }
  const webhook = grant.webhook;
  try {
    const user = await getDiscordUser(grant.accessToken);
    if (!webhook) return { ok: false, error: "no_channel" };
    if (expectUserId && user.id !== expectUserId) {
      await deleteWebhook(webhook.id, webhook.token);
      return { ok: false, error: "wrong_account" };
    }
    await upsertUser(user.id, user.username, user.avatar);
    await saveWebhookVault(user.id, {
      webhookId: webhook.id,
      encryptedToken: encryptToken(webhook.token),
      guildId: webhook.guildId,
      channelId: webhook.channelId,
    });
    console.log(`[connect] user ${user.id} connected webhook ${webhook.id} (channel ${webhook.channelId})`);
    try {
      await postWebhookMessage(webhook.id, webhook.token, WELCOME);
    } catch (err) {
      console.warn("[connect] welcome note failed:", err instanceof Error ? err.message : String(err));
    }
    return { ok: true, user };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[connect] failed:", webhook ? redact(msg, webhook.token) : redact(msg));
    if (err instanceof DiscordBusyError) {
      // the webhook was made but can't be saved for this user; don't leave it behind
      if (webhook) await deleteWebhook(webhook.id, webhook.token).catch(() => {});
      return { ok: false, error: "discord_busy", waitMinutes: err.waitMinutes };
    }
    return { ok: false, error: "connect_failed" };
  }
}
