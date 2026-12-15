import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, memberSpaceIds } from "@/lib/db";
import { avatarUrl } from "@/lib/discord-oauth";
import { uploadKind } from "@/lib/config-resolver";
import { WEBHOOK_UPLOAD_LIMIT } from "@/lib/upload-limits";

export const dynamic = "force-dynamic";

// Who is signed in and where their files live. hasBotConfig: a bot server
// (web setup); vault: the channel picked on Discord's screen (webhook vault).
// hasServers: a member of at least one server (they may only download, D4).
// uploadLimitBytes: the biggest file the website takes (null: no limit), so the
// upload window can refuse too-big files before sending anything.
// The webhook's link and token are never part of this answer.
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ authenticated: false }, { status: 401 });

  const [vault, spaces] = await Promise.all([getActiveWebhookVault(ctx.userId), memberSpaceIds(ctx.userId)]);
  const uploads = uploadKind(ctx.botConfig !== null, vault !== null);
  return NextResponse.json({
    authenticated: true,
    userId: ctx.userId,
    username: ctx.username,
    avatarUrl: avatarUrl(ctx.userId, null), // simplified — avatar stored separately if needed
    hasBotConfig: ctx.botConfig !== null,
    hasWebhookVault: vault !== null,
    hasVault: ctx.botConfig !== null || vault !== null,
    hasServers: spaces.length > 0,
    vault: vault ? { kind: "webhook", guildId: vault.guildId, channelId: vault.channelId } : null,
    uploadLimitBytes: uploads === "webhook" ? WEBHOOK_UPLOAD_LIMIT : null,
  });
}
