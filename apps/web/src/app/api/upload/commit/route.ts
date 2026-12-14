import { NextRequest, NextResponse } from "next/server";
import { resolveConfig } from "@/lib/config-resolver";
import { createDiscordClient } from "@discvault/discord-adapter";
import { Routes } from "discord-api-types/v10";

export const dynamic = "force-dynamic";

// Direct upload, step 2: the browser has PUT the bytes to Discord's storage;
// post the message that attaches them to the vault channel.
export async function POST(req: NextRequest) {
  const resolved = await resolveConfig(req);
  if (!resolved) return NextResponse.json({ error: "Not configured" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as { channelId?: string; filename?: string; uploadFilename?: string };
  const { config } = resolved;
  if (!body.channelId || !body.filename || !body.uploadFilename || !config.vaultChannelIds.includes(body.channelId)) {
    return NextResponse.json({ error: "Missing or invalid channelId, filename or uploadFilename" }, { status: 400 });
  }

  const rest = createDiscordClient({ botToken: config.botToken });
  try {
    const msg = (await rest.post(Routes.channelMessages(body.channelId), {
      body: { attachments: [{ id: "0", filename: body.filename, uploaded_filename: body.uploadFilename }] },
    })) as { id: string; attachments: Array<{ size: number }> };
    return NextResponse.json({
      messageId: msg.id,
      channelId: body.channelId,
      guildId: config.guildId,
      size: msg.attachments[0]?.size ?? null,
    });
  } catch (err) {
    console.error("[upload/commit] failed:", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
