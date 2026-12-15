import { NextRequest, NextResponse } from "next/server";
import {
  CANT_UPLOAD_HERE_MESSAGE, resolveUploadTarget, targetGuildId, uploadGuildId, type WebhookUploadTarget,
} from "@/lib/config-resolver";
import { uploadRefusal } from "@/lib/access";
import { uploadChunk } from "@discvault/discord-adapter";
import { createDiscordClient } from "@discvault/discord-adapter";
import { chunkAttachmentName } from "@discvault/core";
import { FILE_ID } from "@/lib/manifest-check";
import { DiscordBusyError, busyFromRateLimit } from "@/lib/discord-http";
import { VAULT_GONE_MESSAGE, busyMessage } from "@/lib/messages";
import { PIECE_SIZE, TOO_BIG_MESSAGE, WEBHOOK_MAX_PIECES, WEBHOOK_UPLOAD_LIMIT } from "@/lib/upload-limits";
import { WebhookError, postWebhookFile, redact } from "@/lib/webhook";

export const dynamic = "force-dynamic";

const PIECE_TOO_BIG = `A piece can be at most ${PIECE_SIZE} bytes`;

export async function POST(req: NextRequest) {
  // x-guild-id: the server the person picked; without it, as before
  const guildId = uploadGuildId(req.headers.get("x-guild-id") ?? undefined);
  if (guildId === null) return NextResponse.json({ error: "Invalid x-guild-id" }, { status: 400 });
  const target = await resolveUploadTarget(req, guildId);
  if (!target) return NextResponse.json({ error: "Not configured" }, { status: 401 });
  // Removed from that server, or left it: no more uploads there (D7)
  const refused = await uploadRefusal(target.userId, targetGuildId(target));
  if (refused) return NextResponse.json({ error: refused }, { status: 403 });
  if (target.kind === "none") return NextResponse.json({ error: CANT_UPLOAD_HERE_MESSAGE }, { status: 409 });

  const fileId = req.headers.get("x-file-id");
  const chunkIndexStr = req.headers.get("x-chunk-index");

  if (!fileId || chunkIndexStr === null) {
    return NextResponse.json({ error: "Missing x-file-id or x-chunk-index headers" }, { status: 400 });
  }

  // No piece is bigger than PIECE_SIZE: refuse a bigger body before reading it
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > PIECE_SIZE) {
    return NextResponse.json({ error: PIECE_TOO_BIG }, { status: 413 });
  }

  const chunkIndex = parseInt(chunkIndexStr, 10);
  const attachmentName = chunkAttachmentName(fileId, chunkIndex);

  if (target.kind === "webhook") return webhookPiece(req, target, fileId, chunkIndex, attachmentName);

  const { config } = target;
  const channelCount = config.vaultChannelIds.length;
  const channelId = config.vaultChannelIds[chunkIndex % channelCount]!;

  const data = Buffer.from(await req.arrayBuffer());
  if (data.length > PIECE_SIZE) return NextResponse.json({ error: PIECE_TOO_BIG }, { status: 413 });
  const rest = createDiscordClient({ botToken: config.botToken });

  try {
    const result = await uploadChunk(rest, channelId, attachmentName, data);
    return NextResponse.json({
      messageId: result.messageId,
      channelId: result.channelId,
      guildId: config.guildId,
      attachmentId: result.attachmentId,
    });
  } catch (err) {
    console.error(`Chunk ${chunkIndex} upload failed:`, err);
    const busy = busyFromRateLimit(err); // Discord told the bot to wait longer than a request may
    if (busy) {
      return NextResponse.json({ error: busyMessage(busy.waitMinutes ? String(busy.waitMinutes) : null) }, { status: 503 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Discord upload failed" },
      { status: 500 }
    );
  }
}

// A piece for a webhook vault: relayed by this server through the vault's
// webhook, silently (flags 4096). Capped at 100 MB per file.
async function webhookPiece(
  req: NextRequest,
  target: WebhookUploadTarget,
  fileId: string,
  chunkIndex: number,
  attachmentName: string
): Promise<NextResponse> {
  const size = Number(req.headers.get("x-file-size"));
  if (!Number.isSafeInteger(size) || size < 0) {
    return NextResponse.json({ error: "Missing x-file-size header" }, { status: 400 });
  }
  if (size > WEBHOOK_UPLOAD_LIMIT) return NextResponse.json({ error: TOO_BIG_MESSAGE }, { status: 413 });
  if (!FILE_ID.test(fileId)) return NextResponse.json({ error: "Invalid x-file-id" }, { status: 400 });
  const pieces = Math.max(1, Math.ceil(size / PIECE_SIZE));
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= pieces || chunkIndex >= WEBHOOK_MAX_PIECES) {
    return NextResponse.json({ error: "x-chunk-index is not a piece of this file" }, { status: 400 });
  }

  const data = Buffer.from(await req.arrayBuffer());
  const expected = chunkIndex < pieces - 1 ? PIECE_SIZE : size - PIECE_SIZE * (pieces - 1);
  if (data.length !== expected) {
    return NextResponse.json({ error: `Piece ${chunkIndex} should be ${expected} bytes, got ${data.length}` }, { status: 400 });
  }

  const { vault, token } = target;
  try {
    const posted = await postWebhookFile(vault.webhookId, token, attachmentName, data);
    return NextResponse.json({
      messageId: posted.messageId,
      channelId: vault.channelId,
      guildId: vault.guildId,
      attachmentId: posted.attachmentId,
    });
  } catch (err) {
    console.error(`[upload] ${fileId} piece ${chunkIndex} failed:`, redact(err instanceof Error ? err.message : String(err), token));
    if (err instanceof DiscordBusyError) {
      return NextResponse.json({ error: busyMessage(err.waitMinutes ? String(err.waitMinutes) : null) }, { status: 503 });
    }
    if (err instanceof WebhookError && err.isGone) {
      return NextResponse.json({ error: VAULT_GONE_MESSAGE }, { status: 409 });
    }
    return NextResponse.json({ error: "Discord didn't take this piece. Try the upload again." }, { status: 502 });
  }
}
