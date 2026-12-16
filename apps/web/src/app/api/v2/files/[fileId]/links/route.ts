import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getFileRow } from "@/lib/db";
import { canSeeFile } from "@/lib/access";
import { MAX_LINKS, PieceError, pieceLinks } from "@/lib/file-pieces";
import { DiscordBusyError } from "@/lib/discord-http";
import { busyMessage } from "@/lib/messages";
import { redact } from "@/lib/webhook";
import { noteOpened } from "@/lib/recent";

export const dynamic = "force-dynamic";

// Fresh download links for pieces the app can't fetch through its own webhook
// (an older vault channel, or a bot). Same access rule as the library.
export async function GET(req: NextRequest, { params }: { params: Promise<{ fileId: string }> }) {
  const { fileId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const row = await getFileRow(fileId);
  const allowed = row !== null && (await canSeeFile(ctx.userId, row));
  if (!row || !allowed) return NextResponse.json({ error: "File not found" }, { status: 404 });

  const q = req.nextUrl.searchParams;
  const from = Number(q.get("from") ?? "0");
  const count = Number(q.get("count") ?? String(MAX_LINKS));
  if (!Number.isInteger(from) || from < 0 || from >= Math.max(row.manifest.chunks.length, 1) || !Number.isInteger(count) || count < 1) {
    return NextResponse.json({ error: "from and count must name pieces of this file" }, { status: 400 });
  }
  try {
    const links = await pieceLinks(row, ctx.userId, from, count);
    if (from === 0) noteOpened(ctx.userId, row.id); // the start of a download: Recent
    return NextResponse.json({ links });
  } catch (err) {
    if (err instanceof DiscordBusyError) {
      return NextResponse.json({ error: busyMessage(err.waitMinutes === null ? null : String(err.waitMinutes)) }, { status: 503 });
    }
    const status = err instanceof PieceError ? err.status : 502;
    const message = redact(err instanceof Error ? err.message : String(err));
    console.error(`[links] ${fileId}:`, message);
    return NextResponse.json({ error: status === 409 ? message : "Couldn't get links from Discord. Try again." }, { status });
  }
}
