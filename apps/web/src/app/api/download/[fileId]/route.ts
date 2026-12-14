import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getAllBotConfigs, getFileRow, botConfigToDiscVaultConfig, userHasGuild, type FileRow } from "@/lib/db";
import { PieceError, pieceUrl, reach, type Message, type Reach } from "@/lib/file-pieces";
import { DiscordBusyError } from "@/lib/discord-http";
import { busyMessage } from "@/lib/messages";
import { redact } from "@/lib/webhook";
import { createDiscordClient } from "@discvault/discord-adapter";
import { parseManifest, hashBuffer } from "@discvault/core";
import type { ChunkMeta, Manifest } from "@discvault/core";
import { Routes } from "discord-api-types/v10";

export const dynamic = "force-dynamic";
// No body size limit needed for download, but remove timeout for large files
export const maxDuration = 300;

async function findManifest(
  rest: ReturnType<typeof createDiscordClient>,
  manifestChannelId: string,
  fileId: string
): Promise<Manifest | null> {
  let before: string | undefined;
  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams({ limit: "100" });
    if (before) params.set("before", before);

    const messages = (await rest.get(Routes.channelMessages(manifestChannelId), {
      query: params,
    })) as Array<{ id: string; attachments: Array<{ url: string; filename: string }> }>;

    if (messages.length === 0) break;

    for (const msg of messages) {
      for (const att of msg.attachments) {
        if (att.filename === `${fileId}.manifest.json`) {
          const res = await fetch(att.url);
          if (!res.ok) continue;
          return parseManifest(await res.json());
        }
      }
    }
    before = messages[messages.length - 1]?.id;
  }
  return null;
}

/** The file's DB row when this user may fetch it: the library's access rule. */
async function accessibleRow(fileId: string, userId: string): Promise<FileRow | null> {
  const row = await getFileRow(fileId);
  if (!row || row.deleted) return null;
  if (row.ownerId === userId) return row;
  return row.guildId !== null && (await userHasGuild(userId, row.guildId)) ? row : null;
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ fileId: string }> }
) {
  const { fileId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // 1. The file from the DB (fast), fetched through whoever posted it: the
  //    webhook of one of the owner's vault channels, or a bot in its server.
  let manifest: Manifest | null = null;
  let via: Reach | null = null;
  try {
    const row = await accessibleRow(fileId, ctx.userId);
    if (row) {
      try {
        via = await reach(row, ctx.userId);
        manifest = parseManifest(row.manifest);
      } catch (err) {
        // A webhook file can only come through its webhook; say why it can't.
        if (row.webhookId && err instanceof PieceError) {
          return NextResponse.json({ error: err.message }, { status: err.status });
        }
        console.error(`[download] ${fileId}:`, redact(err instanceof Error ? err.message : String(err)));
      }
    }
  } catch (err) {
    console.error(`[download] DB lookup failed for ${fileId}:`, redact(err instanceof Error ? err.message : String(err)));
  }

  // 2. Fallback: scan each bot server's manifests channel on Discord.
  if (!manifest || !via) {
    for (const cfg of await getAllBotConfigs(ctx.userId)) {
      try {
        const { botToken } = await botConfigToDiscVaultConfig(cfg);
        const rest = createDiscordClient({ botToken });
        const found = await findManifest(rest, cfg.manifestChannelId, fileId);
        if (found) {
          manifest = found;
          via = {
            get: async (channelId, messageId) => (await rest.get(Routes.channelMessage(channelId, messageId))) as Message,
            del: async () => {},
          };
          break;
        }
      } catch (err) {
        console.error(`[download] manifest scan failed on ${cfg.guildName || cfg.guildId}:`, err);
      }
    }
  }

  if (!manifest || !via) {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }

  const m = manifest;
  const r = via;
  const chunks = m.chunks as ChunkMeta[];

  // Reach the first piece before answering, so a refusal (Discord busy, the
  // webhook gone) is a message, not a download that breaks off. `?check=1`
  // stops here: the library asks first, then starts the real download.
  let firstUrl: string | null = null;
  if (chunks.length > 0) {
    try {
      firstUrl = await pieceUrl(r, chunks[0]!);
    } catch (err) {
      return pieceFailure(fileId, err);
    }
  }
  if (req.nextUrl.searchParams.has("check")) return NextResponse.json({ ok: true });

  // Stream chunks one by one directly to the browser.
  // This keeps server RAM usage at ~1 chunk (9 MB) at a time regardless of file size.
  // The browser receives data progressively and streams it to disk via native download manager.
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (const [i, chunk] of chunks.entries()) {
          // A fresh link right before use: links expire (the first was just fetched)
          const url = i === 0 && firstUrl ? firstUrl : await pieceUrl(r, chunk);
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status} fetching chunk ${chunk.index}`);

          const data = Buffer.from(await res.arrayBuffer());

          // Verify chunk integrity
          if (chunk.chunkSha256) {
            const actual = hashBuffer(data);
            if (actual !== chunk.chunkSha256) {
              throw new Error(`SHA-256 mismatch on chunk ${chunk.index}`);
            }
          }

          controller.enqueue(data);
        }
        controller.close();
      } catch (err) {
        const message = redact(err instanceof Error ? err.message : String(err));
        console.error(`[download] ${fileId} stopped:`, message);
        controller.error(new Error(message));
      }
    },
  });

  // RFC 5987 filename encoding — works for any Unicode filename in Chrome, Firefox, Safari
  const encoded = encodeURIComponent(m.originalFilename);
  const ascii = m.originalFilename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\/]/g, "_");

  return new Response(stream, {
    headers: {
      "Content-Type": m.mimeType || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
      "Content-Length": String(m.size),
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}

/** The answer when a file's pieces can't be reached on Discord right now. */
function pieceFailure(fileId: string, err: unknown): NextResponse {
  if (err instanceof DiscordBusyError) {
    return NextResponse.json({ error: busyMessage(err.waitMinutes === null ? null : String(err.waitMinutes)) }, { status: 503 });
  }
  if (err instanceof PieceError) return NextResponse.json({ error: err.message }, { status: err.status });
  console.error(`[download] ${fileId}: first piece unreachable:`, redact(err instanceof Error ? err.message : String(err)));
  return NextResponse.json({ error: "Couldn't reach this file's pieces on Discord. Try again." }, { status: 502 });
}
