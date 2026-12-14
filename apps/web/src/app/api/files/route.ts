import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getAllBotConfigs, listFilesForUser, userHasAnyVault } from "@/lib/db";
import { syncServer } from "@/lib/vault-sync";

export const dynamic = "force-dynamic";

// The library, read from the DB: files in every server where the user has a bot
// or a webhook vault. A bot server that has never been synced is imported from
// Discord first (one time), so existing files show up. Webhook vaults can't list
// a channel, so their files are only ever known from the DB.
export async function GET(req: NextRequest) {
  let ctx;
  try {
    ctx = await getAuthContext(req);
  } catch (err) {
    console.error("[files] getAuthContext failed:", err);
    return NextResponse.json({ error: "Database temporarily unavailable. Try again in a moment.", files: [] }, { status: 503 });
  }
  if (!ctx) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const configs = await getAllBotConfigs(ctx.userId);
  if (configs.length === 0 && !(await userHasAnyVault(ctx.userId))) {
    return NextResponse.json({ error: "Not configured — complete setup first." }, { status: 404 });
  }

  for (const cfg of configs.filter((c) => !c.lastSyncedAt)) {
    try {
      await syncServer(ctx.userId, cfg);
    } catch (err) {
      console.error(`[files] first sync of ${cfg.guildName || cfg.guildId} failed:`, err);
    }
  }

  const files = await listFilesForUser(ctx.userId);
  return NextResponse.json({ files, servers: configs.length });
}
