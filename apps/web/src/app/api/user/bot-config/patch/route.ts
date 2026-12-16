import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { saveBotConfig, getBotConfig, getDecryptedBotToken, getAllBotConfigs } from "@/lib/db";
import { createDiscordClient } from "@discvault/discord-adapter";
import { Routes } from "discord-api-types/v10";

export const dynamic = "force-dynamic";

// Updates channel IDs only — bot token stays encrypted in DB, no need to re-enter it
export async function POST(req: NextRequest) {
  const ctx = await requireAuth(req).catch(() => null);
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json() as Record<string, unknown>;
  const { vaultChannelIds, manifestChannelId, guildId, originalGuildId } = body;

  if (
    !Array.isArray(vaultChannelIds) || vaultChannelIds.length === 0 ||
    typeof manifestChannelId !== "string" || !manifestChannelId.trim()
  ) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }

  // The server being edited: `originalGuildId` when the form changed the server ID, else `guildId`.
  // Its own config and bot token, not the first one this user has (two servers can be on two bots).
  // Without either (older clients), the first config, as before.
  const which = [originalGuildId, guildId].find((g): g is string => typeof g === "string" && g.trim() !== "")?.trim();
  const existing = which
    ? (await getAllBotConfigs(ctx.userId)).find((c) => c.guildId === which) ?? null
    : await getBotConfig(ctx.userId);
  if (!existing) return NextResponse.json({ error: "No bot config found. Complete setup first." }, { status: 404 });

  const botToken = await getDecryptedBotToken(ctx.userId, existing.guildId);
  if (!botToken) return NextResponse.json({ error: "Could not decrypt bot token" }, { status: 500 });

  const rest = createDiscordClient({ botToken });

  // Validate manifest channel (read access)
  try {
    await rest.get(Routes.channel(manifestChannelId));
    await rest.get(Routes.channelMessages(manifestChannelId), {
      query: new URLSearchParams({ limit: "1" }),
    });
  } catch (err: unknown) {
    const status = (err as Record<string, unknown>)["status"];
    if (status === 404) return NextResponse.json({ error: `Manifest channel ${manifestChannelId} not found.` }, { status: 400 });
    if (status === 403) return NextResponse.json({ error: `Bot cannot read manifest channel ${manifestChannelId}. Check Read Message History permission.` }, { status: 400 });
    return NextResponse.json({ error: String(err) }, { status: 400 });
  }

  // Validate vault channels (write access)
  for (const chId of vaultChannelIds as string[]) {
    try {
      await rest.get(Routes.channel(chId));
    } catch {
      return NextResponse.json({ error: `Vault channel ${chId} not found or inaccessible.` }, { status: 400 });
    }
  }

  // Re-encrypt token (same token, just re-saving with new channels)
  const { encryptToken } = await import("@/lib/crypto");
  const encrypted = encryptToken(botToken);
  // Fetch updated guild name
  let guildName = existing.guildName;
  const resolvedGuildId = typeof guildId === "string" && guildId.trim() ? guildId.trim() : existing.guildId;
  try {
    const restCheck = createDiscordClient({ botToken });
    const guild = await restCheck.get(Routes.guild(resolvedGuildId)) as { name: string };
    guildName = guild.name;
  } catch { /* keep existing name if guild fetch fails */ }

  await saveBotConfig(
    ctx.userId,
    encrypted,
    resolvedGuildId,
    vaultChannelIds as string[],
    manifestChannelId,
    guildName,
    existing.botUsername
  );

  return NextResponse.json({ ok: true });
}
