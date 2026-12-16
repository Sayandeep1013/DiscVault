import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, getFileRow, type FileRow } from "@/lib/db";
import { NOT_UPLOADER_OR_OWNER_MESSAGE, canEditFile, canSeeFile } from "@/lib/access";
import {
  FOLDER_NOT_FOUND_MESSAGE, forgetTrashedFolder, listTrashedFiles, listTrashedFolders, liveFolderFor, managesTrashedFolder,
  trashFiles, trashFolder, trashedFileIdsOf,
} from "@/lib/drive-db";
import { parseItems, type Refusal } from "@/lib/drive-items";
import { fileJson } from "@/lib/file-json";
import { deleteFilesForever, schedulePurge } from "@/lib/trash";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const NOT_IN_TRASH = "Not in Trash";

// Trash, across the caller's servers (or one: ?serverId=): the files they may
// restore or delete for good, and the folders they deleted (every deleted
// folder for a server's owner). A file that went with a listed folder names
// it in trashedWith. Things leave Trash for good after 30 days.
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  schedulePurge();
  const serverId = req.nextUrl.searchParams.get("serverId");
  const [vault, files, folders] = await Promise.all([
    getActiveWebhookVault(ctx.userId),
    listTrashedFiles(ctx.userId, serverId),
    listTrashedFolders(ctx.userId, serverId),
  ]);
  return NextResponse.json({
    files: files.map((f) => ({
      ...fileJson(f, ctx.userId, vault?.webhookId ?? null),
      trashedAt: f.trashedAt,
      trashedBy: f.trashedBy,
      trashedWith: f.trashedWith,
    })),
    folders,
  });
}

// Move to Trash: { files?: [ids], folders?: [ids] }. Files: their uploader or
// the server's owner. Folders: as DELETE /api/v2/folders/:id. Whatever can't
// go is listed in `refused`, with why.
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = parseItems(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const refused: Refusal[] = [];
  const okFiles: string[] = [];
  for (const id of parsed.items.files) {
    const row = await getFileRow(id);
    if (!row || row.deleted || row.trashed) refused.push({ kind: "file", id, status: 404, error: "File not found" });
    else if (!canEditFile(ctx.userId, row)) {
      refused.push((await canSeeFile(ctx.userId, row))
        ? { kind: "file", id, status: 403, error: NOT_UPLOADER_OR_OWNER_MESSAGE }
        : { kind: "file", id, status: 404, error: "File not found" });
    } else okFiles.push(id);
  }
  const files = await trashFiles(ctx.userId, okFiles);
  const folders: string[] = [];
  for (const id of parsed.items.folders) {
    if (!(await liveFolderFor(ctx.userId, id))) {
      refused.push({ kind: "folder", id, status: 404, error: FOLDER_NOT_FOUND_MESSAGE });
      continue;
    }
    const r = await trashFolder(ctx.userId, id);
    if (r.ok) folders.push(id);
    else refused.push({ kind: "folder", id, status: r.status, error: r.error });
  }
  return NextResponse.json({ trashed: { files, folders }, refused });
}

// Delete for good: { files?, folders? } from Trash, or { all: true } (with an
// optional serverId) for everything in the caller's Trash. Anything else is a
// 400: a body that is missing or misspelled never empties Trash. A file whose pieces
// can't be reached stays in Trash (`failed`). The server removes the pieces
// after answering, except files the caller's desktop app posted through its
// current webhook: those come back in `removedByApp` for the app to remove,
// as DELETE /api/v2/files/:id does with removedBy "app".
export async function DELETE(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { files?: unknown; folders?: unknown; serverId?: unknown; all?: unknown } | null;
  const everything = body?.all === true;
  if (body && body.all !== undefined && body.all !== true) {
    return NextResponse.json({ error: "all must be true (to empty Trash), or leave it out and list files and folders" }, { status: 400 });
  }
  if (everything && (body?.files !== undefined || body?.folders !== undefined)) {
    return NextResponse.json({ error: "Send all: true or a list of files and folders, not both" }, { status: 400 });
  }
  if (everything && body?.serverId !== undefined && (typeof body?.serverId !== "string" || !body.serverId)) {
    return NextResponse.json({ error: "serverId must be a server's id" }, { status: 400 });
  }
  const serverId = everything && typeof body?.serverId === "string" ? body.serverId : null;

  const refused: Refusal[] = [];
  let fileIds: string[];
  let folderIds: string[];
  if (everything) {
    fileIds = (await listTrashedFiles(ctx.userId, serverId)).map((f) => f.manifest.fileId);
    folderIds = (await listTrashedFolders(ctx.userId, serverId)).map((f) => f.id);
  } else {
    const parsed = parseItems(body);
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    fileIds = parsed.items.files;
    folderIds = [];
    for (const id of parsed.items.folders) {
      if (await managesTrashedFolder(ctx.userId, id)) folderIds.push(id);
      else refused.push({ kind: "folder", id, status: 404, error: FOLDER_NOT_FOUND_MESSAGE });
    }
  }

  const rows = new Map<string, FileRow>();
  for (const id of fileIds) {
    const row = await getFileRow(id);
    if (!row || row.deleted || !row.trashed) refused.push({ kind: "file", id, status: 404, error: NOT_IN_TRASH });
    else if (!canEditFile(ctx.userId, row)) refused.push({ kind: "file", id, status: 404, error: NOT_IN_TRASH });
    else rows.set(id, row);
  }
  // a deleted folder's files go with it (its deleter may delete them: they were theirs, or it's the owner)
  for (const folderId of folderIds) {
    for (const id of await trashedFileIdsOf(folderId)) {
      if (rows.has(id)) continue;
      const row = await getFileRow(id);
      if (row && !row.deleted && row.trashed) rows.set(id, row);
    }
  }

  const result = await deleteFilesForever([...rows.values()], ctx);
  const folders: string[] = [];
  for (const id of folderIds) if (await forgetTrashedFolder(id)) folders.push(id);
  return NextResponse.json({
    deleted: { files: result.deleted, folders },
    removedByApp: result.handOff,
    failed: result.failed,
    refused,
  });
}
