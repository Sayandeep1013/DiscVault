// Fresh links and deletes for a file's pieces, through whichever webhook or bot
// posted them. The desktop app does this itself for its current webhook; the
// server covers older webhooks of the same user and bot-posted files.

import type { ChunkMeta } from "@discvault/core";
import { createDiscordClient } from "@discvault/discord-adapter";
import { Routes } from "discord-api-types/v10";
import pLimit from "p-limit";
import { botConfigForGuild, botConfigToDiscVaultConfig, getAllBotConfigs, getWebhookToken, type FileRow } from "./db";
import { DiscordBusyError, busyFromRateLimit } from "./discord-http";
import { DELETE_UNREACHABLE_MESSAGE, DELETE_WEBHOOK_GONE_MESSAGE, busyMessage } from "./messages";
import { checkWebhook, redact, webhookFetch } from "./webhook";

/** Most links one request may ask for: 10 pieces is 90 MB ahead of the download. */
export const MAX_LINKS = 10;

export class PieceError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/**
 * The webhook that posted the file was deleted in Discord (or its channel was).
 * Its pieces can't be fetched or removed any more without a bot in that server.
 */
export class WebhookGoneError extends PieceError {
  constructor() {
    super("This file's vault channel was disconnected in Discord, so its pieces can't be reached.", 409);
  }
}

/**
 * Reads a failed webhook answer: 10008 Unknown Message means the message is
 * already gone; 10015 Unknown Webhook, or any other 404, means the webhook is.
 */
async function webhookAnswer(res: Response): Promise<"message-gone" | "webhook-gone" | "other"> {
  const code = ((await res.json().catch(() => ({}))) as { code?: unknown }).code;
  if (code === 10008) return "message-gone";
  if (code === 10015 || res.status === 404) return "webhook-gone";
  return "other";
}

export type Message = { attachments?: Array<{ url?: string; filename?: string }> };

export function urlOf(msg: Message, name: string): string {
  const atts = msg.attachments ?? [];
  const url = (atts.find((a) => a.filename === name) ?? atts[0])?.url;
  if (!url) throw new PieceError("A piece's message has no attachment", 502);
  return url;
}

/** Reads and deletes a file's Discord messages through whoever posted them. */
export interface Reach {
  get(channelId: string, messageId: string): Promise<Message>;
  del(channelId: string, messageId: string): Promise<void>;
  /** Messages this reach may delete at once: 1 for a webhook (it has its own small rate limit); 3 when not set. */
  readonly deleteConcurrency?: number;
}

/** A failed webhook call as a PieceError: 503 when Discord is turning the server away, else 502 with `fallback`. */
function pieceErrorOf(err: unknown, fallback: string): PieceError {
  if (err instanceof DiscordBusyError) return new PieceError(busyMessage(err.waitMinutes ? String(err.waitMinutes) : null), 503);
  return new PieceError(fallback, 502);
}

/** A webhook call that waits out short rate limits; errors never contain the token. */
async function webhookCall(webhookId: string, token: string, rest: string, init?: RequestInit): Promise<Response> {
  try {
    return await webhookFetch(webhookId, token, rest, init);
  } catch (err) {
    throw pieceErrorOf(err, redact(err instanceof Error ? err.message : String(err), token));
  }
}

/**
 * Who can reach the file's messages: its webhook (with the owner's stored token)
 * or a bot in its server. Throws PieceError (409) when neither is connected.
 * With `forDelete`, a webhook is first asked whether it still exists, so a file
 * is never hidden while its pieces can't be removed: 409 when it is gone, 502/503
 * when Discord couldn't be asked.
 */
