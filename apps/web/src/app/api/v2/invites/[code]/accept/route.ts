import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { acceptInvite, getInvitePreview, getMembership, getServer } from "@/lib/db";
import { INVITE_INVALID_MESSAGE, REMOVED_MESSAGE, inviteHash } from "@/lib/server-invites";

export const dynamic = "force-dynamic";

// Join a server through an invite. The join and the use are one statement: a
// use is counted only when the membership actually changes. Already a member:
// 200, nothing counted. Removed from it: 403, nothing counted. Joining needs no
// vault or webhook (D4).
export async function POST(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const hash = inviteHash(code);
  const preview = hash ? await getInvitePreview(hash) : null;
  if (!hash || !preview) return NextResponse.json({ error: INVITE_INVALID_MESSAGE }, { status: 404 });

  const result = await acceptInvite(hash, ctx.userId);
  if (result?.joined) {
    console.log(`[servers] ${result.spaceId}: ${ctx.userId} joined by invite`);
  } else {
    // Nothing changed: already in, removed, or the invite ran out in between
    const now = await getMembership(preview.spaceId, ctx.userId);
    if (now?.status === "removed") return NextResponse.json({ error: REMOVED_MESSAGE }, { status: 403 });
    if (now?.status !== "active") return NextResponse.json({ error: INVITE_INVALID_MESSAGE }, { status: 404 });
  }
  return NextResponse.json({ server: await getServer(ctx.userId, preview.spaceId) });
}
