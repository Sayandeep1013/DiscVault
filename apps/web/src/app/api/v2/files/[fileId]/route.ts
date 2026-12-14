import { NextRequest, NextResponse, after } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, getFileRow, markFileDeleted } from "@/lib/db";
import { PieceError, deletePieces, messagesOf, reach, type Reach } from "@/lib/file-pieces";
import { DELETE_UNREACHABLE_MESSAGE } from "@/lib/messages";
import { redact } from "@/lib/webhook";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Deletes a file its owner asks for. It leaves every library at once. Pieces posted
// by the app's current webhook are removed by the app (its saved queue survives
// restarts), so their message ids are returned; the server removes the rest.
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ fileId: string }> }) {
  const { fileId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const row = await getFileRow(fileId);
  if (!row || row.deleted) return NextResponse.json({ error: "File not found" }, { status: 404 });
  if (row.ownerId !== ctx.userId) {
    return NextResponse.json({ error: "Only the person who uploaded this file can delete it." }, { status: 403 });
  }

  // Before hiding it: make sure its pieces can still be removed from Discord
  // (for a webhook file, that its webhook still exists). Otherwise it stays.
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

  const vault = await getActiveWebhookVault(ctx.userId);
  await markFileDeleted(fileId);
  if (row.webhookId && row.webhookId === vault?.webhookId) {
    return NextResponse.json({ ok: true, removedBy: "app", messageIds: messagesOf(row).map((m) => m.messageId) });
  }
  // after(): runs once the response is sent
  after(() => deletePieces(row, ctx.userId, via));
  return NextResponse.json({ ok: true, removedBy: "server" });
}
