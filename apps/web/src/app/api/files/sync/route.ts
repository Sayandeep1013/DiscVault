import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getAllBotConfigs } from "@/lib/db";
import { syncServer, type SyncResult } from "@/lib/vault-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

// "Refresh from Discord": re-imports manifests from all of the user's servers.
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const total: SyncResult = { messagesScanned: 0, manifestsFound: 0, repaired: 0, errors: 0 };
  for (const cfg of await getAllBotConfigs(ctx.userId)) {
    try {
      const r = await syncServer(ctx.userId, cfg);
      total.messagesScanned += r.messagesScanned;
      total.manifestsFound += r.manifestsFound;
      total.repaired += r.repaired;
      total.errors += r.errors;
    } catch (err) {
      console.error(`[sync] ${cfg.guildName || cfg.guildId} failed:`, err);
      total.errors++;
    }
  }
  return NextResponse.json(total);
}
