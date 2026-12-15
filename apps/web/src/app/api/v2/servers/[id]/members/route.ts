import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { listMembers } from "@/lib/db";
import { serverGate } from "@/lib/access";
import { avatarUrl } from "@/lib/discord-oauth";

export const dynamic = "force-dynamic";

// A server's active members, owner first. Any member may look.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const gate = await serverGate(ctx.userId, id, "member");
  if (!gate.ok) return gate.res;

  const members = await listMembers(id);
  return NextResponse.json({
    members: members.map((m) => ({
      userId: m.userId,
      name: m.name,
      avatarUrl: avatarUrl(m.userId, m.avatar),
      role: m.role,
      canUpload: m.canUpload,
      joinedAt: m.joinedAt,
    })),
  });
}
