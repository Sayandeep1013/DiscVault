import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getMembership } from "@/lib/db";
import { FOLDER_NOT_FOUND_MESSAGE, getFolder, renameOrMoveFolder, trashFolder, type FolderInfo } from "@/lib/drive-db";
import { normalizeFolderName } from "@/lib/folders";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ folderId: string }> };

/** A live folder in a server where the caller is an active member; otherwise 404 (nothing is said about it). */
async function liveFolderFor(userId: string, folderId: string): Promise<FolderInfo | null> {
  const f = await getFolder(folderId);
  if (!f || f.trashedAt) return null;
  const m = await getMembership(f.spaceId, userId);
  return m?.status === "active" ? f : null;
}

// Rename and/or move a folder: { name?, parentId?: string | null } (null: the
// top level). The folder's files and folders move with it, in one go. The
// server's owner, or anyone whose own files and folders are all that's in it.
export async function PATCH(req: NextRequest, { params }: Params) {
  const { folderId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as { name?: unknown; parentId?: unknown } | null;
  if (!body || (body.name === undefined && body.parentId === undefined)) {
    return NextResponse.json({ error: "Send a name, a parentId, or both" }, { status: 400 });
  }
  const patch: { name?: string; parentId?: string | null } = {};
  if (body.name !== undefined) {
    const n = normalizeFolderName(body.name);
    if (!n.ok) return NextResponse.json({ error: n.error }, { status: 400 });
    patch.name = n.name;
  }
  if (body.parentId !== undefined) {
    if (body.parentId !== null && typeof body.parentId !== "string") {
      return NextResponse.json({ error: "parentId must be a folder id or null" }, { status: 400 });
    }
    patch.parentId = body.parentId;
  }
  if (!(await liveFolderFor(ctx.userId, folderId))) {
    return NextResponse.json({ error: FOLDER_NOT_FOUND_MESSAGE }, { status: 404 });
  }
  const r = await renameOrMoveFolder(ctx.userId, folderId, patch);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ folder: r.value.folder, movedFiles: r.value.files });
}

// Delete a folder: it goes to Trash with everything in it (restorable for 30
// days). Same people as rename.
export async function DELETE(req: NextRequest, { params }: Params) {
  const { folderId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  if (!(await liveFolderFor(ctx.userId, folderId))) {
    return NextResponse.json({ error: FOLDER_NOT_FOUND_MESSAGE }, { status: 404 });
  }
  const r = await trashFolder(ctx.userId, folderId);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ok: true, trashed: r.value });
}
