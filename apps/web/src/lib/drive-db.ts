// The drive's tables (docs/redesign/PLAN.md, "Data and API"): folders as rows,
// Trash, stars, recents and search. The schema is made in db.ts with the rest;
// this file holds the queries. Every folder change that rewrites paths runs in
// one transaction holding its server's lock, so files.folder (what old clients
// read and write) always names a live folder.

import type { PoolClient } from "pg";
import type { Manifest } from "@discvault/core";
import {
  activeMemberOfGuild, dbQuery, ensureFolderPaths, getMembership, lockSpaceOfGuild, newFolderId, searchMode, withTx,
  type Queryable, type VaultFileEntry,
} from "./db";
import { MAX_FOLDER_PATH, parentPath, pathLength, pathPrefixes } from "./folders";
import { containsPattern, fileTypeCondition, foldersCanMatch, type SearchQuery } from "./search";
import type { Batch } from "./batch-upload";

/** A folder as the API returns it. */
export interface Folder {
  id: string;
  serverId: string;
  /** null at the top level of the server */
  parentId: string | null;
  name: string;
  /** The full path, as files.folder holds it: "The Series/Book 1" */
  path: string;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  trashedAt: string | null;
  trashedBy: string | null;
  /** In Trash: the folder whose deletion took it there (itself for the folder that was deleted) */
  trashedWith: string | null;
  /** May rename, move and delete it: the server's owner, or anyone whose own things are all that's in it */
  canEdit: boolean;
  /** The caller starred it (only filled in by the lists that know the caller) */
  starred?: boolean;
}

/** A folder row with its server, for the routes' checks. */
export interface FolderInfo {
  id: string;
  spaceId: string;
  guildId: string;
  spaceOwnerId: string;
  parentId: string | null;
  name: string;
  path: string;
  createdBy: string | null;
  trashedAt: string | null;
  trashedBy: string | null;
  trashedWith: string | null;
}

type RawFolder = {
  id: string; space_id: string; parent_id: string | null; name: string; path: string; created_by: string | null;
  created_by_name: string | null; created_at: string; trashed_at: string | null; trashed_by: string | null;
  trashed_with: string | null;
};

const FOLDER_COLS = `fo.id, fo.space_id, fo.parent_id, fo.name, fo.path, fo.created_by, cu.username AS created_by_name,
  fo.created_at, fo.trashed_at, fo.trashed_by, fo.trashed_with`;
const FOLDER_FROM = `folders fo LEFT JOIN users cu ON cu.id = fo.created_by`;

function toFolder(r: RawFolder, canEdit: boolean): Folder {
  return {
    id: r.id,
    serverId: r.space_id,
    parentId: r.parent_id,
    name: r.name,
    path: r.path,
    createdBy: r.created_by ? { id: r.created_by, name: r.created_by_name ?? "Unknown" } : null,
    createdAt: r.created_at,
    trashedAt: r.trashed_at,
    trashedBy: r.trashed_by,
    trashedWith: r.trashed_with,
    canEdit,
  };
}

/** SQL: `col` is the path `p` or inside it, ignoring case. `p` is a text expression. */
export function inPath(col: string, p: string): string {
  return `(lower(${col}) = lower(${p}) OR lower(left(${col}, length(${p}) + 1)) = lower(${p}) || '/')`;
}

type RawInfo = {
  id: string; space_id: string; guild_id: string; space_owner_id: string; parent_id: string | null; name: string;
  path: string; created_by: string | null; trashed_at: string | null; trashed_by: string | null; trashed_with: string | null;
};

const toInfo = (r: RawInfo): FolderInfo => ({
  id: r.id,
  spaceId: r.space_id,
  guildId: r.guild_id,
  spaceOwnerId: r.space_owner_id,
  parentId: r.parent_id,
  name: r.name,
  path: r.path,
  createdBy: r.created_by,
  trashedAt: r.trashed_at,
  trashedBy: r.trashed_by,
  trashedWith: r.trashed_with,
});

async function readInfo(c: Queryable, folderId: string): Promise<FolderInfo | null> {
  const { rows } = await c.query(
    `SELECT fo.id, fo.space_id, sp.guild_id, sp.owner_id AS space_owner_id, fo.parent_id, fo.name, fo.path, fo.created_by,
            fo.trashed_at, fo.trashed_by, fo.trashed_with
     FROM folders fo JOIN spaces sp ON sp.id = fo.space_id WHERE fo.id = $1`,
    [folderId]
  );
  const r = rows[0] as RawInfo | undefined;
  return r ? toInfo(r) : null;
}

/** A folder, live or in Trash, with its server; null when there is no such row. */
export async function getFolder(folderId: string): Promise<FolderInfo | null> {
  const rows = await dbQuery<RawInfo>(
    `SELECT fo.id, fo.space_id, sp.guild_id, sp.owner_id AS space_owner_id, fo.parent_id, fo.name, fo.path, fo.created_by,
            fo.trashed_at, fo.trashed_by, fo.trashed_with
     FROM folders fo JOIN spaces sp ON sp.id = fo.space_id WHERE fo.id = $1`,
    [folderId]
  );
  return rows[0] ? toInfo(rows[0]) : null;
}

/** A live folder in a server where the user is an active member; null otherwise (nothing is said about it). */
export async function liveFolderFor(userId: string, folderId: string): Promise<FolderInfo | null> {
  const f = await getFolder(folderId);
  if (!f || f.trashedAt) return null;
  const m = await getMembership(f.spaceId, userId);
  return m?.status === "active" ? f : null;
}

async function readFolder(c: Queryable, folderId: string, canEdit: boolean): Promise<Folder> {
  const { rows } = await c.query(`SELECT ${FOLDER_COLS} FROM ${FOLDER_FROM} WHERE fo.id = $1`, [folderId]);
  return toFolder(rows[0] as RawFolder, canEdit);
}

/** Locks a server for folder changes (see lockSpaceOfGuild in db.ts). */
async function lockSpace(c: Queryable, spaceId: string, mode: "share" | "update"): Promise<void> {
  await c.query(`SELECT id FROM spaces WHERE id = $1 ${mode === "share" ? "FOR SHARE" : "FOR UPDATE"}`, [spaceId]);
}

