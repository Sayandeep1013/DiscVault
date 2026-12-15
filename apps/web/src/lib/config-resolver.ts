import type { NextRequest } from "next/server";
import { getAuthContext } from "./auth";
import {
  botConfigToDiscVaultConfig, getActiveWebhookVault, getAllBotConfigs, getWebhookToken, listActiveWebhookVaults, type WebhookVault,
} from "./db";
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
 * Where a website upload goes. With a guildId (the server the person picked):
 * their active webhook vault in that guild, else their bot there. Without one
 * (the CLI, older pages): a bot server when the user has one (no size cap, as
 * before), otherwise their newest webhook vault. Webhook uploads are relayed by
 * this server; the token is never sent to the browser.
 */
export type WebhookUploadTarget = { kind: "webhook"; vault: WebhookVault; token: string; userId: string };
export type UploadTarget = { kind: "bot"; config: DiscVaultConfig; userId: string } | WebhookUploadTarget;
/** A guildId was asked for, and the user has neither a vault nor a bot there. */
export type NoUploadTarget = { kind: "none"; guildId: string; userId: string };

export const CANT_UPLOAD_HERE_MESSAGE = "You can't upload into this server";

/** The guildId a website upload names (x-guild-id, or guildId in the body): undefined when none, null when malformed. */
export function uploadGuildId(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "string" && /^\d{1,25}$/.test(value) ? value : null;
}

/** The guild an upload goes into (for the D7 membership check). */
export function targetGuildId(t: UploadTarget | NoUploadTarget): string {
  return t.kind === "bot" ? t.config.guildId : t.kind === "webhook" ? t.vault.guildId : t.guildId;
}

/** Which upload path a user's website uploads take, from what they have. */
export function uploadKind(hasBot: boolean, hasWebhookVault: boolean): "bot" | "webhook" | null {
  return hasBot ? "bot" : hasWebhookVault ? "webhook" : null;
}

export async function resolveUploadTarget(req: NextRequest, guildId?: string): Promise<UploadTarget | NoUploadTarget | null> {
  const ctx = await getAuthContext(req);
  if (!ctx) return null;
  if (guildId !== undefined) {
    const vault = (await listActiveWebhookVaults(ctx.userId)).find((v) => v.guildId === guildId);
    const token = vault ? await getWebhookToken(ctx.userId, vault.webhookId) : null;
    if (vault && token) return { kind: "webhook", vault, token, userId: ctx.userId };
    const bot = (await getAllBotConfigs(ctx.userId)).find((c) => c.guildId === guildId);
    if (bot) {
      try {
        return { kind: "bot", config: await botConfigToDiscVaultConfig(bot), userId: ctx.userId };
      } catch {
        return null; // token decryption failed
      }
    }
    return { kind: "none", guildId, userId: ctx.userId };
  }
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
