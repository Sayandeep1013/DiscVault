import type { NextRequest } from "next/server";
import { getAuthContext } from "./auth";
import { botConfigToDiscVaultConfig, getActiveWebhookVault, getAllBotConfigs, getWebhookToken, type WebhookVault } from "./db";
import type { DiscVaultConfig } from "./config";

export interface ResolvedConfig {
  config: DiscVaultConfig;
  userId: string;
  username: string;
}

// Resolves the signed-in user's Discord config. With a guildId, picks that
// server; otherwise the user's first (primary) server. Returns null when the
// request is not signed in or the user has no matching server.
export async function resolveConfig(
  req: NextRequest,
  guildId?: string
): Promise<ResolvedConfig | null> {
  const ctx = await getAuthContext(req);
  if (!ctx?.botConfig) return null;

  let botConfig = ctx.botConfig;
  if (guildId && botConfig.guildId !== guildId) {
    const match = (await getAllBotConfigs(ctx.userId)).find((c) => c.guildId === guildId);
    if (!match) return null;
    botConfig = match;
  }

  try {
    const config = await botConfigToDiscVaultConfig(botConfig);
    return { config, userId: ctx.userId, username: ctx.username };
  } catch {
    return null; // token decryption failed
  }
}

/**
 * Where a website upload goes. A bot server when the user has one (no size cap,
 * as before); otherwise their webhook vault, relayed by this server. The
 * webhook token stays on the server: it is never sent to the browser.
 */
export type WebhookUploadTarget = { kind: "webhook"; vault: WebhookVault; token: string; userId: string };
export type UploadTarget = { kind: "bot"; config: DiscVaultConfig; userId: string } | WebhookUploadTarget;

/** Which upload path a user's website uploads take, from what they have. */
export function uploadKind(hasBot: boolean, hasWebhookVault: boolean): "bot" | "webhook" | null {
  return hasBot ? "bot" : hasWebhookVault ? "webhook" : null;
}

export async function resolveUploadTarget(req: NextRequest): Promise<UploadTarget | null> {
  const ctx = await getAuthContext(req);
  if (!ctx) return null;
  if (ctx.botConfig) {
    try {
      return { kind: "bot", config: await botConfigToDiscVaultConfig(ctx.botConfig), userId: ctx.userId };
    } catch {
      return null; // token decryption failed
    }
  }
  const vault = await getActiveWebhookVault(ctx.userId);
  if (!vault) return null;
  const token = await getWebhookToken(ctx.userId, vault.webhookId);
  return token ? { kind: "webhook", vault, token, userId: ctx.userId } : null;
}
