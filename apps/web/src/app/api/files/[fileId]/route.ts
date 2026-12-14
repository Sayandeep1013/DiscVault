import { NextRequest, NextResponse, after } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { botConfigToDiscVaultConfig, getAllBotConfigs, getFileRow, markFileDeleted } from "@/lib/db";
import { createDiscordClient } from "@discvault/discord-adapter";
import { Routes } from "discord-api-types/v10";
import pLimit from "p-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Deletes a file the user owns: hidden from every library at once, then its
// chunk and manifest messages are removed from Discord in the background.
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ fileId: string }> }
) {
  const { fileId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const row = await getFileRow(fileId);
  if (!row || row.deleted) return NextResponse.json({ error: "File not found" }, { status: 404 });
  if (row.ownerId !== ctx.userId) {
    return NextResponse.json({ error: "Only the person who uploaded this file can delete it." }, { status: 403 });
  }

  const cfg = (await getAllBotConfigs(ctx.userId)).find((c) => c.guildId === row.guildId);
  if (!cfg) return NextResponse.json({ error: "That file's server is no longer connected." }, { status: 409 });
  const { botToken } = await botConfigToDiscVaultConfig(cfg);

  await markFileDeleted(fileId);

  const targets = row.manifest.chunks.map((c) => ({ channelId: c.discordChannelId, messageId: c.discordMessageId }));
  if (row.manifestChannelId && row.manifestMessageId) {
    targets.push({ channelId: row.manifestChannelId, messageId: row.manifestMessageId });
  }
  // after(): runs once the response is sent, and is kept alive on serverless hosts too
  after(() => deleteMessages(createDiscordClient({ botToken }), fileId, targets));

  return NextResponse.json({ ok: true, messages: targets.length });
}

async function deleteMessages(
  rest: ReturnType<typeof createDiscordClient>,
  fileId: string,
  targets: Array<{ channelId: string; messageId: string }>
): Promise<void> {
  const limit = pLimit(3); // the REST client queues around Discord's rate limits
  let failed = 0;
  let forbidden = 0;
  await Promise.all(
    targets.map((t) =>
      limit(async () => {
        try {
          await rest.delete(Routes.channelMessage(t.channelId, t.messageId));
        } catch (err) {
          const code = (err as { code?: number }).code;
          if (code === 10008) return; // already gone
          failed++;
          if ((err as { status?: number }).status === 403) forbidden++; // posted by another bot
        }
      })
    )
  );
  console.log(
    `[delete] ${fileId}: ${targets.length - failed}/${targets.length} Discord messages removed` +
      (forbidden ? ` (${forbidden} posted by another bot: needs Manage Messages)` : "")
  );
}
