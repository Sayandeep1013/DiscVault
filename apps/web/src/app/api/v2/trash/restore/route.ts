import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getFileRow } from "@/lib/db";
import { canEditFile } from "@/lib/access";
import { FOLDER_NOT_FOUND_MESSAGE, managesTrashedFolder, restoreFile, restoreFolder, type Folder } from "@/lib/drive-db";
import { parseItems, type Refusal } from "@/lib/drive-items";

export const dynamic = "force-dynamic";

// Restore from Trash: { files?, folders? }. A file goes back to its folder
// path (made again if that folder is gone); a folder goes back into its parent
// (or the top level when the parent is gone) with exactly what its deletion
// took, renamed "Name (2)" when the name was taken meanwhile. Files: their
// uploader or the server's owner; folders: whoever deleted them, or the owner.
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = parseItems(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const refused: Refusal[] = [];
  const folders: Folder[] = [];
  for (const id of parsed.items.folders) {
    if (!(await managesTrashedFolder(ctx.userId, id))) {
      refused.push({ kind: "folder", id, status: 404, error: FOLDER_NOT_FOUND_MESSAGE });
      continue;
    }
    const r = await restoreFolder(id);
    if (r.ok) folders.push(r.value.folder);
    else refused.push({ kind: "folder", id, status: r.status, error: r.error });
  }
  const files: string[] = [];
  for (const id of parsed.items.files) {
    const row = await getFileRow(id);
    if (row && !row.deleted && !row.trashed && canEditFile(ctx.userId, row)) files.push(id); // already back with its folder
    else if (!row || row.deleted || !row.trashed || !canEditFile(ctx.userId, row)) {
      refused.push({ kind: "file", id, status: 404, error: "Not in Trash" });
    } else if (await restoreFile(ctx.userId, id)) files.push(id);
    else refused.push({ kind: "file", id, status: 404, error: "Not in Trash" });
  }
  return NextResponse.json({ restored: { files, folders }, refused });
}
