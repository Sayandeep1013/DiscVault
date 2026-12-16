import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault } from "@/lib/db";
import { listStarred, setStars } from "@/lib/drive-db";
import { parseItems, type Refusal } from "@/lib/drive-items";
import { fileJson } from "@/lib/file-json";

export const dynamic = "force-dynamic";

// Starred: the files and folders the caller starred and can still see (in
// Trash, or in a server they left, they drop out until they come back).
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const [vault, starred] = await Promise.all([getActiveWebhookVault(ctx.userId), listStarred(ctx.userId)]);
  return NextResponse.json({
    files: starred.files.map((f) => fileJson(f, ctx.userId, vault?.webhookId ?? null)),
    folders: starred.folders,
  });
}

// Star or unstar: { files?, folders?, on?: boolean } (on defaults to true).
// Anyone who can see the item; stars are the caller's own.
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { on?: unknown } | null;
  const parsed = parseItems(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  if (body?.on !== undefined && typeof body.on !== "boolean") {
    return NextResponse.json({ error: "on must be true or false" }, { status: 400 });
  }
  const on = body?.on !== false;
  const r = await setStars(ctx.userId, parsed.items, on);
  const refused: Refusal[] = [
    ...r.missing.files.map((id): Refusal => ({ kind: "file", id, status: 404, error: "File not found" })),
    ...r.missing.folders.map((id): Refusal => ({ kind: "folder", id, status: 404, error: "Folder not found" })),
  ];
  return NextResponse.json({ on, files: r.files, folders: r.folders, refused });
}
