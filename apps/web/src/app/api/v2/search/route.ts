import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault } from "@/lib/db";
import { searchDrive } from "@/lib/drive-db";
import { fileJson } from "@/lib/file-json";
import { parseSearch } from "@/lib/search";

export const dynamic = "force-dynamic";

// Search everything the caller can see, across their servers (drives):
// ?q= (a file's name or folder path, a folder's name) with the filters type
// (folder, file, video, audio, image, document, archive), serverId, uploader
// (a user id), after / before (dates), minSize / maxSize (bytes), limit (≤ 200).
// → { mode: "trgm" | "ilike", hits: [{ kind: "file", score, ...file } | { kind: "folder", score, ...folder }] },
// best first. A file looks as in GET /api/v2/files, a folder as in GET /api/v2/folders.
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = parseSearch(req.nextUrl.searchParams);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const [vault, found] = await Promise.all([getActiveWebhookVault(ctx.userId), searchDrive(ctx.userId, parsed.query)]);
  return NextResponse.json({
    mode: found.mode,
    hits: found.hits.map((h) =>
      h.kind === "file"
        ? { kind: "file" as const, score: h.score, ...fileJson(h.file, ctx.userId, vault?.webhookId ?? null) }
        : { kind: "folder" as const, score: h.score, ...h.folder }
    ),
  });
}
