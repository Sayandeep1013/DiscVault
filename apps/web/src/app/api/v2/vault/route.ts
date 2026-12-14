import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, getWebhookToken } from "@/lib/db";

export const dynamic = "force-dynamic";

// The caller's active vault channel. Only the desktop app gets the webhook link,
// because it uploads straight to Discord; it never reaches a browser.
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const vault = await getActiveWebhookVault(ctx.userId);
  if (!vault) {
    return NextResponse.json({ vault: null, hasBotVault: ctx.botConfig !== null, username: ctx.username });
  }
  const body: Record<string, unknown> = {
    guildId: vault.guildId,
    channelId: vault.channelId,
    webhookId: vault.webhookId,
    connectedAt: vault.createdAt,
  };
  if (ctx.source === "desktop") {
    const token = await getWebhookToken(ctx.userId, vault.webhookId);
    if (token) body.webhookUrl = `https://discord.com/api/webhooks/${vault.webhookId}/${token}`;
  }
  return NextResponse.json(
    { vault: body, hasBotVault: ctx.botConfig !== null, username: ctx.username },
    { headers: { "Cache-Control": "no-store" } }
  );
}
