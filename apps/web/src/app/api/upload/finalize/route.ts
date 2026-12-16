import { NextRequest, NextResponse } from "next/server";
import {
  CANT_UPLOAD_HERE_MESSAGE, resolveUploadTarget, targetGuildId, uploadGuildId, type WebhookUploadTarget,
} from "@/lib/config-resolver";
import { uploadRefusal } from "@/lib/access";
import { getFileRow, saveFile, saveVaultFile } from "@/lib/db";
import { FILE_ID, checkVaultManifest } from "@/lib/manifest-check";
import { normalizeFolder } from "@/lib/folders";
import { PIECE_SIZE, TOO_BIG_MESSAGE, WEBHOOK_UPLOAD_LIMIT } from "@/lib/upload-limits";
import { postWebhookFile, redact } from "@/lib/webhook";
import { uploadChunk, createDiscordClient } from "@discvault/discord-adapter";
import { createManifest } from "@discvault/core";
import type { ChunkMeta, Manifest } from "@discvault/core";
import mime from "mime";

export const dynamic = "force-dynamic";

const ID_IN_USE = "This file id is already in use. Upload again to get a new one.";

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as {
    guildId?: unknown;
    /** The folder path to put a new file in ('' or absent: the top level), as POST /api/v2/uploads/batch gave it */
    folder?: unknown;
    fileId: string;
    filename: string;
    title?: string;
    size: number;
    chunks: Array<{
      index: number;
      messageId: string;
      channelId: string;
      guildId: string;
      chunkSha256: string;
      attachmentId?: string;
    }>;
  } | null;
  if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });

  // guildId: the server the person picked; without it, as before
  const guildId = uploadGuildId(body.guildId);
  if (guildId === null) return NextResponse.json({ error: "Invalid guildId" }, { status: 400 });
  const target = await resolveUploadTarget(req, guildId);
  if (!target) return NextResponse.json({ error: "Not configured" }, { status: 401 });
  // Removed from that server, or left it: no more uploads there (D7)
  const refused = await uploadRefusal(target.userId, targetGuildId(target));
  if (refused) return NextResponse.json({ error: refused }, { status: 403 });
  if (target.kind === "none") return NextResponse.json({ error: CANT_UPLOAD_HERE_MESSAGE }, { status: 409 });

  const folder = normalizeFolder(body.folder);
  if (!folder.ok) return NextResponse.json({ error: folder.error }, { status: 400 });

  const { fileId, filename, title, size, chunks } = body;
  if (!fileId || !filename || !chunks?.length) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }
  if (typeof fileId !== "string" || !FILE_ID.test(fileId)) {
    return NextResponse.json({ error: "Invalid fileId" }, { status: 400 });
  }
  if (target.kind === "webhook" && !(typeof size === "number" && size <= WEBHOOK_UPLOAD_LIMIT)) {
    return NextResponse.json({ error: TOO_BIG_MESSAGE }, { status: 413 });
  }

  const chunkMetas: ChunkMeta[] = chunks.map((c) => ({
    index: c.index,
    discordGuildId: c.guildId,
    discordChannelId: c.channelId,
    discordMessageId: c.messageId,
    attachmentName: `${fileId}.part${String(c.index).padStart(6, "0")}.bin`,
    chunkSha256: c.chunkSha256,
    ...(typeof c.attachmentId === "string" && /^\d{1,25}$/.test(c.attachmentId) ? { attachmentId: c.attachmentId } : {}),
  }));

  const manifest = createManifest({
    fileId,
    title: title ?? filename,
    originalFilename: filename,
    size,
    mimeType: mime.getType(filename) ?? "application/octet-stream",
    chunkSize: PIECE_SIZE,
    totalChunks: chunks.length,
    fileSha256: "", // web uploads skip full-file hash; per-chunk SHA-256 provides integrity
    chunks: chunkMetas,
  });

  // A file id is the uploader's for good: someone else's, a deleted file's, or
  // (on the bot path) a webhook file's id is refused before anything is posted.
  // The save below checks the same in SQL, for two finalizes racing.
  const existing = await getFileRow(fileId);
  if (existing && (existing.ownerId !== target.userId || existing.deleted || (target.kind === "bot" && existing.webhookId))) {
    return NextResponse.json({ error: ID_IN_USE }, { status: 409 });
  }

  if (target.kind === "webhook") return finalizeWebhook(target, manifest, folder.folder);

  // Every piece must be in this bot's server and one of its vault channels:
  // the file is saved in that server's library.
  const { guildId: botGuild, vaultChannelIds } = target.config;
  if (chunkMetas.some((c) => c.discordGuildId !== botGuild || !vaultChannelIds.includes(c.discordChannelId))) {
    return NextResponse.json({ error: "Pieces must be in this server's vault channels" }, { status: 400 });
  }

  // Post the manifest to Discord first so its message ID can be stored (used to
  // delete it later). Non-fatal: the DB copy is enough to list and download.
  const { config, userId } = target;
  let manifestMessageId: string | null = null;
  try {
    const rest = createDiscordClient({ botToken: config.botToken });
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), "utf-8");
    const posted = await uploadChunk(rest, config.manifestChannelId, `${fileId}.manifest.json`, manifestBuf);
    manifestMessageId = posted.messageId;
  } catch (err) {
    console.error("manifest post failed:", err);
  }

  let result: "saved" | "conflict";
  try {
    result = await saveFile(manifest, {
      ownerId: userId,
      guildId: config.guildId,
      manifestChannelId: config.manifestChannelId,
      manifestMessageId,
      ...(folder.folder ? { folder: folder.folder } : {}),
    });
  } catch (err) {
    console.error("saveFile failed:", err);
    return NextResponse.json({ error: "Database error saving manifest" }, { status: 500 });
  }
  if (result === "conflict") return NextResponse.json({ error: ID_IN_USE }, { status: 409 });

  return NextResponse.json({ ok: true, fileId });
}

// A webhook vault: every piece must be in the vault channel (the browser can't
// point the manifest anywhere else), the manifest is posted silently through the
// webhook as a readable backup, and the file is saved with the webhook that
// posted it, the same way the desktop app saves its uploads.
async function finalizeWebhook(target: WebhookUploadTarget, built: Manifest, folder: string): Promise<NextResponse> {
  const { vault, token, userId } = target;
  const checked = checkVaultManifest(built, vault);
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
  const manifest = checked.manifest;

  let manifestMessageId: string | null = null;
  try {
    const buf = Buffer.from(JSON.stringify(manifest, null, 2), "utf-8");
    manifestMessageId = (await postWebhookFile(vault.webhookId, token, `${manifest.fileId}.manifest.json`, buf, "application/json")).messageId;
  } catch (err) {
    console.error(`[upload] ${manifest.fileId} manifest post failed:`, redact(err instanceof Error ? err.message : String(err), token));
  }

  let result: "saved" | "conflict";
  try {
    result = await saveVaultFile(manifest, {
      ownerId: userId,
      guildId: vault.guildId,
      channelId: vault.channelId,
      webhookId: vault.webhookId,
      manifestMessageId,
      ...(folder ? { folder } : {}),
    });
  } catch (err) {
    console.error("saveVaultFile failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Database error saving manifest" }, { status: 500 });
  }
  if (result === "conflict") return NextResponse.json({ error: ID_IN_USE }, { status: 409 });
  return NextResponse.json({ ok: true, fileId: manifest.fileId });
}