export async function reach(row: FileRow, userId: string, opts: { forDelete?: boolean } = {}): Promise<Reach> {
  if (row.webhookId) {
    const webhookId = row.webhookId;
    const token = row.ownerId ? await getWebhookToken(row.ownerId, webhookId) : null;
    if (!token) throw new PieceError("This file's vault channel is no longer connected.", 409);
    if (opts.forDelete) {
      let check: Awaited<ReturnType<typeof checkWebhook>>;
      try {
        check = await checkWebhook(webhookId, token);
      } catch (err) {
        throw pieceErrorOf(err, DELETE_UNREACHABLE_MESSAGE);
      }
      if (check.state === "gone") throw new PieceError(DELETE_WEBHOOK_GONE_MESSAGE, 409);
      if (check.state === "failed") {
        console.error(`[delete] ${row.id}: checking webhook ${webhookId} got HTTP ${check.status}${check.code ? ` code ${check.code}` : ""}`);
        throw new PieceError(DELETE_UNREACHABLE_MESSAGE, 502);
      }
    }
    return {
      deleteConcurrency: 1,
      get: async (_channelId: string, messageId: string): Promise<Message> => {
        const res = await webhookCall(webhookId, token, `/messages/${messageId}`);
        if (!res.ok) {
          if ((await webhookAnswer(res)) === "webhook-gone") throw new WebhookGoneError();
          throw new PieceError(redact(`Discord answered ${res.status} for piece message ${messageId}`, token), 502);
        }
        return (await res.json()) as Message;
      },
      del: async (_channelId: string, messageId: string): Promise<void> => {
        const res = await webhookCall(webhookId, token, `/messages/${messageId}`, { method: "DELETE" });
        if (res.ok) return;
        const answer = await webhookAnswer(res);
        if (answer === "message-gone") return; // already deleted counts as done
        if (answer === "webhook-gone") throw new WebhookGoneError();
        throw new PieceError(`Discord answered ${res.status}`, 502);
      },
    };
  }
  // The caller's own bot in that server, else the uploader's, else any active
  // member's (D4): an invite-only member can still fetch, and the server's owner
  // can still delete. The routes check access to the file before this runs.
  const cfg =
    (await getAllBotConfigs(userId)).find((c) => c.guildId === row.guildId) ??
    (row.guildId ? await botConfigForGuild(row.guildId, row.ownerId) : null);
  if (!cfg) throw new PieceError("That file's server is no longer connected.", 409);
  const rest = createDiscordClient({ botToken: (await botConfigToDiscVaultConfig(cfg)).botToken });
  return {
    deleteConcurrency: 3, // the bot client queues its own rate limits
    get: async (channelId: string, messageId: string) => {
      try {
        return (await rest.get(Routes.channelMessage(channelId, messageId))) as Message;
      } catch (err) {
        throw busyFromRateLimit(err) ?? err; // Discord told the bot to wait: say so
      }
    },
    del: async (channelId: string, messageId: string) => {
      try {
        await rest.delete(Routes.channelMessage(channelId, messageId));
      } catch (err) {
        if ((err as { code?: number }).code !== 10008) throw busyFromRateLimit(err) ?? err; // 10008: already gone
      }
    },
  };
}

/** Fresh download links for pieces `from` .. `from + count - 1`. */
export async function pieceLinks(
  row: FileRow,
  userId: string,
  from: number,
  count: number
): Promise<Array<{ index: number; url: string }>> {
  const chunks = row.manifest.chunks.slice(from, from + Math.min(count, MAX_LINKS));
  const r = await reach(row, userId);
  const limit = pLimit(3);
  return Promise.all(
    chunks.map((c) =>
      limit(async () => ({ index: c.index, url: await pieceUrl(r, c) }))
    )
  );
}

/** Every Discord message of a file: its pieces, then its manifest when posted. */
export function messagesOf(row: FileRow): Array<{ channelId: string; messageId: string }> {
  const out = row.manifest.chunks.map((c) => ({ channelId: c.discordChannelId, messageId: c.discordMessageId }));
  if (row.manifestMessageId) {
    out.push({ channelId: row.manifestChannelId ?? out[0]?.channelId ?? "", messageId: row.manifestMessageId });
  }
  return out;
}

