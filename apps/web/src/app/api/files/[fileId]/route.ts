import { NextRequest, NextResponse, after } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getFileRow, markFileDeleted } from "@/lib/db";
import { PieceError, deletePieces, messagesOf, reach, type Reach } from "@/lib/file-pieces";
import { DELETE_UNREACHABLE_MESSAGE } from "@/lib/messages";
import { redact } from "@/lib/webhook";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Deletes a file the user owns: hidden from every library at once, then its
// piece and manifest messages are removed from Discord in the background, by
// whoever posted them: a bot in that server, or the webhook of one of the
// owner's vault channels (current or older). The website has no saved delete
// queue like the desktop app, so the server removes current-webhook pieces too.
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ fileId: string }> }
) {
  const { fileId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const row = await getFileRow(fileId);
  if (!row || row.deleted) return NextResponse.json({ error: "File not found" }, { status: 404 });
  if (row.ownerId !== ctx.userId) {
    return NextResponse.json({ error: "Only the person who uploaded this file can delete it." }, { status: 403 });
  }

  // Before hiding it: make sure the pieces can still be removed from Discord
  // (for a webhook file, that its webhook still exists).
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

  await markFileDeleted(fileId);
  // after(): runs once the response is sent, and is kept alive on serverless hosts too
  after(() => deletePieces(row, ctx.userId, via));

  return NextResponse.json({ ok: true, messages: messagesOf(row).length });
}