/**
 * Whether `userId` may rename, move or delete this live folder without being
 * the server's owner: nothing inside it (itself included) belongs to someone
 * else. A live file is someone else's unless they uploaded it; a folder is
 * someone else's when another user made it (folders made by the backfill
 * belong to nobody).
 */
async function ownsEverythingIn(c: Queryable, f: FolderInfo, userId: string): Promise<boolean> {
  const { rows } = await c.query(
    `SELECT NOT (
       EXISTS (SELECT 1 FROM files xf
               WHERE xf.guild_id = $1::text AND xf.deleted_at IS NULL AND xf.trashed_at IS NULL
                 AND xf.owner_id IS DISTINCT FROM $3::text AND ${inPath("xf.folder", "$2::text")})
       OR EXISTS (SELECT 1 FROM folders xd
                  WHERE xd.space_id = $4::text AND xd.trashed_at IS NULL
                    AND xd.created_by IS NOT NULL AND xd.created_by <> $3::text AND ${inPath("xd.path", "$2::text")})
     ) AS ok`,
    [f.guildId, f.path, userId, f.spaceId]
  );
  return (rows[0] as { ok?: boolean } | undefined)?.ok === true;
}

/**
 * The live folders of a server, sorted by path. canEdit is worked out for all
 * of them at once: a folder is blocked for a member when anything of someone
 * else's is in it or below it.
 */
export async function listFolders(userId: string, spaceId: string, spaceOwnerId: string): Promise<Folder[]> {
  const rows = await dbQuery<RawFolder & { lp: string; starred: boolean }>(
    `SELECT ${FOLDER_COLS}, lower(fo.path) AS lp,
            EXISTS (SELECT 1 FROM stars st WHERE st.user_id = $2 AND st.item_kind = 'folder' AND st.item_id = fo.id) AS starred
     FROM ${FOLDER_FROM}
     WHERE fo.space_id = $1 AND fo.trashed_at IS NULL
     ORDER BY lower(fo.path), fo.path`,
    [spaceId, userId]
  );
  const out = (r: RawFolder & { starred: boolean }, canEdit: boolean): Folder => ({ ...toFolder(r, canEdit), starred: r.starred === true });
  if (spaceOwnerId === userId) return rows.map((r) => out(r, true));
  const others = await dbQuery<{ lp: string }>(
    `SELECT DISTINCT lower(f.folder) AS lp FROM files f JOIN spaces s ON s.guild_id = f.guild_id
     WHERE s.id = $1 AND f.deleted_at IS NULL AND f.trashed_at IS NULL AND f.folder <> ''
       AND f.owner_id IS DISTINCT FROM $2`,
    [spaceId, userId]
  );
  const blocked = new Set<string>();
  const block = (lp: string) => {
    for (const p of pathPrefixes(lp)) blocked.add(p);
  };
  for (const o of others) block(o.lp);
  for (const r of rows) if (r.created_by && r.created_by !== userId) block(r.lp);
  return rows.map((r) => out(r, !blocked.has(r.lp)));
}

export type FolderResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string; folder?: Folder };

export const FOLDER_NOT_FOUND_MESSAGE = "Folder not found";
export const FOLDER_EXISTS_MESSAGE = "There's already a folder with that name here";
export const FOLDER_INTO_ITSELF_MESSAGE = "A folder can't be moved into itself";
export const FOLDER_PATH_TOO_LONG_MESSAGE = `That would make a folder path longer than ${MAX_FOLDER_PATH} characters`;

/** A new empty folder in a server (at the top, or in a live parent). Any active member may make one. */
export async function createFolder(
  userId: string,
  spaceId: string,
  parentId: string | null,
  name: string
): Promise<FolderResult<Folder>> {
  return withTx(async (c) => {
    await lockSpace(c, spaceId, "share");
    let parent: { id: string; path: string } | null = null;
    if (parentId) {
      const { rows } = await c.query(
        `SELECT id, path FROM folders WHERE id = $1 AND space_id = $2 AND trashed_at IS NULL`,
        [parentId, spaceId]
      );
      parent = (rows[0] as { id: string; path: string } | undefined) ?? null;
      if (!parent) return { ok: false, status: 404, error: FOLDER_NOT_FOUND_MESSAGE };
    }
    const path = parent ? `${parent.path}/${name}` : name;
    if (pathLength(path) > MAX_FOLDER_PATH) return { ok: false, status: 400, error: FOLDER_PATH_TOO_LONG_MESSAGE };
    const { rows } = await c.query(
      `INSERT INTO folders (id, space_id, parent_id, name, path, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (space_id, (lower(path))) WHERE trashed_at IS NULL DO NOTHING
       RETURNING id`,
      [newFolderId(), spaceId, parent?.id ?? null, name, path, userId, new Date().toISOString()]
    );
    const made = rows[0] as { id: string } | undefined;
    if (!made) {
      const { rows: same } = await c.query(
        `SELECT id FROM folders WHERE space_id = $1 AND trashed_at IS NULL AND lower(path) = lower($2)`,
        [spaceId, path]
      );
      const id = (same[0] as { id: string } | undefined)?.id;
      return { ok: false, status: 409, error: FOLDER_EXISTS_MESSAGE, ...(id ? { folder: await readFolder(c, id, false) } : {}) };
    }
    return { ok: true, value: await readFolder(c, made.id, true) };
  });
}

/**
 * Reads a live folder and locks its server for a change that rewrites paths.
 * Then checks the caller may change it: the server's owner, or someone who
 * owns everything in it.
 */
