import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import {
  ensureSpaceMember, getActiveWebhookVault, getGuildMembership, listActiveWebhookVaults, listVaultFiles, saveVaultFile,
} from "@/lib/db";
import { canEditFile, uploadRefusal } from "@/lib/access";
import { normalizeFolder } from "@/lib/folders";
import { checkVaultManifest } from "@/lib/manifest-check";
import { LEFT_MESSAGE, REMOVED_MESSAGE } from "@/lib/server-invites";

export const dynamic = "force-dynamic";

// The library, with who posted each file, so the app knows which ones it can
// fetch and delete through its own webhooks and which need the server.
// postedBy "this-vault" means posted by the caller's newest active vault: the
// one webhook desktop 0.1.2 holds and fetches every "this-vault" file through.
// Newer clients match each file's webhookId against GET /api/v2/vault's vaults[].
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const [vault, files] = await Promise.all([getActiveWebhookVault(ctx.userId), listVaultFiles(ctx.userId)]);
  return NextResponse.json({
    files: files.map((f) => {
      const canEdit = canEditFile(ctx.userId, { ownerId: f.ownerId, spaceOwnerId: f.spaceOwnerId ?? null });
      return {
        manifest: f.manifest,
        postedBy: f.webhookId ? (f.webhookId === vault?.webhookId ? "this-vault" : "old-vault") : "bot",
        canDelete: canEdit,
        addedAt: f.createdAt,
        serverId: f.serverId ?? null,
        folder: f.folder ?? "",
        folderId: f.folderId ?? null,
        uploader: f.ownerId ? { id: f.ownerId, name: f.uploaderName ?? "Unknown" } : null,
        webhookId: f.webhookId ?? null,
        canEdit,
      };
    }),
  });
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
