import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { claimInviteUse, getInvitePreview, getMembership, getServer, joinSpace } from "@/lib/db";
import { INVITE_INVALID_MESSAGE, REMOVED_MESSAGE, inviteHash } from "@/lib/server-invites";

export const dynamic = "force-dynamic";

// Join a server through an invite. Already a member: 200, and the invite's use
// is not counted. Removed from it: 403. Joining needs no vault or webhook (D4).
export async function POST(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const hash = inviteHash(code);
  const preview = hash ? await getInvitePreview(hash) : null;
  if (!hash || !preview) return NextResponse.json({ error: INVITE_INVALID_MESSAGE }, { status: 404 });

  const before = await getMembership(preview.spaceId, ctx.userId);
  if (before?.status === "removed") return NextResponse.json({ error: REMOVED_MESSAGE }, { status: 403 });
  if (before?.status !== "active") {
    // Count the use first (atomically, so max uses holds), then join
    const spaceId = await claimInviteUse(hash);
    if (!spaceId) return NextResponse.json({ error: INVITE_INVALID_MESSAGE }, { status: 404 });
    if (!(await joinSpace(spaceId, ctx.userId))) {
      const now = await getMembership(spaceId, ctx.userId);
      if (now?.status !== "active") return NextResponse.json({ error: REMOVED_MESSAGE }, { status: 403 });
    }
    console.log(`[servers] ${spaceId}: ${ctx.userId} joined by invite`);
  }
  return NextResponse.json({ server: await getServer(ctx.userId, preview.spaceId) });
}