async function lockForChange(
  c: PoolClient,
  folderId: string,
  userId: string
): Promise<{ ok: true; f: FolderInfo } | { ok: false; status: number; error: string }> {
  const first = await readInfo(c, folderId);
  if (!first || first.trashedAt) return { ok: false, status: 404, error: FOLDER_NOT_FOUND_MESSAGE };
  await lockSpace(c, first.spaceId, "update");
  const f = await readInfo(c, folderId); // as it is now that nobody else can change it
  if (!f || f.trashedAt) return { ok: false, status: 404, error: FOLDER_NOT_FOUND_MESSAGE };
  if (f.spaceOwnerId !== userId && !(await ownsEverythingIn(c, f, userId))) {
    return {
      ok: false,
      status: 403,
      error: "This folder holds other people's files or folders: only the server's owner can do that.",
    };
  }
  return { ok: true, f };
}

/**
 * Renames and/or moves a live folder (parentId null: to the top level). The
 * folder, every live folder inside it and every live file inside it get the
 * new path, in one transaction. Moving between servers isn't possible: the
 * pieces live in that server's Discord channel.
 */
export async function renameOrMoveFolder(
  userId: string,
  folderId: string,
  patch: { name?: string; parentId?: string | null }
): Promise<FolderResult<{ folder: Folder; files: number }>> {
  return withTx(async (c) => {
    const locked = await lockForChange(c, folderId, userId);
    if (!locked.ok) return locked;
    const f = locked.f;
    let parent: { id: string; path: string } | null =
      f.parentId ? { id: f.parentId, path: parentPath(f.path) } : null;
    if (patch.parentId === null) parent = null;
    else if (patch.parentId !== undefined) {
      const { rows } = await c.query(
        `SELECT id, path, ${inPath("path", "$3::text")} AS inside FROM folders
         WHERE id = $1 AND space_id = $2 AND trashed_at IS NULL`,
        [patch.parentId, f.spaceId, f.path]
      );
      const p = rows[0] as { id: string; path: string; inside: boolean } | undefined;
      if (!p) return { ok: false, status: 404, error: "The folder to move it into wasn't found" };
      if (p.inside) return { ok: false, status: 400, error: FOLDER_INTO_ITSELF_MESSAGE };
      parent = { id: p.id, path: p.path };
    }
    const name = patch.name ?? f.name;
    const path = parent ? `${parent.path}/${name}` : name;
    if (path === f.path && name === f.name) return { ok: true, value: { folder: await readFolder(c, f.id, true), files: 0 } };

    const { rows: clash } = await c.query(
      `SELECT id FROM folders WHERE space_id = $1 AND trashed_at IS NULL AND lower(path) = lower($2) AND id <> $3`,
      [f.spaceId, path, f.id]
    );
    if (clash.length > 0) return { ok: false, status: 409, error: FOLDER_EXISTS_MESSAGE };

    const { rows: longest } = await c.query(
      `SELECT GREATEST(
         (SELECT max(length(path)) FROM folders WHERE space_id = $1 AND trashed_at IS NULL AND ${inPath("path", "$3::text")}),
         (SELECT max(length(folder)) FROM files WHERE guild_id = $2 AND deleted_at IS NULL AND trashed_at IS NULL
            AND ${inPath("folder", "$3::text")})
       ) AS n`,
      [f.spaceId, f.guildId, f.path]
    );
    const n = Number((longest[0] as { n: number | string | null } | undefined)?.n ?? 0);
    if (n - pathLength(f.path) + pathLength(path) > MAX_FOLDER_PATH) {
      return { ok: false, status: 400, error: FOLDER_PATH_TOO_LONG_MESSAGE };
    }

    await c.query(
      `UPDATE folders SET
         path = $3::text || substr(path, length($2::text) + 1),
         name = CASE WHEN id = $4 THEN $5::text ELSE name END,
         parent_id = CASE WHEN id = $4 THEN $6::text ELSE parent_id END
       WHERE space_id = $1 AND trashed_at IS NULL AND (id = $4 OR lower(left(path, length($2::text) + 1)) = lower($2::text) || '/')`,
      [f.spaceId, f.path, path, f.id, name, parent?.id ?? null]
    );
    const { rows: moved } = await c.query(
      `UPDATE files SET folder = $3::text || substr(folder, length($2::text) + 1)
       WHERE guild_id = $1 AND deleted_at IS NULL AND trashed_at IS NULL AND ${inPath("folder", "$2::text")}
       RETURNING id`,
      [f.guildId, f.path, path]
    );
    return { ok: true, value: { folder: await readFolder(c, f.id, true), files: moved.length } };
  });
}

/**
 * Sends a live folder to Trash with everything live inside it: each row gets
 * trashed_at, trashed_by and trashed_with = this folder, so a restore brings
 * back exactly what this delete took. Files already in Trash keep their own.
 * Old clients never see trashed files (the lists skip them).
 */
export async function trashFolder(
  userId: string,
  folderId: string,
  now = new Date().toISOString()
): Promise<FolderResult<{ folders: number; files: number }>> {
  return withTx(async (c) => {
    const locked = await lockForChange(c, folderId, userId);
    if (!locked.ok) return locked;
    const f = locked.f;
    const { rows: folders } = await c.query(
      `UPDATE folders SET trashed_at = $3, trashed_by = $4, trashed_with = $5
       WHERE space_id = $1 AND trashed_at IS NULL AND (id = $5 OR lower(left(path, length($2::text) + 1)) = lower($2::text) || '/')
       RETURNING id`,
      [f.spaceId, f.path, now, userId, f.id]
    );
    const { rows: files } = await c.query(
      `UPDATE files SET trashed_at = $3, trashed_by = $4, trashed_with = $5
       WHERE guild_id = $1 AND deleted_at IS NULL AND trashed_at IS NULL AND ${inPath("folder", "$2::text")}
       RETURNING id`,
      [f.guildId, f.path, now, userId, f.id]
    );
    return { ok: true, value: { folders: folders.length, files: files.length } };
  });
}

// ── Trash (F3, decision R-D7) ─────────────────────────────────────────────────

/** How long things stay in Trash before their pieces leave Discord. */
export const TRASH_DAYS = 30;

/** A file in Trash, as the lists return it. */
export interface TrashedFileEntry extends VaultFileEntry {
  trashedAt: string;
  trashedBy: string | null;
  trashedWith: string | null;
}

