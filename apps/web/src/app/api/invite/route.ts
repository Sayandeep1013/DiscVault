import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getAllBotConfigs } from "@/lib/db";
import { encodeInvite } from "@/lib/invite";

export const dynamic = "force-dynamic";

// Invite code for one of the signed-in user's servers (?guildId=..., default: first).
// Carries channel IDs only, never the bot token.
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const configs = await getAllBotConfigs(ctx.userId);
  const guildId = req.nextUrl.searchParams.get("guildId");
  const cfg = guildId ? configs.find((c) => c.guildId === guildId) : configs[0];
  if (!cfg) return NextResponse.json({ error: "Not configured" }, { status: 404 });

  return NextResponse.json({ code: encodeInvite(cfg) });
}
