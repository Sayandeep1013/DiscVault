import { NextRequest, NextResponse } from "next/server";
import { resolveConfig } from "@/lib/config-resolver";
import { createDiscordClient } from "@discvault/discord-adapter";
import { chunkAttachmentName } from "@discvault/core";

export const dynamic = "force-dynamic";

// Direct upload, step 1: ask Discord for a one-time upload URL so the browser
// can send the chunk bytes to Discord's storage itself (not through this server).
export async function POST(req: NextRequest) {
  const resolved = await resolveConfig(req);
  if (!resolved) return NextResponse.json({ error: "Not configured" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as { fileId?: string; chunkIndex?: number; size?: number };
  if (typeof body.fileId !== "string" || typeof body.chunkIndex !== "number" || typeof body.size !== "number") {
    return NextResponse.json({ error: "Missing fileId, chunkIndex or size" }, { status: 400 });
  }

  const { config } = resolved;
  const channelId = config.vaultChannelIds[body.chunkIndex % config.vaultChannelIds.length]!;
  const filename = chunkAttachmentName(body.fileId, body.chunkIndex);
  const rest = createDiscordClient({ botToken: config.botToken });

  try {
    const res = (await rest.post(`/channels/${channelId}/attachments`, {
      body: { files: [{ id: "0", filename, file_size: body.size }] },
    })) as { attachments: Array<{ upload_url: string; upload_filename: string }> };
    const slot = res.attachments[0];
    if (!slot) throw new Error("Discord returned no upload slot");
    return NextResponse.json({
      uploadUrl: slot.upload_url,
      uploadFilename: slot.upload_filename,
      filename,
      channelId,
      guildId: config.guildId,
    });
  } catch (err) {
    console.error("[upload/slot] failed:", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