/**
 * The files in Trash this user may restore or delete for good: their own
 * uploads, and anything in a server they own. Newest first.
 */
export async function listTrashedFiles(userId: string, serverId: string | null = null): Promise<TrashedFileEntry[]> {
  const rows = await dbQuery<{
    manifest_json: string; owner_id: string | null; guild_id: string; webhook_id: string | null; created_at: string;
    folder: string; space_id: string | null; space_owner_id: string | null; uploader_name: string | null;
    trashed_at: string; trashed_by: string | null; trashed_with: string | null;
  }>(
    `SELECT f.manifest_json, f.owner_id, f.guild_id, f.webhook_id, f.created_at, f.folder,
            sp.id AS space_id, sp.owner_id AS space_owner_id, u.username AS uploader_name,
            f.trashed_at, f.trashed_by, f.trashed_with
     FROM files f
     LEFT JOIN spaces sp ON sp.guild_id = f.guild_id
     LEFT JOIN users u ON u.id = f.owner_id
     WHERE f.deleted_at IS NULL AND f.trashed_at IS NOT NULL
       AND (f.owner_id = $1 OR sp.owner_id = $1)
       AND ($2::text IS NULL OR sp.id = $2::text)
     ORDER BY f.trashed_at DESC, f.id`,
    [userId, serverId]
  );
  return rows.map((r) => ({
    manifest: JSON.parse(r.manifest_json) as Manifest,
    ownerId: r.owner_id,
    guildId: r.guild_id,
    webhookId: r.webhook_id,
    createdAt: r.created_at,
    folder: r.folder ?? "",
    serverId: r.space_id ?? null,
    spaceOwnerId: r.space_owner_id ?? null,
    uploaderName: r.uploader_name ?? null,
    folderId: null,
    trashedAt: r.trashed_at,
    trashedBy: r.trashed_by,
    trashedWith: r.trashed_with,
  }));
}

/** SQL: may restore or delete this trashed folder for good. $1 is the user. */
const MANAGES_TRASHED = `(sp.owner_id = $1 OR (fo.trashed_by = $1 AND EXISTS (
  SELECT 1 FROM space_members tm WHERE tm.space_id = fo.space_id AND tm.user_id = $1 AND tm.status = 'active')))`;

/**
 * The folders this user deleted that are still in Trash (in a server where
 * they are still an active member), and every deleted folder in servers they
 * own. Only the folders that were deleted themselves, not those that went
 * with them.
 */
export async function listTrashedFolders(userId: string, serverId: string | null = null): Promise<Folder[]> {
  const rows = await dbQuery<RawFolder>(
    `SELECT ${FOLDER_COLS} FROM ${FOLDER_FROM} JOIN spaces sp ON sp.id = fo.space_id
     WHERE fo.trashed_at IS NOT NULL AND fo.trashed_with = fo.id AND ${MANAGES_TRASHED}
       AND ($2::text IS NULL OR fo.space_id = $2::text)
     ORDER BY fo.trashed_at DESC, fo.id`,
    [userId, serverId]
  );
  return rows.map((r) => toFolder(r, true));
}

/** Whether this user may restore or delete for good this deleted folder. */
export async function managesTrashedFolder(userId: string, folderId: string): Promise<boolean> {
  const rows = await dbQuery<{ ok: boolean }>(
    `SELECT ${MANAGES_TRASHED} AS ok FROM folders fo JOIN spaces sp ON sp.id = fo.space_id
     WHERE fo.id = $2 AND fo.trashed_at IS NOT NULL AND fo.trashed_with = fo.id`,
    [userId, folderId]
  );
  return rows[0]?.ok === true;
}

/** Sends live files to Trash on their own. Returns the ids that went. */
export async function trashFiles(userId: string, fileIds: string[], now = new Date().toISOString()): Promise<string[]> {
  if (fileIds.length === 0) return [];
  const rows = await dbQuery<{ id: string }>(
    `UPDATE files SET trashed_at = $2, trashed_by = $3, trashed_with = NULL
     WHERE id = ANY($1::text[]) AND deleted_at IS NULL AND trashed_at IS NULL
     RETURNING id`,
    [fileIds, now, userId]
  );
  const went = new Set(rows.map((r) => r.id));
  return fileIds.filter((id) => went.has(id));
}

/**
 * Brings one file back from Trash to its folder path. When that folder is
 * gone (deleted for good, or still in Trash), the path is made again, as an
 * upload would; for someone no longer an active member of the server, who
 * can't make folders there, the file goes to the top level instead. The
 * caller checked the user may (canEditFile).
 */
export async function restoreFile(userId: string, fileId: string): Promise<boolean> {
  return withTx(async (c) => {
    const { rows } = await c.query(
      `SELECT guild_id, folder FROM files WHERE id = $1 AND deleted_at IS NULL AND trashed_at IS NOT NULL`,
      [fileId]
    );
    const f = rows[0] as { guild_id: string | null; folder: string } | undefined;
    if (!f) return false;
    const spaceId = f.guild_id ? await lockSpaceOfGuild(c, f.guild_id, "share") : null;
    let folder = f.folder;
    if (spaceId && f.folder) {
      const { rows: member } = await c.query(
        `SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active'`,
        [spaceId, userId]
      );
      if (member.length > 0) {
        folder = (await ensureFolderPaths(c, spaceId, [f.folder], userId)).get(f.folder)!.path;
      } else {
        // only active members make folders: someone removed gets the folder if it's there, else the top level
        const { rows: there } = await c.query(
          `SELECT path FROM folders WHERE space_id = $1 AND trashed_at IS NULL AND lower(path) = lower($2)`,
          [spaceId, f.folder]
        );
        folder = (there[0] as { path: string } | undefined)?.path ?? "";
      }
    }
    await c.query(
      `UPDATE files SET trashed_at = NULL, trashed_by = NULL, trashed_with = NULL, purge_attempts = 0, purge_next_at = NULL,
         folder = $2 WHERE id = $1`,
      [fileId, folder]
    );
    return true;
  });
}

