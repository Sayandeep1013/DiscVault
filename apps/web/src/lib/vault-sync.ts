import { createDiscordClient, uploadChunk } from "@discvault/discord-adapter";
import { parseManifest } from "@discvault/core";
import { Routes } from "discord-api-types/v10";
import {
  botConfigToDiscVaultConfig, listFilesNeedingRepair, markServerSynced, repairFile, saveFile, type BotConfig,
} from "./db";

// A bot token's first segment is the bot's user ID, base64-encoded.
export function botIdFromToken(token: string): string | null {
  const seg = token.split(".")[0];
  if (!seg) return null;
  try {
    const id = Buffer.from(seg, "base64").toString("utf-8");
    return /^\d+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export interface SyncResult {
  messagesScanned: number;
  manifestsFound: number;
  repaired: number;
  errors: number;
}

type ManifestMessage = {
  id: string;
  author?: { id: string };
  attachments: Array<{ url: string; filename: string }>;
};

// Imports every manifest in a server's manifests channel into the DB, which is
// where the library reads from. Picks up files uploaded by the CLI or before the
// DB held them. A manifest posted by this user's own bot makes them its owner.
export async function syncServer(userId: string, botConfig: BotConfig): Promise<SyncResult> {
  const { botToken } = await botConfigToDiscVaultConfig(botConfig);
  const rest = createDiscordClient({ botToken });
  const ownBotId = botIdFromToken(botToken);
  const result: SyncResult = { messagesScanned: 0, manifestsFound: 0, repaired: 0, errors: 0 };

  let before: string | undefined;
  for (let page = 0; page < 50; page++) {
    const query = new URLSearchParams({ limit: "100" });
    if (before) query.set("before", before);

    let messages: ManifestMessage[];
    try {
      messages = (await rest.get(Routes.channelMessages(botConfig.manifestChannelId), { query })) as ManifestMessage[];
    } catch (err) {
      console.error(`[sync] reading manifests channel of ${botConfig.guildName || botConfig.guildId} failed:`, err);
      result.errors++;
      return result; // don't mark as synced: next load retries
    }
    if (messages.length === 0) break;
    result.messagesScanned += messages.length;

    for (const msg of messages) {
      for (const att of msg.attachments) {
        if (!att.filename.endsWith(".manifest.json")) continue;
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 8_000);
          const res = await fetch(att.url, { signal: controller.signal });
          clearTimeout(timeout);
          if (!res.ok) { result.errors++; continue; }
          const manifest = parseManifest(await res.json());
          // A file already saved under another owner, by a webhook, or deleted
          // is left as it is (saveFile answers "conflict"); a file with no owner
          // yet gets one in the repair pass below, from who posted its pieces.
          await saveFile(manifest, {
            ownerId: ownBotId && msg.author?.id === ownBotId ? userId : null,
            guildId: manifest.chunks[0]?.discordGuildId ?? botConfig.guildId,
            manifestChannelId: botConfig.manifestChannelId,
            manifestMessageId: msg.id,
          });
          result.manifestsFound++;
        } catch {
          result.errors++;
        }
      }
    }
    before = messages[messages.length - 1]?.id;
  }

  // Files known only to the DB. The user owns one if their bot posted its chunks,
  // or if they own the Discord server (the server owner administers its vault).
  // A missing manifest is posted again either way, so Discord holds a full copy.
  let guildOwnerId: string | null = null;
  try {
    guildOwnerId = ((await rest.get(Routes.guild(botConfig.guildId))) as { owner_id?: string }).owner_id ?? null;
  } catch { /* bot can't read the server: fall back to chunk authorship */ }

  for (const row of await listFilesNeedingRepair(botConfig.guildId)) {
    try {
      const first = row.manifest.chunks[0];
      if (!first) continue;
      const msg = (await rest.get(Routes.channelMessage(first.discordChannelId, first.discordMessageId))) as {
        author?: { id: string };
      };
      const isMine = (ownBotId !== null && msg.author?.id === ownBotId) || guildOwnerId === userId;
      const patch: { ownerId?: string; manifestChannelId?: string; manifestMessageId?: string } = {};
      if (!row.ownerId && isMine) patch.ownerId = userId;
      if (!row.manifestMessageId) {
        const buf = Buffer.from(JSON.stringify(row.manifest, null, 2), "utf-8");
        const posted = await uploadChunk(rest, botConfig.manifestChannelId, `${row.id}.manifest.json`, buf);
        patch.manifestChannelId = botConfig.manifestChannelId;
        patch.manifestMessageId = posted.messageId;
      }
      if (Object.keys(patch).length === 0) continue;
      await repairFile(row.id, patch);
      result.repaired++;
    } catch (err) {
      console.error(`[sync] repair of ${row.id} failed:`, err);
      result.errors++;
    }
  }

  await markServerSynced(userId, botConfig.guildId);
  console.log(`[sync] ${botConfig.guildName || botConfig.guildId}: ${result.messagesScanned} messages, ${result.manifestsFound} manifests, ${result.repaired} repaired, ${result.errors} errors`);
  return result;
}
