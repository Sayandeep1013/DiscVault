import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { serverGate } from "@/lib/access";
import { createFolder, listFolders, listTrashedFolders } from "@/lib/drive-db";
import { schedulePurge } from "@/lib/trash";
import { normalizeFolderName } from "@/lib/folders";

export const dynamic = "force-dynamic";

// The live folders of one server (a drive), as a flat list sorted by path:
// each has its parent, so a client builds the tree. Any active member.
// ?trash=1: the deleted folders of that server the caller may restore (the
// ones they deleted; all of them for the owner).
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  schedulePurge();
  const serverId = req.nextUrl.searchParams.get("serverId");
  if (!serverId) return NextResponse.json({ error: "Send a serverId" }, { status: 400 });
  const gate = await serverGate(ctx.userId, serverId, "member");
  if (!gate.ok) return gate.res;
  if (req.nextUrl.searchParams.get("trash") === "1") {
    return NextResponse.json({ folders: await listTrashedFolders(ctx.userId, serverId) });
  }
  return NextResponse.json({ folders: await listFolders(ctx.userId, serverId, gate.space.ownerId) });
}

// A new empty folder: { serverId, parentId?: string | null, name }. Any active
// member. 409 with the existing folder when the name is taken there (case is ignored).
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { serverId?: unknown; parentId?: unknown; name?: unknown } | null;
  if (!body || typeof body.serverId !== "string") return NextResponse.json({ error: "Send a serverId" }, { status: 400 });
  if (body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== "string") {
    return NextResponse.json({ error: "parentId must be a folder id or null" }, { status: 400 });
  }
  const name = normalizeFolderName(body.name);
  if (!name.ok) return NextResponse.json({ error: name.error }, { status: 400 });
  const gate = await serverGate(ctx.userId, body.serverId, "member");
  if (!gate.ok) return gate.res;

  const r = await createFolder(ctx.userId, body.serverId, (body.parentId as string | null | undefined) ?? null, name.name);
  if (!r.ok) return NextResponse.json({ error: r.error, ...(r.folder ? { folder: r.folder } : {}) }, { status: r.status });
  return NextResponse.json({ folder: r.value }, { status: 201 });
}