/** The next free name for a restored folder: "Name", then "Name (2)", "Name (3)"… within 64 characters. */
export function restoredName(name: string, n: number): string {
  if (n <= 1) return name;
  const suffix = ` (${n})`;
  const room = 64 - Array.from(suffix).length;
  return Array.from(name).slice(0, room).join("") + suffix;
}

/**
 * Brings a deleted folder back with exactly what its deletion took (rows with
 * trashed_with = this folder). It goes back into its parent when that is live,
 * else to the top level; a name taken meanwhile becomes "Name (2)". Paths
 * inside are rewritten to the new place in the same transaction.
 */
export async function restoreFolder(folderId: string): Promise<FolderResult<{ folder: Folder; files: number }>> {
  return withTx(async (c) => {
    const first = await readInfo(c, folderId);
    if (!first || !first.trashedAt) return { ok: false, status: 404, error: FOLDER_NOT_FOUND_MESSAGE };
    await lockSpace(c, first.spaceId, "update");
    const f = await readInfo(c, folderId);
    if (!f || !f.trashedAt) return { ok: false, status: 404, error: FOLDER_NOT_FOUND_MESSAGE };
    if (f.trashedWith !== f.id) {
      return { ok: false, status: 409, error: "This folder went to Trash with the folder it was in: restore that one." };
    }
    let parent: { id: string; path: string } | null = null;
    if (f.parentId) {
      const { rows } = await c.query(`SELECT id, path FROM folders WHERE id = $1 AND trashed_at IS NULL`, [f.parentId]);
      parent = (rows[0] as { id: string; path: string } | undefined) ?? null;
    }
    let name = f.name;
    let path = "";
    for (let n = 1; ; n++) {
      if (n > 100) return { ok: false, status: 409, error: FOLDER_EXISTS_MESSAGE };
      name = restoredName(f.name, n);
      path = parent ? `${parent.path}/${name}` : name;
      const { rows } = await c.query(
        `SELECT 1 FROM folders WHERE space_id = $1 AND trashed_at IS NULL AND lower(path) = lower($2)`,
        [f.spaceId, path]
      );
      if (rows.length === 0) break;
    }
    const { rows: longest } = await c.query(
      `SELECT GREATEST(
         (SELECT max(length(path)) FROM folders WHERE trashed_with = $1),
         (SELECT max(length(folder)) FROM files WHERE trashed_with = $1 AND deleted_at IS NULL)
       ) AS n`,
      [f.id]
    );
    const longestLen = Number((longest[0] as { n: number | string | null } | undefined)?.n ?? 0);
    if (longestLen - pathLength(f.path) + pathLength(path) > MAX_FOLDER_PATH) {
      return { ok: false, status: 400, error: FOLDER_PATH_TOO_LONG_MESSAGE };
    }
    await c.query(
      `UPDATE folders SET
         path = $3::text || substr(path, length($2::text) + 1),
         name = CASE WHEN id = $1 THEN $4::text ELSE name END,
         parent_id = CASE WHEN id = $1 THEN $5::text ELSE parent_id END,
         trashed_at = NULL, trashed_by = NULL, trashed_with = NULL
       WHERE trashed_with = $1`,
      [f.id, f.path, path, name, parent?.id ?? null]
    );
    const { rows: files } = await c.query(
      `UPDATE files SET folder = $3::text || substr(folder, length($2::text) + 1),
         trashed_at = NULL, trashed_by = NULL, trashed_with = NULL, purge_attempts = 0, purge_next_at = NULL
       WHERE trashed_with = $1 AND deleted_at IS NULL
       RETURNING id`,
      [f.id, f.path, path]
    );
    return { ok: true, value: { folder: await readFolder(c, f.id, true), files: files.length } };
  });
}

/** The files still in Trash that went there with this deleted folder. */
export async function trashedFileIdsOf(folderId: string): Promise<string[]> {
  const rows = await dbQuery<{ id: string }>(
    `SELECT id FROM files WHERE trashed_with = $1 AND trashed_at IS NOT NULL AND deleted_at IS NULL ORDER BY id`,
    [folderId]
  );
  return rows.map((r) => r.id);
}

/**
 * Forgets a deleted folder and the folders that went with it, once none of
 * their files is left in Trash. Returns whether it went.
 */
export async function forgetTrashedFolder(folderId: string): Promise<boolean> {
  const rows = await dbQuery<{ id: string }>(
    `DELETE FROM folders WHERE trashed_with = $1 AND trashed_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM files WHERE trashed_with = $1 AND trashed_at IS NOT NULL AND deleted_at IS NULL)
     RETURNING id`,
    [folderId]
  );
  return rows.length > 0;
}

/** Files that have been in Trash since before `cutoff`, oldest first. */
export async function expiredTrashFileIds(cutoff: string, limit: number, now = new Date().toISOString()): Promise<string[]> {
  // a file whose last try failed waits (purge_next_at), so it can't hold up the rest
  const rows = await dbQuery<{ id: string }>(
    `SELECT id FROM files WHERE trashed_at IS NOT NULL AND trashed_at < $1 AND deleted_at IS NULL
       AND (purge_next_at IS NULL OR purge_next_at <= $3::text)
     ORDER BY trashed_at ASC, id LIMIT $2`,
    [cutoff, limit, now]
  );
  return rows.map((r) => r.id);
}

/**
 * A purge couldn't remove this file's pieces now: try again later, waiting
 * twice as long each time (2 hours, 4, 8… at most a week). Returns the number
 * of tries so far.
 */
export async function notePurgeFailure(fileId: string, trashedAt: string, now = new Date().toISOString()): Promise<number> {
  const rows = await dbQuery<{ n: number }>(
    `UPDATE files SET purge_attempts = purge_attempts + 1,
       purge_next_at = to_char(($3::timestamptz + least(interval '1 hour' * power(2, purge_attempts + 1), interval '7 days'))
                               AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
     WHERE id = $1 AND trashed_at = $2::text AND deleted_at IS NULL
     RETURNING purge_attempts AS n`,
    [fileId, trashedAt, now]
  );
  return rows[0]?.n ?? 0;
}

