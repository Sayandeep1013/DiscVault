// Fresh links and deletes for a file's pieces, through whichever webhook or bot
// posted them. The desktop app does this itself for its current webhook; the
// server covers older webhooks of the same user and bot-posted files.

import type { ChunkMeta } from "@discvault/core";
import { createDiscordClient } from "@discvault/discord-adapter";
import { Routes } from "discord-api-types/v10";
import pLimit from "p-limit";
import { botConfigToDiscVaultConfig, getAllBotConfigs, getWebhookToken, type FileRow } from "./db";
import { discordFetch } from "./discord-http";
import { redact } from "./webhook";

/** Most links one request may ask for: 10 pieces is 90 MB ahead of the download. */
export const MAX_LINKS = 10;

export class PieceError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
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
}

/**
 * Who can reach the file's messages: its webhook (with the owner's stored token)
 * or a bot in its server. Throws PieceError (409) when neither is connected.
 */
export async function reach(row: FileRow, userId: string): Promise<Reach> {
  if (row.webhookId) {
    const token = row.ownerId ? await getWebhookToken(row.ownerId, row.webhookId) : null;
    if (!token) throw new PieceError("This file's vault channel is no longer connected.", 409);
    const base = `/api/v10/webhooks/${row.webhookId}/${token}/messages`;
    return {
      get: async (_channelId: string, messageId: string): Promise<Message> => {
        const res = await discordFetch(`${base}/${messageId}`);
        if (!res.ok) throw new PieceError(redact(`Discord answered ${res.status} for piece message ${messageId}`, token), 502);
        return (await res.json()) as Message;
      },
      del: async (_channelId: string, messageId: string): Promise<void> => {
        const res = await discordFetch(`${base}/${messageId}`, { method: "DELETE" });
        if (!res.ok && res.status !== 404) throw new PieceError(`Discord answered ${res.status}`, 502);
      },
    };
  }
  const cfg = (await getAllBotConfigs(userId)).find((c) => c.guildId === row.guildId);
  if (!cfg) throw new PieceError("That file's server is no longer connected.", 409);
  const rest = createDiscordClient({ botToken: (await botConfigToDiscVaultConfig(cfg)).botToken });
  return {
    get: async (channelId: string, messageId: string) => (await rest.get(Routes.channelMessage(channelId, messageId))) as Message,
    del: async (channelId: string, messageId: string) => {
      try {
        await rest.delete(Routes.channelMessage(channelId, messageId));
      } catch (err) {
        if ((err as { code?: number }).code !== 10008) throw err; // already gone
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

/**
 * Removes the file's messages from Discord; logs how many went. Never throws.
 * Pass `via` when the caller already resolved who can reach the file.
 */
export async function deletePieces(row: FileRow, userId: string, via?: Reach): Promise<void> {
  let failed = 0;
  let forbidden = 0;
  const targets = messagesOf(row);
  try {
    const r = via ?? (await reach(row, userId));
    const limit = pLimit(3);
    await Promise.all(
      targets.map((t) =>
        limit(async () => {
          try {
            await r.del(t.channelId, t.messageId);
          } catch (err) {
            failed++;
            if ((err as { status?: number }).status === 403) forbidden++; // posted by another bot
          }
        })
      )
    );
  } catch (err) {
    failed = targets.length;
    console.error(`[delete] ${row.id}:`, redact(err instanceof Error ? err.message : String(err)));
  }
  console.log(
    `[delete] ${row.id}: ${targets.length - failed}/${targets.length} Discord messages removed` +
      (forbidden ? ` (${forbidden} posted by another bot: needs Manage Messages)` : "")
  );
}
