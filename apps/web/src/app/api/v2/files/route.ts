import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getActiveWebhookVault, listVaultFiles, saveVaultFile } from "@/lib/db";
import { checkVaultManifest } from "@/lib/manifest-check";

export const dynamic = "force-dynamic";

// The library, with who posted each file, so the app knows which ones it can
// fetch and delete through its own webhook and which need the server.
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const [vault, files] = await Promise.all([getActiveWebhookVault(ctx.userId), listVaultFiles(ctx.userId)]);
  return NextResponse.json({
    files: files.map((f) => ({
      manifest: f.manifest,
      postedBy: f.webhookId ? (f.webhookId === vault?.webhookId ? "this-vault" : "old-vault") : "bot",
      canDelete: f.ownerId === ctx.userId,
      addedAt: f.createdAt,
    })),
  });
}

// Saves a finished upload. Where the pieces live is taken from the caller's own
// vault; a manifest pointing anywhere else, or someone else's file id, is refused.
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const vault = await getActiveWebhookVault(ctx.userId);
  if (!vault) return NextResponse.json({ error: "No vault channel connected" }, { status: 409 });

  const body = (await req.json().catch(() => null)) as { manifest?: unknown; manifestMessageId?: unknown } | null;
  if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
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
  });
  if (result === "conflict") {
    return NextResponse.json({ error: "This file id is already in use. Upload again to get a new one." }, { status: 409 });
  }
  return NextResponse.json({ ok: true, fileId: checked.manifest.fileId });
}