/** Forgets folders in Trash since before `cutoff` whose files are all gone. Returns how many rows went. */
export async function forgetExpiredFolders(cutoff: string): Promise<number> {
  const rows = await dbQuery<{ id: string }>(
    `DELETE FROM folders fo WHERE fo.trashed_at IS NOT NULL AND fo.trashed_at < $1
       AND NOT EXISTS (SELECT 1 FROM files x
                       WHERE x.trashed_with = fo.trashed_with AND x.trashed_at IS NOT NULL AND x.deleted_at IS NULL)
     RETURNING fo.id`,
    [cutoff]
  );
  return rows.length;
}

// ── Files in the drive's own lists (starred, recent, search) ─────────────────
// The same columns and access rule as listVaultFiles: live files the user can
// see (their own, or in a server where they are an active member).

type RawEntry = {
  manifest_json: string; owner_id: string | null; guild_id: string; webhook_id: string | null; created_at: string;
  folder: string | null; space_id: string | null; space_owner_id: string | null; uploader_name: string | null;
  folder_id: string | null; starred: boolean;
};

/** Columns for toEntry. $1 must be the user. */
export const ENTRY_COLS = `f.manifest_json, f.owner_id, f.guild_id, f.webhook_id, f.created_at, f.folder,
  sp.id AS space_id, sp.owner_id AS space_owner_id, u.username AS uploader_name, efo.id AS folder_id,
  EXISTS (SELECT 1 FROM stars est WHERE est.user_id = $1 AND est.item_kind = 'file' AND est.item_id = f.id) AS starred`;
export const ENTRY_FROM = `files f
  LEFT JOIN spaces sp ON sp.guild_id = f.guild_id
  LEFT JOIN users u ON u.id = f.owner_id
  LEFT JOIN folders efo ON efo.space_id = sp.id AND efo.trashed_at IS NULL AND f.folder <> '' AND lower(efo.path) = lower(f.folder)`;
/** SQL: a live file $1 may see (a function: db.ts is only read when a query runs). */
export function liveVisibleFile(): string {
  return `f.deleted_at IS NULL AND f.trashed_at IS NULL AND (f.owner_id = $1 OR ${activeMemberOfGuild("$1", "f.guild_id")})`;
}

export function toEntry(r: RawEntry): VaultFileEntry {
  return {
    manifest: JSON.parse(r.manifest_json) as Manifest,
    ownerId: r.owner_id,
    guildId: r.guild_id,
    webhookId: r.webhook_id,
    createdAt: r.created_at,
    folder: r.folder ?? "",
    serverId: r.space_id ?? null,
    spaceOwnerId: r.space_owner_id ?? null,
    uploaderName: r.uploader_name ?? null,
    folderId: r.folder_id ?? null,
    starred: r.starred === true,
  };
}

/** Live folders in servers where $1 is an active member. */
const LIVE_VISIBLE_FOLDER = `fo.trashed_at IS NULL AND EXISTS (
  SELECT 1 FROM space_members vm WHERE vm.space_id = fo.space_id AND vm.user_id = $1 AND vm.status = 'active')`;

// ── Starred (F4) ─────────────────────────────────────────────────────────────

/**
 * Stars or unstars files and folders for this user. Only things they can see
 * (live, and theirs or in a server they're an active member of) get a star;
 * the others are returned as not found. Unstarring never needs access.
 */
export async function setStars(
  userId: string,
  items: { files: string[]; folders: string[] },
  on: boolean,
  now = new Date().toISOString()
): Promise<{ files: string[]; folders: string[]; missing: { files: string[]; folders: string[] } }> {
  if (!on) {
    await dbQuery(
      `DELETE FROM stars WHERE user_id = $1 AND (
         (item_kind = 'file' AND item_id = ANY($2::text[])) OR (item_kind = 'folder' AND item_id = ANY($3::text[])))`,
      [userId, items.files, items.folders]
    );
    return { files: items.files, folders: items.folders, missing: { files: [], folders: [] } };
  }
  const files = await dbQuery<{ id: string }>(
    `SELECT f.id FROM files f WHERE f.id = ANY($2::text[]) AND ${liveVisibleFile()}`,
    [userId, items.files]
  );
  const folders = await dbQuery<{ id: string }>(
    `SELECT fo.id FROM folders fo WHERE fo.id = ANY($2::text[]) AND ${LIVE_VISIBLE_FOLDER}`,
    [userId, items.folders]
  );
  const okFiles = new Set(files.map((r) => r.id));
  const okFolders = new Set(folders.map((r) => r.id));
  const kinds = [...[...okFiles].map(() => "file"), ...[...okFolders].map(() => "folder")];
  const ids = [...okFiles, ...okFolders];
  if (ids.length > 0) {
    await dbQuery(
      `INSERT INTO stars (user_id, item_kind, item_id, created_at)
       SELECT $1::text, k, i, $4::text FROM unnest($2::text[], $3::text[]) AS x(k, i)
       ON CONFLICT (user_id, item_kind, item_id) DO NOTHING`,
      [userId, kinds, ids, now]
    );
  }
  return {
    files: items.files.filter((id) => okFiles.has(id)),
    folders: items.folders.filter((id) => okFolders.has(id)),
    missing: { files: items.files.filter((id) => !okFiles.has(id)), folders: items.folders.filter((id) => !okFolders.has(id)) },
  };
}

/** What the user starred that they can still see, newest star first. Trashed things wait in Trash, unstarred-looking. */
export async function listStarred(userId: string): Promise<{ files: VaultFileEntry[]; folders: Folder[] }> {
  const files = await dbQuery<RawEntry>(
    `SELECT ${ENTRY_COLS} FROM ${ENTRY_FROM} JOIN stars s ON s.item_id = f.id AND s.user_id = $1 AND s.item_kind = 'file'
     WHERE ${liveVisibleFile()}
     ORDER BY s.created_at DESC, f.id`,
    [userId]
  );
  const folders = await dbQuery<RawFolder>(
    `SELECT ${FOLDER_COLS} FROM ${FOLDER_FROM} JOIN stars s ON s.item_id = fo.id AND s.user_id = $1 AND s.item_kind = 'folder'
     WHERE ${LIVE_VISIBLE_FOLDER}
     ORDER BY s.created_at DESC, fo.id`,
    [userId]
  );
  // canEdit isn't worked out here (it needs the folder's contents); GET /api/v2/folders has it
  return { files: files.map(toEntry), folders: folders.map((r) => ({ ...toFolder(r, false), starred: true })) };
}

