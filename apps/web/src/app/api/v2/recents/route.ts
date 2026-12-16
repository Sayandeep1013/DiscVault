import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, getFileRow } from "@/lib/db";
import { canSeeFile } from "@/lib/access";
import { MAX_RECENTS, listRecent, recordRecent } from "@/lib/drive-db";
import { fileJson } from "@/lib/file-json";

export const dynamic = "force-dynamic";

// Recent: the files the caller opened or downloaded lately (?limit=, at most
// 200), newest first, with openedAt. Files they can no longer see drop out.
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const limit = Number(req.nextUrl.searchParams.get("limit") ?? "50");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECENTS) {
    return NextResponse.json({ error: `limit must be 1 to ${MAX_RECENTS}` }, { status: 400 });
  }
  const [vault, recent] = await Promise.all([getActiveWebhookVault(ctx.userId), listRecent(ctx.userId, limit)]);
  return NextResponse.json({
    files: recent.map((f) => ({ ...fileJson(f, ctx.userId, vault?.webhookId ?? null), openedAt: f.openedAt })),
  });
}

// Note an open or a download the server didn't see itself (the desktop app
// fetches its own files straight from Discord): { fileId }.
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { fileId?: unknown } | null;
  if (typeof body?.fileId !== "string" || body.fileId.length === 0 || body.fileId.length > 200) {
    return NextResponse.json({ error: "Send a fileId" }, { status: 400 });
  }
  const row = await getFileRow(body.fileId);
  if (!row || !(await canSeeFile(ctx.userId, row))) return NextResponse.json({ error: "File not found" }, { status: 404 });
  await recordRecent(ctx.userId, row.id);
  return NextResponse.json({ ok: true });
}
