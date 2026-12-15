import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { revokeInvites } from "@/lib/db";
import { serverGate } from "@/lib/access";

export const dynamic = "force-dynamic";

// Revoke the server's live invites with this hint: the owner only.
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string; hint: string }> }) {
  const { id, hint } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const gate = await serverGate(ctx.userId, id, "owner");
  if (!gate.ok) return gate.res;
  if (!/^[A-Za-z0-9_-]{4}$/.test(hint)) return NextResponse.json({ error: "Invite not found" }, { status: 404 });
  const revoked = await revokeInvites(id, hint);
  if (revoked === 0) return NextResponse.json({ error: "Invite not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
