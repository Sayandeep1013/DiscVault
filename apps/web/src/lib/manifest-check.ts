import { chunkAttachmentName, parseManifest, type Manifest } from "@discvault/core";

export const MAX_PIECE_BYTES = 10 * 1024 * 1024; // Discord's attachment limit on unboosted servers
export const FILE_ID = /^vv_[A-Za-z0-9_-]{7,21}$/;
const SNOWFLAKE = /^\d{1,25}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Checks a manifest a client says it uploaded into the caller's vault channel.
 * Everything that decides where pieces live must match the vault; the rest
 * must be self-consistent. Returns the manifest rebuilt from checked fields only.
 */
export function checkVaultManifest(
  raw: unknown,
  vault: { guildId: string; channelId: string }
): { ok: true; manifest: Manifest } | { ok: false; error: string } {
  let m: Manifest;
  try {
    m = parseManifest(raw);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid manifest" };
  }
  if (!FILE_ID.test(m.fileId)) return { ok: false, error: "Invalid fileId" };
  if (!Number.isSafeInteger(m.size) || m.size < 0) return { ok: false, error: "Invalid size" };
  if (!Number.isSafeInteger(m.chunkSize) || m.chunkSize < 1 || m.chunkSize > MAX_PIECE_BYTES)
    return { ok: false, error: "Invalid chunkSize" };
  // An empty file has no pieces, or one empty piece
  const expected = m.size === 0 && m.totalChunks === 1 ? 1 : Math.ceil(m.size / m.chunkSize);
  if (m.totalChunks !== expected || m.chunks.length !== expected)
    return { ok: false, error: `Expected ${expected} pieces` };
  if (m.fileSha256 !== "" && !HEX64.test(m.fileSha256)) return { ok: false, error: "Invalid fileSha256" };
  if (m.title.length > 300 || m.originalFilename.length > 300 || m.mimeType.length > 200)
    return { ok: false, error: "Name too long" };
  if (Number.isNaN(Date.parse(m.createdAt))) return { ok: false, error: "Invalid createdAt" };

  const chunks: Manifest["chunks"] = [];
  for (let i = 0; i < expected; i++) {
    const c = m.chunks[i] as unknown as Record<string, unknown>;
    if (!c || c.index !== i) return { ok: false, error: `Piece ${i} is missing or out of order` };
    if (c.discordGuildId !== vault.guildId || c.discordChannelId !== vault.channelId)
      return { ok: false, error: `Piece ${i} is not in your vault channel` };
    if (typeof c.discordMessageId !== "string" || !SNOWFLAKE.test(c.discordMessageId))
      return { ok: false, error: `Piece ${i} has an invalid message id` };
    if (c.attachmentName !== chunkAttachmentName(m.fileId, i))
      return { ok: false, error: `Piece ${i} has the wrong name` };
    if (typeof c.chunkSha256 !== "string" || !HEX64.test(c.chunkSha256))
      return { ok: false, error: `Piece ${i} has an invalid hash` };
    if (c.attachmentId !== undefined && (typeof c.attachmentId !== "string" || !SNOWFLAKE.test(c.attachmentId)))
      return { ok: false, error: `Piece ${i} has an invalid attachment id` };
    chunks.push({
      index: i,
      discordGuildId: vault.guildId,
      discordChannelId: vault.channelId,
      discordMessageId: c.discordMessageId,
      attachmentName: c.attachmentName,
      chunkSha256: c.chunkSha256,
      ...(typeof c.attachmentId === "string" ? { attachmentId: c.attachmentId } : {}),
    });
  }

  return {
    ok: true,
    manifest: {
      version: 1,
      fileId: m.fileId,
      title: m.title,
      originalFilename: m.originalFilename,
      size: m.size,
      mimeType: m.mimeType,
      chunkSize: m.chunkSize,
      totalChunks: m.totalChunks,
      fileSha256: m.fileSha256,
      createdAt: m.createdAt,
      chunks,
    },
  };
}