// ── Recent (F4) ──────────────────────────────────────────────────────────────

/** How many recent files are kept per user. */
export const MAX_RECENTS = 200;

/** Notes that the user opened or downloaded a file (the caller checked they may see it). Keeps the newest 200. */
export async function recordRecent(userId: string, fileId: string, now = new Date().toISOString()): Promise<void> {
  await dbQuery(
    `INSERT INTO recents (user_id, file_id, opened_at) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, file_id) DO UPDATE SET opened_at = EXCLUDED.opened_at`,
    [userId, fileId, now]
  );
  await dbQuery(
    `DELETE FROM recents WHERE user_id = $1 AND file_id NOT IN (
       SELECT file_id FROM recents WHERE user_id = $1 ORDER BY opened_at DESC, file_id LIMIT ${MAX_RECENTS})`,
    [userId]
  );
}

/** The files the user opened lately that they can still see, newest first. */
export async function listRecent(userId: string, limit = 50): Promise<Array<VaultFileEntry & { openedAt: string }>> {
  const rows = await dbQuery<RawEntry & { opened_at: string }>(
    `SELECT ${ENTRY_COLS}, r.opened_at FROM ${ENTRY_FROM} JOIN recents r ON r.file_id = f.id AND r.user_id = $1
     WHERE ${liveVisibleFile()}
     ORDER BY r.opened_at DESC, f.id LIMIT $2`,
    [userId, Math.max(1, Math.min(MAX_RECENTS, Math.floor(limit)))]
  );
  return rows.map((r) => ({ ...toEntry(r), openedAt: r.opened_at }));
}

// ── Search (F5) ──────────────────────────────────────────────────────────────

export type SearchHit =
  | { kind: "file"; score: number; file: VaultFileEntry }
  | { kind: "folder"; score: number; folder: Folder };

/**
 * Files and folders the user can see, across their servers, matching the
 * text (in a file's name or folder path, or a folder's name) and the filters.
 * Best matches first: the name containing the text, then starting with it,
 * then the path; with pg_trgm also how close a word of the name is to the
 * text, so a typo still finds it. Then newest first.
 */
export async function searchDrive(userId: string, q: SearchQuery): Promise<{ mode: "trgm" | "ilike"; hits: SearchHit[] }> {
  const mode = await searchMode();

  // files
  const fp: unknown[] = [userId];
  const fv = (v: unknown) => `$${fp.push(v)}`;
  const fWhere = [liveVisibleFile()];
  let fScore = "0";
  if (q.q) {
    const pat = fv(containsPattern(q.q));
    const text = fv(q.q);
    const inName = `lower(f.title) LIKE lower(${pat}::text)`;
    const inPath = `lower(f.folder) LIKE lower(${pat}::text)`;
    const starts = `left(lower(f.title), length(${text}::text)) = lower(${text}::text)`;
    if (mode === "trgm") {
      fWhere.push(`(${inName} OR ${inPath} OR lower(${text}::text) <% lower(f.title))`);
      fScore = `((CASE WHEN ${inName} THEN 3 ELSE 0 END) + (CASE WHEN ${starts} THEN 1 ELSE 0 END)
        + (CASE WHEN ${inPath} THEN 1 ELSE 0 END) + word_similarity(lower(${text}::text), lower(f.title)))`;
    } else {
      fWhere.push(`(${inName} OR ${inPath})`);
      fScore = `((CASE WHEN ${inName} THEN 3 ELSE 0 END) + (CASE WHEN ${starts} THEN 1 ELSE 0 END)
        + (CASE WHEN ${inPath} THEN 1 ELSE 0 END))`;
    }
  }
  const typeCond = fileTypeCondition(q.type);
  if (typeCond) fWhere.push(typeCond);
  if (q.serverId) fWhere.push(`sp.id = ${fv(q.serverId)}::text`);
  if (q.uploader) fWhere.push(`f.owner_id = ${fv(q.uploader)}::text`);
  if (q.after) fWhere.push(`f.created_at >= ${fv(q.after)}::text`);
  if (q.before) fWhere.push(`f.created_at < ${fv(q.before)}::text`);
  if (q.minSize !== null) fWhere.push(`f.size >= ${fv(q.minSize)}::bigint`);
  if (q.maxSize !== null) fWhere.push(`f.size <= ${fv(q.maxSize)}::bigint`);
  const files = await dbQuery<RawEntry & { score: number | string }>(
    `SELECT ${ENTRY_COLS}, ${fScore} AS score FROM ${ENTRY_FROM}
     WHERE ${fWhere.join(" AND ")}
     ORDER BY score DESC, f.created_at DESC, f.id
     LIMIT ${fv(q.limit)}::int`,
    fp
  );

  // folders
  let folders: Array<RawFolder & { score: number | string; starred: boolean }> = [];
  if (foldersCanMatch(q)) {
    const dp: unknown[] = [userId];
    const dv = (v: unknown) => `$${dp.push(v)}`;
    const dWhere = [LIVE_VISIBLE_FOLDER];
    let dScore = "0";
    if (q.q) {
      const pat = dv(containsPattern(q.q));
      const text = dv(q.q);
      const inName = `lower(fo.name) LIKE lower(${pat}::text)`;
      const starts = `left(lower(fo.name), length(${text}::text)) = lower(${text}::text)`;
      if (mode === "trgm") {
        dWhere.push(`(${inName} OR lower(${text}::text) <% lower(fo.name))`);
        dScore = `((CASE WHEN ${inName} THEN 3 ELSE 0 END) + (CASE WHEN ${starts} THEN 1 ELSE 0 END)
          + word_similarity(lower(${text}::text), lower(fo.name)))`;
      } else {
        dWhere.push(inName);
        dScore = `((CASE WHEN ${inName} THEN 3 ELSE 0 END) + (CASE WHEN ${starts} THEN 1 ELSE 0 END))`;
      }
    }
    if (q.serverId) dWhere.push(`fo.space_id = ${dv(q.serverId)}::text`);
    if (q.uploader) dWhere.push(`fo.created_by = ${dv(q.uploader)}::text`);
    if (q.after) dWhere.push(`fo.created_at >= ${dv(q.after)}::text`);
    if (q.before) dWhere.push(`fo.created_at < ${dv(q.before)}::text`);
    folders = await dbQuery<RawFolder & { score: number | string; starred: boolean }>(
      `SELECT ${FOLDER_COLS}, ${dScore} AS score,
              EXISTS (SELECT 1 FROM stars st WHERE st.user_id = $1 AND st.item_kind = 'folder' AND st.item_id = fo.id) AS starred
       FROM ${FOLDER_FROM}
       WHERE ${dWhere.join(" AND ")}
       ORDER BY score DESC, lower(fo.path), fo.id
       LIMIT ${dv(q.limit)}::int`,
      dp
    );
  }

  const hits: SearchHit[] = [
    ...folders.map((r): SearchHit => ({ kind: "folder", score: Number(r.score), folder: { ...toFolder(r, false), starred: r.starred === true } })),
    ...files.map((r): SearchHit => ({ kind: "file", score: Number(r.score), file: toEntry(r) })),
  ];
  // stable: at the same score, folders before files, each in its own order
  hits.sort((a, b) => b.score - a.score);
  return { mode, hits: hits.slice(0, q.limit) };
}