/** A fresh download link for one piece, fetched right before use. */
export async function pieceUrl(r: Reach, c: ChunkMeta): Promise<string> {
  return urlOf(await r.get(c.discordChannelId, c.discordMessageId), c.attachmentName);
}

/** What deleting a file's Discord messages achieved. */
export interface DeleteResult {
  removed: number;
  total: number;
  /** The file's webhook is gone in Discord: its messages stay in the channel. */
  webhookGone: boolean;
}

/**
 * Removes the file's messages from Discord; logs how many went. Never throws.
 * Pass `via` when the caller already resolved who can reach the file.
 */
export async function deletePieces(row: FileRow, userId: string, via?: Reach): Promise<DeleteResult> {
  let removed = 0;
  let forbidden = 0;
  let webhookGone = false;
  const targets = messagesOf(row);
  try {
    const r = via ?? (await reach(row, userId));
    const limit = pLimit(r.deleteConcurrency ?? 3);
    await Promise.all(
      targets.map((t) =>
        limit(async () => {
          if (webhookGone) return; // no point asking for the rest
          try {
            await r.del(t.channelId, t.messageId);
            removed++;
          } catch (err) {
            if (err instanceof WebhookGoneError) webhookGone = true;
            else if ((err as { status?: number }).status === 403) forbidden++; // posted by another bot
          }
        })
      )
    );
  } catch (err) {
    console.error(`[delete] ${row.id}:`, redact(err instanceof Error ? err.message : String(err)));
  }
  console.log(
    `[delete] ${row.id}: ${removed}/${targets.length} Discord messages removed` +
      (forbidden ? ` (${forbidden} posted by another bot: needs Manage Messages)` : "") +
      (webhookGone
        ? ` (the vault channel's webhook ${row.webhookId} is gone in Discord: the rest stay in the channel and can only be removed there by hand)`
        : "")
  );
  return { removed, total: targets.length, webhookGone };
}

/** Most messages one request to remove leftover pieces may name. */
export const MAX_ORPHAN_DELETES = 50;

/** What removing a list of messages through a webhook achieved. */
export interface WebhookDeleteResult {
  deleted: string[];
  /** Already gone in Discord (10008 Unknown Message) */
  gone: string[];
  /** Not removed: Discord refused, failed, or told us to wait */
  failed: string[];
  /** The webhook itself is gone (10015, or a 404 that isn't 10008): the rest weren't tried */
  webhookGone: boolean;
}

/**
 * Removes messages a user's own webhook posted, one at a time (a webhook has
 * its own small rate limit; webhookFetch waits out short 429s and goes through
 * the relay). Stops when the webhook is gone, or when Discord turns the server
 * away for longer (those left count as failed). Never throws; never logs the token.
 */
export async function deleteWebhookMessages(webhookId: string, token: string, messageIds: string[]): Promise<WebhookDeleteResult> {
  const out: WebhookDeleteResult = { deleted: [], gone: [], failed: [], webhookGone: false };
  for (const [i, id] of messageIds.entries()) {
    let res: Response;
    try {
      res = await webhookFetch(webhookId, token, `/messages/${id}`, { method: "DELETE" });
    } catch (err) {
      if (err instanceof DiscordBusyError) {
        out.failed.push(...messageIds.slice(i));
        break;
      }
      console.error(`[orphans] webhook ${webhookId} message ${id}:`, redact(err instanceof Error ? err.message : String(err), token));
      out.failed.push(id);
      continue;
    }
    if (res.ok) {
      out.deleted.push(id);
      continue;
    }
    const answer = await webhookAnswer(res);
    if (answer === "message-gone") out.gone.push(id);
    else if (answer === "webhook-gone") {
      out.webhookGone = true;
      break;
    } else {
      console.error(`[orphans] webhook ${webhookId} message ${id}: Discord answered ${res.status}`);
      out.failed.push(id);
    }
  }
  return out;
}
