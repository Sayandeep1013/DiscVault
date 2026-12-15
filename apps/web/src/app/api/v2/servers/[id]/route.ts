import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getServer, renameSpace } from "@/lib/db";
import { serverGate } from "@/lib/access";
import { normalizeServerName } from "@/lib/folders";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// Rename a server: its owner only.
export async function PATCH(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const gate = await serverGate(ctx.userId, id, "owner");
  if (!gate.ok) return gate.res;

  const body = (await req.json().catch(() => null)) as { name?: unknown } | null;
  const name = normalizeServerName(body?.name);
  if (!name.ok) return NextResponse.json({ error: name.error }, { status: 400 });
  await renameSpace(id, name.name);
  return NextResponse.json({ server: await getServer(ctx.userId, id) });
}
