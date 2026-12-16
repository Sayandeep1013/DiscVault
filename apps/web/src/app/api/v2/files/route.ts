import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import {
  ensureSpaceMember, getActiveWebhookVault, getGuildMembership, listActiveWebhookVaults, listVaultFiles, saveVaultFile,
} from "@/lib/db";
import { uploadRefusal } from "@/lib/access";
import { listTrashedFiles } from "@/lib/drive-db";
import { fileJson } from "@/lib/file-json";
import { schedulePurge } from "@/lib/trash";
import { normalizeFolder } from "@/lib/folders";
import { checkVaultManifest } from "@/lib/manifest-check";
import { LEFT_MESSAGE, REMOVED_MESSAGE } from "@/lib/server-invites";

export const dynamic = "force-dynamic";

// The library, with who posted each file, so the app knows which ones it can
// fetch and delete through its own webhooks and which need the server (see
// lib/file-json.ts). Files in Trash are never listed here, so old clients
// don't see them; ?trash=1 lists only those the caller may restore or delete
// for good, with trashedAt, trashedBy and trashedWith.
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  schedulePurge();

  if (req.nextUrl.searchParams.get("trash") === "1") {
    const [vault, trashed] = await Promise.all([getActiveWebhookVault(ctx.userId), listTrashedFiles(ctx.userId)]);
    return NextResponse.json({
      files: trashed.map((f) => ({
        ...fileJson(f, ctx.userId, vault?.webhookId ?? null),
        trashedAt: f.trashedAt,
        trashedBy: f.trashedBy,
        trashedWith: f.trashedWith,
      })),
    });
  }
  const [vault, files] = await Promise.all([getActiveWebhookVault(ctx.userId), listVaultFiles(ctx.userId)]);
  return NextResponse.json({ files: files.map((f) => fileJson(f, ctx.userId, vault?.webhookId ?? null)) });
}

// Saves a finished upload. Where the pieces live is taken from the caller's own
// vault (the one in `guildId`, or the newest); a manifest pointing anywhere else,
// or someone else's file id, is refused. 403 when the caller was removed from
// that server, or left it.
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as
    | { manifest?: unknown; manifestMessageId?: unknown; guildId?: unknown; folder?: unknown }
    | null;
  if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });

  const guildId = body.guildId === undefined || body.guildId === null ? null : body.guildId;
  if (guildId !== null && (typeof guildId !== "string" || !/^\d{1,25}$/.test(guildId))) {
    return NextResponse.json({ error: "Invalid guildId" }, { status: 400 });
  }
  const folder = normalizeFolder(body.folder);
  if (!folder.ok) return NextResponse.json({ error: folder.error }, { status: 400 });

  if (guildId !== null) {
    const refused = await uploadRefusal(ctx.userId, guildId);
    if (refused) return NextResponse.json({ error: refused }, { status: 403 });
  }
  const vault =
    guildId === null
      ? await getActiveWebhookVault(ctx.userId)
      : (await listActiveWebhookVaults(ctx.userId)).find((v) => v.guildId === guildId) ?? null;
  if (!vault) {
    return NextResponse.json(
      { error: guildId === null ? "No vault channel connected" : "No vault channel connected in that server" },
      { status: 409 }
    );
  }
  // The server's membership rule applies to uploads too
  const member = await getGuildMembership(ctx.userId, vault.guildId);
  if (member?.status === "removed") return NextResponse.json({ error: REMOVED_MESSAGE }, { status: 403 });
  if (member?.status === "left") return NextResponse.json({ error: LEFT_MESSAGE }, { status: 403 });
  if (!member?.status) await ensureSpaceMember(ctx.userId, vault.guildId); // no server or no row yet

  const checked = checkVaultManifest(body.manifest, vault);
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });

  const manifestMessageId =
    typeof body.manifestMessageId === "string" && /^\d{1,25}$/.test(body.manifestMessageId) ? body.manifestMessageId : null;
  const result = await saveVaultFile(checked.manifest, {
    ownerId: ctx.userId,
    guildId: vault.guildId,
    channelId: vault.channelId,
    webhookId: vault.webhookId,
    manifestMessageId,
    folder: folder.folder,
  });
  if (result === "conflict") {
    return NextResponse.json({ error: "This file id is already in use. Upload again to get a new one." }, { status: 409 });
  }
  return NextResponse.json({ ok: true, fileId: checked.manifest.fileId });
}
