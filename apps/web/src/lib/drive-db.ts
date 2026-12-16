// The drive's tables (docs/redesign/PLAN.md, "Data and API"): folders as rows,
// Trash, stars, recents and search. The schema is made in db.ts with the rest;
// this file holds the queries. Every folder change that rewrites paths runs in
// one transaction holding its server's lock, so files.folder (what old clients
// read and write) always names a live folder.

import type { PoolClient } from "pg";
import { dbQuery, newFolderId, withTx, type Queryable } from "./db";
import { MAX_FOLDER_PATH, parentPath, pathLength, pathPrefixes } from "./folders";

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
  /** May rename, move and delete it: the server's owner, or anyone whose own things are all that's in it */
  canEdit: boolean;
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
  trashedWith: string | null;
}

type RawFolder = {
  id: string; space_id: string; parent_id: string | null; name: string; path: string; created_by: string | null;
  created_by_name: string | null; created_at: string; trashed_at: string | null; trashed_by: string | null;
};

const FOLDER_COLS = `fo.id, fo.space_id, fo.parent_id, fo.name, fo.path, fo.created_by, cu.username AS created_by_name,
  fo.created_at, fo.trashed_at, fo.trashed_by`;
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
    canEdit,
  };
}

/** SQL: `col` is the path `p` or inside it, ignoring case. `p` is a text expression. */
export function inPath(col: string, p: string): string {
  return `(lower(${col}) = lower(${p}) OR lower(left(${col}, length(${p}) + 1)) = lower(${p}) || '/')`;
}

type RawInfo = {
  id: string; space_id: string; guild_id: string; space_owner_id: string; parent_id: string | null; name: string;
  path: string; created_by: string | null; trashed_at: string | null; trashed_with: string | null;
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
  trashedWith: r.trashed_with,
});

async function readInfo(c: Queryable, folderId: string): Promise<FolderInfo | null> {
  const { rows } = await c.query(
    `SELECT fo.id, fo.space_id, sp.guild_id, sp.owner_id AS space_owner_id, fo.parent_id, fo.name, fo.path, fo.created_by,
            fo.trashed_at, fo.trashed_with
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
            fo.trashed_at, fo.trashed_with
     FROM folders fo JOIN spaces sp ON sp.id = fo.space_id WHERE fo.id = $1`,
    [folderId]
  );
  return rows[0] ? toInfo(rows[0]) : null;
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
  const rows = await dbQuery<RawFolder & { lp: string }>(
    `SELECT ${FOLDER_COLS}, lower(fo.path) AS lp FROM ${FOLDER_FROM}
     WHERE fo.space_id = $1 AND fo.trashed_at IS NULL
     ORDER BY lower(fo.path), fo.path`,
    [spaceId]
  );
  if (spaceOwnerId === userId) return rows.map((r) => toFolder(r, true));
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
  return rows.map((r) => toFolder(r, !blocked.has(r.lp)));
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
