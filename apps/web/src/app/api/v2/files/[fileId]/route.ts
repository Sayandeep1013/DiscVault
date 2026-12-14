import { NextRequest, NextResponse, after } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, getFileRow, markFileDeleted } from "@/lib/db";
import { deletePieces, messagesOf } from "@/lib/file-pieces";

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

  const vault = await getActiveWebhookVault(ctx.userId);
  await markFileDeleted(fileId);
  if (row.webhookId && row.webhookId === vault?.webhookId) {
    return NextResponse.json({ ok: true, removedBy: "app", messageIds: messagesOf(row).map((m) => m.messageId) });
  }
  // after(): runs once the response is sent
  after(() => deletePieces(row, ctx.userId));
  return NextResponse.json({ ok: true, removedBy: "server" });
}
