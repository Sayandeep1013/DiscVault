import { NextRequest, NextResponse, after } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, getFileRow, markFileDeleted, updateFile } from "@/lib/db";
import { NOT_MEMBER_MESSAGE, NOT_UPLOADER_OR_OWNER_MESSAGE, canEditFile, canSeeFile, uploadRefusal } from "@/lib/access";
import { normalizeFolder, normalizeTitle } from "@/lib/folders";
import { PieceError, deletePieces, messagesOf, reach, type Reach } from "@/lib/file-pieces";
import { DELETE_UNREACHABLE_MESSAGE } from "@/lib/messages";
import { getFolder } from "@/lib/drive-db";
import { redact } from "@/lib/webhook";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Deletes a file its uploader, or its server's owner, asks for. It leaves every library at once. Pieces posted
// by the desktop app's current webhook are removed by the app (its saved queue
// survives restarts), so their message ids are returned; the server removes the
// rest. Any other session (website, CLI) never holds the webhook URL, so the
// server removes the pieces for it, as /api/files/:id does.
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ fileId: string }> }) {
  const { fileId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const row = await getFileRow(fileId);
  if (!row || row.deleted) return NextResponse.json({ error: "File not found" }, { status: 404 });
  if (!canEditFile(ctx.userId, row)) {
    return NextResponse.json({ error: NOT_UPLOADER_OR_OWNER_MESSAGE }, { status: 403 });
  }

  // Before hiding it: make sure its pieces can still be removed from Discord
  // (for a webhook file, that its webhook still exists). Otherwise it stays.
  // A webhook file is reached with the uploader's stored token, also when the
  // server's owner deletes it.
  let via: Reach;
  try {
    via = await reach(row, ctx.userId, { forDelete: true });
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : String(err));
    console.error(`[delete] ${fileId}:`, message);
    return err instanceof PieceError
      ? NextResponse.json({ error: message }, { status: err.status })
      : NextResponse.json({ error: DELETE_UNREACHABLE_MESSAGE }, { status: 502 });
  }

  const vault = ctx.source === "desktop" ? await getActiveWebhookVault(ctx.userId) : null;
  await markFileDeleted(fileId);
  if (row.webhookId && row.webhookId === vault?.webhookId) {
    return NextResponse.json({ ok: true, removedBy: "app", messageIds: messagesOf(row).map((m) => m.messageId) });
  }
  // after(): runs once the response is sent
  after(() => deletePieces(row, ctx.userId, via));
  return NextResponse.json({ ok: true, removedBy: "server" });
}

// Rename or move a file: its uploader or its server's owner. Nothing changes on
// Discord: folders live only in the database (D8). A move names the folder by
// path (`folder`, as old clients do; missing folders are made) or by id
// (`folderId`, null for the top level). A file in Trash can't be changed.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ fileId: string }> }) {
  const { fileId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const row = await getFileRow(fileId);
  if (!row || row.deleted || row.trashed) return NextResponse.json({ error: "File not found" }, { status: 404 });
  if (!canEditFile(ctx.userId, row)) {
    return (await canSeeFile(ctx.userId, row))
      ? NextResponse.json({ error: NOT_UPLOADER_OR_OWNER_MESSAGE }, { status: 403 })
      : NextResponse.json({ error: "File not found" }, { status: 404 });
  }

  const body = (await req.json().catch(() => null)) as { title?: unknown; folder?: unknown; folderId?: unknown } | null;
  if (!body || (body.title === undefined && body.folder === undefined && body.folderId === undefined)) {
    return NextResponse.json({ error: "Send a title, a folder, or both" }, { status: 400 });
  }
  if (body.folder !== undefined && body.folderId !== undefined) {
    return NextResponse.json({ error: "Send a folder or a folderId, not both" }, { status: 400 });
  }
  const patch: { title?: string; folder?: string } = {};
  if (body.title !== undefined) {
    const t = normalizeTitle(body.title);
    if (!t.ok) return NextResponse.json({ error: t.error }, { status: 400 });
    patch.title = t.title;
  }
  if (body.folder !== undefined) {
    if (typeof body.folder !== "string") return NextResponse.json({ error: "A folder must be text" }, { status: 400 });
    const f = normalizeFolder(body.folder);
    if (!f.ok) return NextResponse.json({ error: f.error }, { status: 400 });
    patch.folder = f.folder;
  }
  if (body.folderId !== undefined) {
    if (body.folderId === null) patch.folder = "";
    else if (typeof body.folderId !== "string") {
      return NextResponse.json({ error: "folderId must be a folder id or null" }, { status: 400 });
    } else {
      const folder = await getFolder(body.folderId);
      if (!folder || folder.trashedAt || folder.guildId !== row.guildId) {
        return NextResponse.json({ error: "Folder not found in this file's server" }, { status: 404 });
      }
      patch.folder = folder.path;
    }
  }
  const updated = await updateFile(fileId, patch, ctx.userId);
  if (updated === "not-member") {
    const error = (row.guildId ? await uploadRefusal(ctx.userId, row.guildId) : null) ?? NOT_MEMBER_MESSAGE;
    return NextResponse.json({ error }, { status: 403 });
  }
  if (!updated) return NextResponse.json({ error: "File not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
