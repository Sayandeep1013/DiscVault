import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { createInvite, listLiveInvites } from "@/lib/db";
import { serverGate } from "@/lib/access";
import { inviteUrl, newInviteCode, parseInviteOptions } from "@/lib/server-invites";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// Make an invite link: the owner only. The code is in this answer once and is
// stored only as its SHA-256 plus a 4-character hint. It is never logged.
export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const gate = await serverGate(ctx.userId, id, "owner");
  if (!gate.ok) return gate.res;

  const body = await req.json().catch(() => ({}));
  const opts = parseInviteOptions(body);
  if (!opts.ok) return NextResponse.json({ error: opts.error }, { status: 400 });

  const { code, hash, hint } = newInviteCode();
  const expiresAt = opts.expiresInDays === null ? null : new Date(Date.now() + opts.expiresInDays * 86_400_000).toISOString();
  const invite = await createInvite({ codeHash: hash, hint, spaceId: id, createdBy: ctx.userId, expiresAt, maxUses: opts.maxUses });
  return NextResponse.json(
    { invite: { ...invite, code, url: inviteUrl(code) } },
    { headers: { "Cache-Control": "no-store" } }
  );
}

// The server's live invites (not revoked or expired, uses left), by hint: the owner only.
export async function GET(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const gate = await serverGate(ctx.userId, id, "owner");
  if (!gate.ok) return gate.res;
  return NextResponse.json({ invites: await listLiveInvites(id) });
}
