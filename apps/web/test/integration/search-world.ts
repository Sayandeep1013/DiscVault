import type { Pool } from "pg";
import { seedSession } from "./pg-helpers";

// The files and folders both search tests (pg_trgm and the ILIKE fallback) look in.
//   G1 "Film Club": alice (owner) and bob.  G2: dave's own; alice isn't in it.

export const G1_GUILD = "100000000000000001";
export const G2_GUILD = "100000000000000002";
const MB = 1024 * 1024;

export interface SeedFile {
  id: string; owner: string; guild?: string; folder?: string; title: string; mime: string; size: number;
  createdAt?: string; trashed?: boolean; deleted?: boolean;
}

export const WORLD: SeedFile[] = [
  { id: "f_inter", owner: "alice", folder: "Films/Sci-Fi", title: "Interstellar (2014).mp4", mime: "video/mp4", size: 2048 * MB, createdAt: "2026-11-01T00:00:00.000Z" },
  { id: "f_sound", owner: "bob", folder: "Music", title: "interstellar soundtrack.flac", mime: "audio/flac", size: 50 * MB, createdAt: "2026-12-01T00:00:00.000Z" },
  { id: "f_photo", owner: "alice", title: "Holiday photo.jpg", mime: "image/jpeg", size: 3 * MB },
  { id: "f_report", owner: "bob", folder: "Docs", title: "Report_2026.pdf", mime: "application/pdf", size: 1 * MB },
  { id: "f_zip", owner: "alice", folder: "Docs/Old", title: "backup.zip", mime: "application/zip", size: 700 * MB },
  { id: "f_pct", owner: "alice", title: "100%_done.txt", mime: "text/plain", size: 10 },
  { id: "f_other", owner: "dave", guild: G2_GUILD, title: "secret interstellar.mp4", mime: "video/mp4", size: MB },
  { id: "f_trash", owner: "alice", title: "interstellar trashed.mp4", mime: "video/mp4", size: MB, trashed: true },
  { id: "f_del", owner: "alice", title: "interstellar deleted.mp4", mime: "video/mp4", size: MB, deleted: true },
];

export async function insertFile(sql: Pool, f: SeedFile): Promise<void> {
  const createdAt = f.createdAt ?? "2026-10-01T00:00:00.000Z";
  const manifest = {
    version: 1, fileId: f.id, title: f.title, originalFilename: f.title, size: f.size, mimeType: f.mime, chunkSize: 1000,
    totalChunks: 0, fileSha256: "", createdAt, chunks: [],
  };
  await sql.query(
    `INSERT INTO files (id, title, filename, size, mime_type, total_chunks, file_sha256, created_at, manifest_json,
       owner_id, guild_id, manifest_channel_id, folder, trashed_at, trashed_by, deleted_at)
     VALUES ($1, $2, $2, $3::bigint, $4, 0, '', $5, $6, $7, $8, 'm1', $9, $10, $11, $12)`,
    [f.id, f.title, f.size, f.mime, createdAt, JSON.stringify(manifest), f.owner, f.guild ?? G1_GUILD, f.folder ?? "",
     f.trashed ? "2026-12-10T00:00:00.000Z" : null, f.trashed ? f.owner : null, f.deleted ? "2026-12-10T00:00:00.000Z" : null]
  );
}

/** Users, the two servers, sessions and WORLD. Run after the schema exists. Returns the servers' ids. */
export async function seedSearchWorld(
  sql: Pool,
  db: { backfillSpaces: (p: Pool) => Promise<void>; backfillFolders: (p: Pool) => Promise<void> }
): Promise<{ G1: string; G2: string }> {
  for (const u of ["alice", "bob", "dave"]) {
    await sql.query(`INSERT INTO users (id, username, avatar, created_at) VALUES ($1, $1, NULL, '2026-01-01T00:00:00.000Z')`, [u]);
    await seedSession(sql, u);
  }
  await sql.query(
    `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_token_encrypted, vault_channel_ids, manifest_channel_id, created_at)
     VALUES ('bc_alice', 'alice', $1, 'Film Club', 'enc', '[]', 'm1', '2026-01-01T00:00:00.000Z'),
            ('bc_bob', 'bob', $1, 'Film Club', 'enc', '[]', 'm1', '2026-01-02T00:00:00.000Z'),
            ('bc_dave', 'dave', $2, 'Dave', 'enc', '[]', 'm1', '2026-01-03T00:00:00.000Z')`,
    [G1_GUILD, G2_GUILD]
  );
  for (const f of WORLD) await insertFile(sql, f);
  await db.backfillSpaces(sql);
  await db.backfillFolders(sql);
  const id = async (guild: string) => (await sql.query(`SELECT id FROM spaces WHERE guild_id = $1`, [guild])).rows[0].id as string;
  return { G1: await id(G1_GUILD), G2: await id(G2_GUILD) };
}

export type Hit = { kind: "file" | "folder"; score: number; manifest?: { fileId: string }; path?: string; name?: string };
/** "file:<id>" / "folder:<path>" for each hit, in order. */
export const names = (hits: Hit[]) => hits.map((h) => (h.kind === "file" ? `file:${h.manifest!.fileId}` : `folder:${h.path}`));