// ── Folder uploads (F2) ──────────────────────────────────────────────────────

export interface BatchPlan {
  /** Where the upload goes: a folder, or null for the top of the server */
  parent: { id: string; path: string } | null;
  /** Every folder of the upload, below parent, parents first, with created = new now */
  folders: Array<{ id: string; path: string; created: boolean }>;
  /** Each file as sent, with the folder to upload it into (send `folder` with the upload) */
  files: Array<{
    path: string;
    name: string;
    folder: string;
    folderId: string | null;
    size: number;
    /** A live file with this name is already in that folder (a resumed or repeated upload) */
    existing: { fileId: string; size: number } | null;
  }>;
  totals: { files: number; bytes: number; folders: number; newFolders: number };
}

/**
 * Makes the folders of an announced folder upload, in one transaction, and
 * says where each file goes. Existing folders are used whatever their case
 * ("THE SERIES" goes into "The Series"). The caller checked the user may
 * upload into the server.
 */
export async function prepareBatchUpload(
  userId: string,
  spaceId: string,
  guildId: string,
  batch: Batch
): Promise<FolderResult<BatchPlan>> {
  return withTx(async (c) => {
    await lockSpace(c, spaceId, "share");
    let parent: { id: string; path: string } | null = null;
    if (batch.parentId) {
      const { rows } = await c.query(
        `SELECT id, path FROM folders WHERE id = $1 AND space_id = $2 AND trashed_at IS NULL`,
        [batch.parentId, spaceId]
      );
      parent = (rows[0] as { id: string; path: string } | undefined) ?? null;
      if (!parent) return { ok: false, status: 404, error: FOLDER_NOT_FOUND_MESSAGE };
    }
    const full = (dir: string) => (parent ? `${parent.path}/${dir}` : dir);
    for (const d of batch.dirs) {
      if (pathLength(full(d)) > MAX_FOLDER_PATH) {
        return { ok: false, status: 400, error: `${FOLDER_PATH_TOO_LONG_MESSAGE}: ${full(d)}` };
      }
    }
    const ensured = await ensureFolderPaths(c, spaceId, batch.dirs.map(full), userId);

    const folders = new Map<string, { id: string; path: string; created: boolean }>();
    for (const d of batch.dirs) {
      for (const p of pathPrefixes(d)) {
        const e = ensured.get(full(p))!;
        if (!folders.has(e.id)) folders.set(e.id, { id: e.id, path: e.path, created: e.created });
      }
    }
    const placed = batch.files.map((f) => {
      const e = f.dir ? ensured.get(full(f.dir))! : null;
      return { f, folder: e ? e.path : parent?.path ?? "", folderId: e ? e.id : parent?.id ?? null };
    });

    const key = (folder: string, title: string) => `${folder.toLowerCase()}\u0000${title.toLowerCase()}`;
    const { rows: there } = await c.query(
      `SELECT id, title, folder, size FROM files
       WHERE guild_id = $1 AND deleted_at IS NULL AND trashed_at IS NULL
         AND lower(folder) = ANY($2::text[]) AND lower(title) = ANY($3::text[])
       ORDER BY created_at, id`,
      [guildId, [...new Set(placed.map((p) => p.folder.toLowerCase()))], [...new Set(placed.map((p) => p.f.name.toLowerCase()))]]
    );
    const existing = new Map<string, { fileId: string; size: number }>();
    for (const r of there as Array<{ id: string; title: string; folder: string; size: string | number }>) {
      const k = key(r.folder, r.title);
      if (!existing.has(k)) existing.set(k, { fileId: r.id, size: Number(r.size) });
    }

    const list = [...folders.values()].sort((a, b) => (a.path.toLowerCase() < b.path.toLowerCase() ? -1 : 1));
    return {
      ok: true,
      value: {
        parent,
        folders: list,
        files: placed.map(({ f, folder, folderId }) => ({
          path: f.given, name: f.name, folder, folderId, size: f.size, existing: existing.get(key(folder, f.name)) ?? null,
        })),
        totals: {
          files: batch.files.length,
          bytes: batch.files.reduce((n, f) => n + f.size, 0),
          folders: list.length,
          newFolders: list.filter((f) => f.created).length,
        },
      },
    };
  });
}
