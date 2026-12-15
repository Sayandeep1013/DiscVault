import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, getWebhookToken, listActiveWebhookVaults } from "@/lib/db";

export const dynamic = "force-dynamic";

const webhookUrl = (webhookId: string, token: string) => `https://discord.com/api/webhooks/${webhookId}/${token}`;

// The caller's vault channels: `vault` is the newest (where uploads go when no
// server is named, as the desktop app 0.1.2 expects); `vaults` has one per guild
// where the caller may upload. Only the desktop app gets webhook links, because
// it uploads straight to Discord; they never reach a browser.
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const desktop = ctx.source === "desktop";
  const [vault, active] = await Promise.all([getActiveWebhookVault(ctx.userId), listActiveWebhookVaults(ctx.userId)]);
  const vaults = await Promise.all(
    active.map(async (v) => {
      const out: Record<string, unknown> = {
        guildId: v.guildId,
        channelId: v.channelId,
        webhookId: v.webhookId,
        connectedAt: v.createdAt,
        serverId: v.serverId,
      };
      if (desktop) {
        const token = await getWebhookToken(ctx.userId, v.webhookId);
        if (token) out.webhookUrl = webhookUrl(v.webhookId, token);
      }
      return out;
    })
  );

  if (!vault) {
    return NextResponse.json(
      { vault: null, vaults, hasBotVault: ctx.botConfig !== null, username: ctx.username },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
  const body: Record<string, unknown> = {
    guildId: vault.guildId,
    channelId: vault.channelId,
    webhookId: vault.webhookId,
    connectedAt: vault.createdAt,
  };
  if (desktop) {
    const token = await getWebhookToken(ctx.userId, vault.webhookId);
    if (token) body.webhookUrl = webhookUrl(vault.webhookId, token);
  }
  return NextResponse.json(
    { vault: body, vaults, hasBotVault: ctx.botConfig !== null, username: ctx.username },
    { headers: { "Cache-Control": "no-store" } }
  );
}
