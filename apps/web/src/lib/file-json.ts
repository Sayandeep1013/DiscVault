// A file as GET /api/v2/files returns it, shared by the drive's other lists
// (Trash, starred, recent, search) so every list speaks the same shape.

import type { VaultFileEntry } from "./db";
import { canEditFile } from "./access";

/**
 * postedBy "this-vault" means posted by the caller's newest active vault: the
 * one webhook desktop 0.1.2 holds and fetches every "this-vault" file through.
 * Newer clients match webhookId against GET /api/v2/vault's vaults[].
 */
export function fileJson(f: VaultFileEntry, userId: string, currentWebhookId: string | null) {
  const canEdit = canEditFile(userId, { ownerId: f.ownerId, spaceOwnerId: f.spaceOwnerId ?? null });
  return {
    manifest: f.manifest,
    postedBy: f.webhookId ? (f.webhookId === currentWebhookId ? "this-vault" : "old-vault") : "bot",
    canDelete: canEdit,
    addedAt: f.createdAt,
    serverId: f.serverId ?? null,
    folder: f.folder ?? "",
    folderId: f.folderId ?? null,
    uploader: f.ownerId ? { id: f.ownerId, name: f.uploaderName ?? "Unknown" } : null,
    webhookId: f.webhookId ?? null,
    canEdit,
    starred: f.starred === true,
  };
}
