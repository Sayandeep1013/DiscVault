import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getServer } from "@/lib/db";
import { serverGate } from "@/lib/access";
import { NO_UPLOAD_PATH_MESSAGE, parseBatch } from "@/lib/batch-upload";
import { prepareBatchUpload } from "@/lib/drive-db";

export const dynamic = "force-dynamic";

// A folder upload, announced before its files go up (PLAN F2):
// { serverId, parentId?, files: [{ path: "The Series/Book 1/Act 1.mp4", size }], folders?: ["Empty/Folder"] }
// Makes every folder (merging into folders already there, whatever their case)
// and answers where each file goes:
// → { serverId, parent, folders: [{ id, path, created }], files: [{ path, name, folder, folderId, size, existing }], totals }
// Each file is then uploaded as today, with its `folder`: the desktop app
// saves it through POST /api/v2/files ({ folder }), the website through
// POST /api/upload/finalize ({ folder }, by webhook or bot). `existing` names
// a live file of the same name already in that folder, so a repeated upload
// can skip it. Who: an active member with a way to upload into the server (a
// vault channel or a bot of theirs there).
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = parseBatch(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { batch } = parsed;

  const gate = await serverGate(ctx.userId, batch.serverId, "member");
  if (!gate.ok) return gate.res;
  const server = await getServer(ctx.userId, batch.serverId);
  if (!server?.canUploadFromWeb) return NextResponse.json({ error: NO_UPLOAD_PATH_MESSAGE }, { status: 409 });

  const r = await prepareBatchUpload(ctx.userId, server.id, server.guildId, batch);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ serverId: server.id, ...r.value });
}
