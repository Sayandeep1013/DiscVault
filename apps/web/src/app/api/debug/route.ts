import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, getBotConfig, getDecryptedBotToken, getWebhookToken } from "@/lib/db";
import { discordFetch } from "@/lib/discord-http";
import { redact } from "@/lib/webhook";
import { createDiscordClient } from "@discvault/discord-adapter";
import { Routes } from "discord-api-types/v10";

export const dynamic = "force-dynamic";

// What the signed-in user's vaults look like from the server, for diagnosing
// setup problems. Never shows a bot token, a webhook token or a webhook link:
// every value goes through redact() with the secrets read here before it is sent.
export async function GET(req: NextRequest) {
  const result: Record<string, unknown> = {};
  const secrets: string[] = [];

  // 1. Auth check
  let ctx: Awaited<ReturnType<typeof getAuthContext>> = null;
  try {
    ctx = await getAuthContext(req);
    result["auth"] = ctx
      ? { ok: true, userId: ctx.userId, username: ctx.username, hasBotConfig: ctx.botConfig !== null }
      : { ok: false, reason: "No valid session cookie" };
  } catch (err) {
    result["auth"] = { ok: false, error: String(err) };
  }

  // 2. Bot config check
  let botToken: string | null = null;
  let manifestChannelId: string | null = null;
  try {
    if (ctx) {
      const cfg = await getBotConfig(ctx.userId);
      if (cfg) {
        manifestChannelId = cfg.manifestChannelId;
        botToken = await getDecryptedBotToken(ctx.userId);
        if (botToken) secrets.push(botToken);
        result["botConfig"] = {
          ok: true,
          guildId: cfg.guildId,
          vaultChannels: cfg.vaultChannelIds.length,
          manifestChannelId: cfg.manifestChannelId,
          tokenDecrypted: !!botToken,
        };
      } else {
        result["botConfig"] = { ok: false, reason: "No bot config saved for this user" };
      }
    } else {
      result["botConfig"] = { ok: false, reason: "Not authenticated" };
    }
  } catch (err) {
    result["botConfig"] = { ok: false, error: String(err) };
  }

  // 3. Webhook vault (the channel picked on Discord's screen): ids only
  try {
    if (ctx) {
      const vault = await getActiveWebhookVault(ctx.userId);
      if (vault) {
        const token = await getWebhookToken(ctx.userId, vault.webhookId);
        if (token) secrets.push(token);
        const info: Record<string, unknown> = {
          ok: true,
          webhookId: vault.webhookId,
          guildId: vault.guildId,
          channelId: vault.channelId,
          tokenDecrypted: !!token,
        };
        if (token) {
          // Discord's answer includes the token and link: keep only what helps
          const res = await discordFetch(`/api/v10/webhooks/${vault.webhookId}/${token}`);
          const body = (await res.json().catch(() => ({}))) as { name?: string; channel_id?: string; code?: number; message?: string };
          info["discord"] = res.ok
            ? { ok: true, name: body.name ?? null, channelId: body.channel_id ?? null }
            : { ok: false, status: res.status, code: body.code ?? null, message: body.message ?? null };
        }
        result["webhookVault"] = info;
      } else {
        result["webhookVault"] = { ok: false, reason: "No vault channel picked for this user" };
      }
    } else {
      result["webhookVault"] = { ok: false, reason: "Not authenticated" };
    }
  } catch (err) {
    result["webhookVault"] = { ok: false, error: String(err) };
  }

  // 4. Discord bot connection
  if (botToken) {
    try {
      const rest = createDiscordClient({ botToken });
      const me = await rest.get(Routes.user("@me")) as { username: string; id: string };
      result["discordBot"] = { ok: true, username: me.username, id: me.id };
    } catch (err) {
      const rl = err as { retryAfter?: number; global?: boolean; scope?: string };
      result["discordBot"] = {
        ok: false,
        error: String(err),
        ...(rl.retryAfter !== undefined
          ? { rateLimit: { retryAfterSec: Math.round(rl.retryAfter / 1000), global: rl.global, scope: rl.scope } }
          : {}),
      };
    }
  } else {
    result["discordBot"] = { ok: false, reason: "No bot token available" };
  }

  // 5. Manifests channel access
  if (botToken && manifestChannelId) {
    try {
      const rest = createDiscordClient({ botToken });
      const ch = await rest.get(Routes.channel(manifestChannelId)) as { name: string };
      result["manifestChannel"] = { ok: true, name: ch.name, canView: true };

      // Try reading messages
      try {
        const msgs = await rest.get(Routes.channelMessages(manifestChannelId), {
          query: new URLSearchParams({ limit: "10" }),
        }) as Array<{ id: string; attachments: Array<{ filename: string }> }>;

        const manifests = msgs.flatMap(m => m.attachments.filter(a => a.filename.endsWith(".manifest.json")));
        result["manifestChannel"] = {
          ...result["manifestChannel"] as object,
          canReadHistory: true,
          recentMessages: msgs.length,
          manifestFilesFound: manifests.length,
          manifestNames: manifests.slice(0, 5).map(a => a.filename),
        };
      } catch (err) {
        result["manifestChannel"] = {
          ...result["manifestChannel"] as object,
          canReadHistory: false,
          readError: String(err),
          fix: "Bot is missing Read Message History on the manifests channel",
        };
      }
    } catch (err) {
      result["manifestChannel"] = {
        ok: false,
        error: String(err),
        fix: "Bot cannot access the manifests channel — check permissions",
      };
    }
  }

  // Last guard: no secret, and no webhook link with its token, leaves this route.
  const body = redact(JSON.stringify(result), ...secrets);
  return new NextResponse(body, { status: 200, headers: { "Content-Type": "application/json" } });
}
