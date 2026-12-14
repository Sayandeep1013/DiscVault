import type { NextRequest } from "next/server";
import { getAuthContext } from "./auth";
import { botConfigToDiscVaultConfig, getAllBotConfigs } from "./db";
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
