import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { endMembership } from "@/lib/db";
import { OWNER_CANT_LEAVE_MESSAGE, serverGate } from "@/lib/access";

export const dynamic = "force-dynamic";

// Leave (yourself) or remove someone (the owner). The owner can't leave or be
// removed. A removed member stays removed (D7); their files stay listed.
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string; userId: string }> }) {
  const { id, userId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const self = userId === ctx.userId;
  const gate = await serverGate(ctx.userId, id, self ? "member" : "owner");
  if (!gate.ok) return gate.res;
  if (userId === gate.space.ownerId) {
    return NextResponse.json({ error: OWNER_CANT_LEAVE_MESSAGE }, { status: 403 });
  }
  const done = await endMembership(id, userId, self ? "left" : "removed");
  if (!done) return NextResponse.json({ error: "That person is not a member of this server" }, { status: 404 });
  console.log(`[servers] ${id}: ${self ? `${userId} left` : `${ctx.userId} removed ${userId}`}`);
  return NextResponse.json({ ok: true });
}
