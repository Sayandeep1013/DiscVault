import { randomBytes } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import type { Manifest } from "@discvault/core";
import { decryptToken } from "./crypto";
import { pathPrefixes } from "./folders";
import { hashToken } from "./token-hash";
import type { DiscVaultConfig } from "./config";

export interface BotConfig {
  id: string;
  userId: string;
  guildId: string;
  guildName: string;
  botUsername: string;
  vaultChannelIds: string[];
  manifestChannelId: string;
  lastSyncedAt: string | null;
}

// A stored file as the library shows it: the manifest plus who may do what.
export interface FileEntry extends Manifest {
  _serverName: string;
  _guildId: string;
  /** The uploader, or the owner of the file's server */
  _canDelete: boolean;
  /** The server (space) the file is in; null for an old file whose guild has none */
  _serverId?: string | null;
  /** '' is the top level */
  _folder?: string;
  _uploader?: { id: string; name: string } | null;
  /** May rename and move it: the uploader, or the owner of the file's server */
  _canEdit?: boolean;
}

/** Anything that runs a query: the pool, or one connection inside a transaction. */
export interface Queryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

// ── Connection pool ────────────────────────────────────────────────────────────

let _pool: Pool | null = null;

function pool(): Pool {
  if (!_pool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    _pool = new Pool({
      connectionString: url,
      ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined,
      max: 5,
      idleTimeoutMillis: 60_000,       // keep connections alive longer
      connectionTimeoutMillis: 10_000, // fail fast if Neon is waking up
    });
    // Reset pool reference on any pool error so next request gets a fresh pool
    _pool.on("error", () => {
      _pool = null;
      _ready = false;
    });
  }
  return _pool;
}

// Retry a DB operation once if the connection was dead (Neon auto-suspend recovery)
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: unknown) {
    const msg = String(err);
    const isConnectionDrop =
      msg.includes("ECONNRESET") ||
      msg.includes("connection terminated") ||
      msg.includes("Connection terminated") ||
      msg.includes("timeout");
    if (isConnectionDrop) {
      _pool = null;
      _ready = false;
      await new Promise((r) => setTimeout(r, 800)); // wait for Neon to wake
      return fn(); // one retry
    }
    throw err;
  }
}

// Proxy that wraps every .query() call with withRetry.
// Must use .call(target, ...) to preserve `this` — without it pg's Pool.query throws.
function resilientPool(p: Pool): Pool {
  return new Proxy(p, {
    get(target, prop) {
      if (prop === "query") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (...args: any[]) => withRetry(() => (target.query as any).call(target, ...args));
      }
      return Reflect.get(target, prop);
    },
  }) as Pool;
}

let _ready = false;
async function db(): Promise<Pool> {
  if (!_ready) {
    await withRetry(() => pool().query(`
      CREATE TABLE IF NOT EXISTS users (
        id          TEXT PRIMARY KEY,
        username    TEXT NOT NULL,
        avatar      TEXT,
        created_at  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token       TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at  TEXT NOT NULL,
        source      TEXT NOT NULL DEFAULT 'web'
      );
      CREATE TABLE IF NOT EXISTS bot_configs (
        id                    TEXT PRIMARY KEY,
        user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        guild_id              TEXT NOT NULL,
        guild_name            TEXT NOT NULL DEFAULT '',
        bot_username          TEXT NOT NULL DEFAULT '',
        bot_token_encrypted   TEXT NOT NULL,
        vault_channel_ids     TEXT NOT NULL,
        manifest_channel_id   TEXT NOT NULL,
        created_at            TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS files (
        id            TEXT PRIMARY KEY,
        title         TEXT NOT NULL,
        filename      TEXT NOT NULL,
        size          BIGINT NOT NULL,
        mime_type     TEXT,
        total_chunks  INTEGER NOT NULL,
        file_sha256   TEXT NOT NULL,
        created_at    TEXT NOT NULL,
        manifest_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS upload_state (
        file_id       TEXT NOT NULL,
        chunk_index   INTEGER NOT NULL,
        status        TEXT NOT NULL,
        message_id    TEXT,
        channel_id    TEXT,
        chunk_sha256  TEXT,
        PRIMARY KEY (file_id, chunk_index)
      );
    `));
    // Add new columns to existing tables (safe on Neon — no-op if already present)
    await withRetry(() => pool().query(`
      ALTER TABLE bot_configs ADD COLUMN IF NOT EXISTS guild_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE bot_configs ADD COLUMN IF NOT EXISTS bot_username TEXT NOT NULL DEFAULT '';
      ALTER TABLE bot_configs ADD COLUMN IF NOT EXISTS last_synced_at TEXT;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS owner_id TEXT;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS guild_id TEXT;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS manifest_channel_id TEXT;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS manifest_message_id TEXT;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS deleted_at TEXT;
      CREATE INDEX IF NOT EXISTS files_guild_idx ON files (guild_id);
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS hashed BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_name TEXT;
      ALTER TABLE bot_configs ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'bot';
      ALTER TABLE bot_configs ADD COLUMN IF NOT EXISTS webhook_id TEXT;
      ALTER TABLE bot_configs ADD COLUMN IF NOT EXISTS webhook_token_encrypted TEXT;
      ALTER TABLE bot_configs ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS webhook_id TEXT;
      CREATE TABLE IF NOT EXISTS login_codes (
        code_hash   TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        challenge   TEXT NOT NULL,
        expires_at  TEXT NOT NULL
      );
    `));
    // Sessions used to be stored in plain text. Hash those rows in place, once;
    // rows written since are marked hashed and are left alone.
    await withRetry(() => pool().query(
      `UPDATE sessions SET token = encode(sha256(convert_to(token, 'UTF8')), 'hex'), hashed = true
       WHERE hashed = false`
    ));
    // Backfill the server of files saved before guild_id existed. Kept apart so a
    // bad legacy row can never stop the app from starting.
    try {
      await pool().query(
        `UPDATE files SET guild_id = (manifest_json::json->'chunks'->0->>'discordGuildId')
         WHERE guild_id IS NULL`
      );
    } catch (err) {
      console.error("[db] guild_id backfill failed:", err);
    }
    // Shared servers (docs/sharing/PLAN.md section 3): one server per guild, its
    // members, and invite codes (stored hashed). Folders are a path on the file row.
    await withRetry(() => pool().query(`
      CREATE TABLE IF NOT EXISTS spaces (
        id          TEXT PRIMARY KEY,
        guild_id    TEXT NOT NULL UNIQUE,
        name        TEXT NOT NULL,
        owner_id    TEXT NOT NULL REFERENCES users(id),
        created_at  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS space_members (
        space_id    TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role        TEXT NOT NULL DEFAULT 'member',
        status      TEXT NOT NULL DEFAULT 'active',
        joined_at   TEXT NOT NULL,
        PRIMARY KEY (space_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS space_members_user_idx ON space_members (user_id);
      CREATE TABLE IF NOT EXISTS space_invites (
        code_hash   TEXT PRIMARY KEY,
        code_hint   TEXT NOT NULL,
        space_id    TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        created_by  TEXT NOT NULL REFERENCES users(id),
        created_at  TEXT NOT NULL,
        expires_at  TEXT,
        max_uses    INTEGER,
        uses        INTEGER NOT NULL DEFAULT 0,
        revoked_at  TEXT
      );
      CREATE INDEX IF NOT EXISTS space_invites_space_idx ON space_invites (space_id);
      ALTER TABLE files ADD COLUMN IF NOT EXISTS folder TEXT NOT NULL DEFAULT '';
    `));
    // The drive (docs/redesign/PLAN.md, R-D6 and R-D7): folders as rows, and
    // Trash. A folder's full path is kept on its row, and every live file's
    // files.folder names a live folder path (written in the same transaction),
    // so old clients that only know files.folder keep working. Live paths are
    // unique per server, ignoring case. trashed_with is the folder whose
    // deletion sent the row to Trash (null: trashed on its own).
    await withRetry(() => pool().query(`
      CREATE TABLE IF NOT EXISTS folders (
        id            TEXT PRIMARY KEY,
        space_id      TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        parent_id     TEXT,
        name          TEXT NOT NULL,
        path          TEXT NOT NULL,
        created_by    TEXT,
        created_at    TEXT NOT NULL,
        trashed_at    TEXT,
        trashed_by    TEXT,
        trashed_with  TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS folders_live_path_idx ON folders (space_id, (lower(path))) WHERE trashed_at IS NULL;
      CREATE INDEX IF NOT EXISTS folders_parent_idx ON folders (space_id, parent_id);
      CREATE INDEX IF NOT EXISTS folders_trashed_with_idx ON folders (trashed_with) WHERE trashed_with IS NOT NULL;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS trashed_at TEXT;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS trashed_by TEXT;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS trashed_with TEXT;
      CREATE INDEX IF NOT EXISTS files_trashed_idx ON files (trashed_at) WHERE trashed_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS files_trashed_with_idx ON files (trashed_with) WHERE trashed_with IS NOT NULL;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS purge_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS purge_next_at TEXT;
    `));
    // Starred and Recent (F4). A star names a file or a folder; a recent is a
    // file the user opened or downloaded, the last 200 per user.
    await withRetry(() => pool().query(`
      CREATE TABLE IF NOT EXISTS stars (
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        item_kind   TEXT NOT NULL,
        item_id     TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (user_id, item_kind, item_id)
      );
      CREATE TABLE IF NOT EXISTS recents (
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        file_id     TEXT NOT NULL,
        opened_at   TEXT NOT NULL,
        PRIMARY KEY (user_id, file_id)
      );
      CREATE INDEX IF NOT EXISTS recents_user_idx ON recents (user_id, opened_at DESC);
    `));
    await setUpSearch();
    // Backfill: a server for every guild that has a vault, owned by the user who
    // connected first, and an active member row for everyone with a vault there.
    // Idempotent; existing rows (a removed member, a renamed server) are kept.
    // A failure doesn't stop the app; it is tried again until it works.
    await runBackfill();
    _ready = true;
  } else if (!_backfilled && Date.now() - _backfillTriedAt >= BACKFILL_RETRY_MS) {
    await runBackfill();
  }
  return resilientPool(pool());
}

/**
 * Search (F5) uses pg_trgm when the database has it or lets us add it (Neon
 * does): trigram indexes make substring matches fast and catch typos. Where
 * CREATE EXTENSION is refused, search falls back to plain ILIKE, with the
 * same matches for exact text and no typo matching.
 */
let _searchMode: "trgm" | "ilike" = "ilike";

async function setUpSearch(): Promise<void> {
  try {
    await pool().query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
  } catch (err) {
    console.warn("[db] pg_trgm can't be added here; search uses ILIKE:", err instanceof Error ? err.message : String(err));
  }
  try {
    const { rows } = await pool().query(`SELECT 1 AS ok FROM pg_extension WHERE extname = 'pg_trgm'`);
    _searchMode = rows.length > 0 ? "trgm" : "ilike";
    if (_searchMode === "trgm") {
      await pool().query(`
        CREATE INDEX IF NOT EXISTS files_title_trgm_idx ON files USING gin (lower(title) gin_trgm_ops);
        CREATE INDEX IF NOT EXISTS files_folder_trgm_idx ON files USING gin (lower(folder) gin_trgm_ops);
        CREATE INDEX IF NOT EXISTS folders_name_trgm_idx ON folders USING gin (lower(name) gin_trgm_ops);
      `);
    }
  } catch (err) {
    _searchMode = "ilike";
    console.error("[db] search indexes failed; search uses ILIKE:", err);
  }
}

/** How search matches text on this database: "trgm" (pg_trgm) or "ilike". Read after the first query. */
export async function searchMode(): Promise<"trgm" | "ilike"> {
  await db();
  return _searchMode;
}

/** Closes the pool (tests, shutdown). The next call opens a new one and checks the schema again. */
export async function closeDb(): Promise<void> {
  const p = _pool;
  _pool = null;
  _ready = false;
  if (p) await p.end();
}

/** How long to wait before trying a failed servers backfill again. */
export const BACKFILL_RETRY_MS = 30_000;
let _backfilled = false;
let _backfillTriedAt = 0;

async function runBackfill(): Promise<void> {
  _backfillTriedAt = Date.now();
  try {
    await backfillSpaces(pool());
    _backfilled = true;
  } catch (err) {
    console.error("[db] servers backfill failed (tried again later):", err);
  }
  // Folder rows need the servers; a failure here is logged and tried again on
  // the next start (files keep their paths, so nothing is lost meanwhile).
  if (_backfilled && !_foldersBackfilled) {
    try {
      await backfillFolders(pool());
      _foldersBackfilled = true;
    } catch (err) {
      console.error("[db] folders backfill failed:", err);
    }
  }
}
let _foldersBackfilled = false;

/**
 * One folder row for every folder path a live file names (each prefix too),
 * per server, then each row's parent. Case is ignored, as for live paths. Safe
 * to run again: paths that have a live folder are skipped. It also repairs a
 * path written without its row (a file saved before its server existed).
 */
export async function backfillFolders(
  p: Queryable & { connect?: () => Promise<PoolClient> },
  now = new Date().toISOString()
): Promise<void> {
  // Holds every server's share lock, as other additive folder writes do, so a
  // rename, move or delete (which take the update lock) can't commit between
  // reading the files' paths and writing rows: the statements below read only
  // committed, settled paths, and never bring back a folder just sent to Trash.
  if (!p.connect) return backfillFoldersWith(p, now); // the unit tests' stand-in pools
  const c = await p.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SELECT id FROM spaces ORDER BY id FOR SHARE`);
    await backfillFoldersWith(c, now);
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function backfillFoldersWith(p: Queryable, now: string): Promise<void> {
  await p.query(
    `WITH RECURSIVE prefixes AS (
       SELECT DISTINCT s.id AS space_id, lf.folder AS path
       FROM files lf JOIN spaces s ON s.guild_id = lf.guild_id
       WHERE lf.deleted_at IS NULL AND lf.trashed_at IS NULL AND lf.folder <> ''
       UNION
       SELECT space_id, left(path, length(path) - position('/' in reverse(path))) FROM prefixes
       WHERE position('/' in path) > 0
     )
     INSERT INTO folders (id, space_id, parent_id, name, path, created_by, created_at)
     SELECT 'fo_' || substr(md5(random()::text || clock_timestamp()::text || p.space_id || p.path), 1, 16),
            p.space_id, NULL,
            CASE WHEN position('/' in p.path) > 0 THEN right(p.path, position('/' in reverse(p.path)) - 1) ELSE p.path END,
            p.path, NULL, $1::text
     FROM (SELECT DISTINCT ON (space_id, lower(path)) space_id, path FROM prefixes ORDER BY space_id, lower(path), path) p
     WHERE NOT EXISTS (SELECT 1 FROM folders fo
                       WHERE fo.space_id = p.space_id AND lower(fo.path) = lower(p.path) AND fo.trashed_at IS NULL)
     ON CONFLICT (space_id, (lower(path))) WHERE trashed_at IS NULL DO NOTHING`,
    [now]
  );
  await p.query(
    `UPDATE folders c SET parent_id = pf.id
     FROM folders pf
     WHERE c.trashed_at IS NULL AND pf.trashed_at IS NULL AND pf.space_id = c.space_id
       AND position('/' in c.path) > 0
       AND lower(pf.path) = lower(left(c.path, length(c.path) - position('/' in reverse(c.path))))
       AND c.parent_id IS DISTINCT FROM pf.id`
  );
}

/**
 * Runs `fn` in one transaction on one connection: committed when it returns,
 * rolled back when it throws.
 */
export async function withTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  await db(); // the schema is ready
  const c = await withRetry(() => pool().connect());
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** One query on the shared pool, once the schema is ready. */
export async function dbQuery<R = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> {
  const { rows } = await (await db()).query(text, params);
  return rows as R[];
}

/** 'fo_' + 12 URL-safe random characters */
export function newFolderId(): string {
  return `fo_${randomBytes(9).toString("base64url")}`;
}

/**
 * Locks the server of a guild for folder changes and returns its id (null when
 * the guild has no server, so it has no folder rows either). "share" for
 * writes that only add (uploads, new folders, a file moved by path), "update"
 * for renames, moves and Trash, which rewrite paths: so a path is never
 * written while the folder it names is being renamed.
 */
export async function lockSpaceOfGuild(c: Queryable, guildId: string, mode: "share" | "update"): Promise<string | null> {
  const { rows } = await c.query(
    `SELECT id FROM spaces WHERE guild_id = $1 ${mode === "share" ? "FOR SHARE" : "FOR UPDATE"}`,
    [guildId]
  );
  return (rows[0] as { id: string } | undefined)?.id ?? null;
}

export interface EnsuredFolder {
  id: string;
  /** The stored path: an existing folder keeps its own case */
  path: string;
  created: boolean;
}

/**
 * Makes every folder on these paths (and every prefix) exist in the server,
 * parents first, one statement per depth. An existing live folder is used
 * whatever its case: "movies/x" goes into "Movies". Returns each prefix of the
 * asked paths, keyed exactly as asked. Run it in a transaction holding the
 * server's lock (lockSpaceOfGuild).
 */
export async function ensureFolderPaths(
  c: Queryable,
  spaceId: string,
  paths: string[],
  userId: string | null,
  now = new Date().toISOString()
): Promise<Map<string, EnsuredFolder>> {
  const byDepth: string[][] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    for (const prefix of pathPrefixes(p)) {
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      const depth = prefix.split("/").length;
      (byDepth[depth - 1] ??= []).push(prefix);
    }
  }
  const out = new Map<string, EnsuredFolder>();
  for (const level of byDepth) {
    if (!level?.length) continue;
    const want = level.map((given) => {
      const cut = given.lastIndexOf("/");
      const parent = cut < 0 ? null : out.get(given.slice(0, cut))!;
      const name = given.slice(cut + 1);
      return { given, id: newFolderId(), parentId: parent?.id ?? null, name, path: parent ? `${parent.path}/${name}` : name };
    });
    const { rows: made } = await c.query(
      `INSERT INTO folders (id, space_id, parent_id, name, path, created_by, created_at)
       SELECT w.id, $1::text, w.parent_id, w.name, w.path, $2::text, $3::text
       FROM unnest($4::text[], $5::text[], $6::text[], $7::text[]) AS w(id, parent_id, name, path)
       ON CONFLICT (space_id, (lower(path))) WHERE trashed_at IS NULL DO NOTHING
       RETURNING id`,
      [spaceId, userId, now, want.map((w) => w.id), want.map((w) => w.parentId), want.map((w) => w.name), want.map((w) => w.path)]
    );
    const created = new Set((made as Array<{ id: string }>).map((r) => r.id));
    const { rows } = await c.query(
      `SELECT w.given, fo.id, fo.path
       FROM unnest($2::text[], $3::text[]) AS w(given, path)
       JOIN folders fo ON fo.space_id = $1 AND fo.trashed_at IS NULL AND lower(fo.path) = lower(w.path)`,
      [spaceId, want.map((w) => w.given), want.map((w) => w.path)]
    );
    for (const r of rows as Array<{ given: string; id: string; path: string }>) {
      out.set(r.given, { id: r.id, path: r.path, created: created.has(r.id) });
    }
    for (const w of want) {
      if (!out.has(w.given)) throw new Error(`folder ${w.path} could not be made`);
    }
  }
  return out;
}

/** Makes the servers and member rows the vaults imply. Safe to run on every start. */
export async function backfillSpaces(p: Pick<Pool, "query">, now = new Date().toISOString()): Promise<void> {
  await p.query(
    `INSERT INTO spaces (id, guild_id, name, owner_id, created_at)
     SELECT 'sp_' || substr(md5(random()::text || clock_timestamp()::text || f.guild_id), 1, 12),
            f.guild_id,
            left(COALESCE(
              (SELECT b2.guild_name FROM bot_configs b2
               WHERE b2.guild_id = f.guild_id AND b2.guild_name <> '' ORDER BY b2.created_at ASC LIMIT 1),
              u.username || '''s server'), 60),
            f.user_id, $1
     FROM (SELECT DISTINCT ON (guild_id) guild_id, user_id FROM bot_configs ORDER BY guild_id, created_at ASC) f
     JOIN users u ON u.id = f.user_id
     WHERE NOT EXISTS (SELECT 1 FROM spaces s WHERE s.guild_id = f.guild_id)
     ON CONFLICT (guild_id) DO NOTHING`,
    [now]
  );
  await p.query(
    `INSERT INTO space_members (space_id, user_id, role, status, joined_at)
     SELECT s.id, b.user_id, CASE WHEN b.user_id = s.owner_id THEN 'owner' ELSE 'member' END, 'active', MIN(b.created_at)
     FROM bot_configs b JOIN spaces s ON s.guild_id = b.guild_id
     GROUP BY s.id, b.user_id, s.owner_id
     ON CONFLICT (space_id, user_id) DO NOTHING`
  );
}

// ── User & Session ─────────────────────────────────────────────────────────────

export async function upsertUser(id: string, username: string, avatar: string | null): Promise<void> {
  await (await db()).query(
    `INSERT INTO users (id, username, avatar, created_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT(id) DO UPDATE SET username = EXCLUDED.username, avatar = EXCLUDED.avatar`,
    [id, username, avatar, new Date().toISOString()]
  );
}

export type SessionSource = "web" | "cli" | "desktop";

export async function createSession(
  token: string,
  userId: string,
  source: SessionSource = "web",
  deviceName: string | null = null
): Promise<void> {
  const days = source === "web" ? 7 : 90;
  const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
  await (await db()).query(
    `INSERT INTO sessions (token, user_id, expires_at, source, hashed, device_name) VALUES ($1, $2, $3, $4, true, $5)`,
    [hashToken(token), userId, expiresAt, source, deviceName]
  );
}

export async function getUserBySession(
  token: string
): Promise<{ user_id: string; username: string; avatar: string | null; source: string } | null> {
  const hash = hashToken(token);
  const now = Date.now();
  const { rows } = await (await db()).query(
    `SELECT u.id AS user_id, u.username, u.avatar, s.source, s.expires_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = $1 AND s.expires_at > $2`,
    [hash, new Date(now).toISOString()]
  );
  const row = rows[0] as
    | { user_id: string; username: string; avatar: string | null; source: string; expires_at: string }
    | undefined;
  if (!row) return null;
  // Desktop and CLI sessions last 90 days from last use: renew when under 30 left.
  if ((row.source === "desktop" || row.source === "cli") && Date.parse(row.expires_at) - now < 30 * 86_400_000) {
    await (await db()).query(`UPDATE sessions SET expires_at = $2 WHERE token = $1`, [
      hash,
      new Date(now + 90 * 86_400_000).toISOString(),
    ]);
  }
  return { user_id: row.user_id, username: row.username, avatar: row.avatar, source: row.source };
}

// ── Desktop sign-in codes (one use, two minutes) ──────────────────────────────

export async function createLoginCode(code: string, userId: string, challenge: string, ttlMs: number): Promise<void> {
  const d = await db();
  await d.query(`DELETE FROM login_codes WHERE expires_at < $1`, [new Date().toISOString()]);
  await d.query(
    `INSERT INTO login_codes (code_hash, user_id, challenge, expires_at) VALUES ($1, $2, $3, $4)`,
    [hashToken(code), userId, challenge, new Date(Date.now() + ttlMs).toISOString()]
  );
}

/** Removes the code and returns it if it existed and had not expired. */
export async function consumeLoginCode(code: string): Promise<{ userId: string; challenge: string } | null> {
  const { rows } = await (await db()).query(
    `DELETE FROM login_codes WHERE code_hash = $1 RETURNING user_id, challenge, expires_at`,
    [hashToken(code)]
  );
  const row = rows[0] as { user_id: string; challenge: string; expires_at: string } | undefined;
  if (!row || Date.parse(row.expires_at) < Date.now()) return null;
  return { userId: row.user_id, challenge: row.challenge };
}

export async function deleteSession(token: string): Promise<void> {
  await (await db()).query(`DELETE FROM sessions WHERE token = $1`, [hashToken(token)]);
}

// ── Webhook vaults (bot-free: a channel the user picked on Discord's own screen) ─

export interface WebhookVault {
  id: string;
  userId: string;
  guildId: string;
  channelId: string;
  webhookId: string;
  active: boolean;
  createdAt: string;
}

interface RawWebhookVaultRow {
  id: string;
  user_id: string;
  guild_id: string;
  manifest_channel_id: string;
  webhook_id: string;
  active: boolean;
  created_at: string;
}

function rowToWebhookVault(r: RawWebhookVaultRow): WebhookVault {
  return {
    id: r.id,
    userId: r.user_id,
    guildId: r.guild_id,
    channelId: r.manifest_channel_id,
    webhookId: r.webhook_id,
    active: r.active,
    createdAt: r.created_at,
  };
}

/**
 * Stores a new webhook vault as the user's active one in its guild (D5: one active
 * vault per guild). Older webhook vaults in the same guild stay, marked inactive,
 * so files they posted can still be fetched and deleted; vaults in other guilds
 * are left alone. Then makes the guild's server if missing (the user becomes its
 * owner) and adds the user as an active member, unless they were removed (D7):
 * the vault is still saved, but uploads into that guild are refused.
 */
export async function saveWebhookVault(
  userId: string,
  v: { webhookId: string; encryptedToken: string; guildId: string; channelId: string }
): Promise<{ serverId: string; status: MemberStatus } | null> {
  const d = await db();
  await d.query(
    `UPDATE bot_configs SET active = false WHERE user_id = $1 AND kind = 'webhook' AND guild_id = $2 AND id <> $3`,
    [userId, v.guildId, `wh_${v.webhookId}`]
  );
  await d.query(
    `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_username, bot_token_encrypted,
       vault_channel_ids, manifest_channel_id, created_at, kind, webhook_id, webhook_token_encrypted, active)
     VALUES ($1, $2, $3, '', '', '', $4, $5, $6, 'webhook', $7, $8, true)
     ON CONFLICT(id) DO UPDATE SET webhook_token_encrypted = EXCLUDED.webhook_token_encrypted, active = true`,
    [`wh_${v.webhookId}`, userId, v.guildId, JSON.stringify([v.channelId]), v.channelId,
     new Date().toISOString(), v.webhookId, v.encryptedToken]
  );
  return ensureSpaceMember(userId, v.guildId);
}

// A guild where the user's member row is not active (removed, or left): their
// vault there is not offered for uploads.
const NOT_BARRED_IN_GUILD = `NOT EXISTS (SELECT 1 FROM space_members xm JOIN spaces xs ON xs.id = xm.space_id
  WHERE xs.guild_id = b.guild_id AND xm.user_id = b.user_id AND xm.status <> 'active')`;

/**
 * The user's newest active webhook vault: where uploads go when no server is
 * named (and what the desktop app 0.1.2 uses). Guilds the user was removed
 * from are skipped.
 */
export async function getActiveWebhookVault(userId: string): Promise<WebhookVault | null> {
  const { rows } = await (await db()).query(
    `SELECT b.* FROM bot_configs b WHERE b.user_id = $1 AND b.kind = 'webhook' AND b.active = true
       AND ${NOT_BARRED_IN_GUILD}
     ORDER BY b.created_at DESC LIMIT 1`,
    [userId]
  );
  const row = rows[0] as RawWebhookVaultRow | undefined;
  return row ? rowToWebhookVault(row) : null;
}

export interface ActiveVault extends WebhookVault {
  /** The server (space) of its guild, or null when none exists yet. */
  serverId: string | null;
}

/** One active webhook vault per guild where the user may upload, newest first. */
export async function listActiveWebhookVaults(userId: string): Promise<ActiveVault[]> {
  const { rows } = await (await db()).query(
    `SELECT DISTINCT ON (b.guild_id) b.*, s.id AS space_id
     FROM bot_configs b LEFT JOIN spaces s ON s.guild_id = b.guild_id
     WHERE b.user_id = $1 AND b.kind = 'webhook' AND b.active = true AND ${NOT_BARRED_IN_GUILD}
     ORDER BY b.guild_id, b.created_at DESC`,
    [userId]
  );
  return (rows as Array<RawWebhookVaultRow & { space_id: string | null }>)
    .map((r) => ({ ...rowToWebhookVault(r), serverId: r.space_id ?? null }))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

/** The webhook's secret token, for server-side use only. Never log or return it to a browser. */
export async function getWebhookToken(userId: string, webhookId: string): Promise<string | null> {
  const { rows } = await (await db()).query(
    `SELECT webhook_token_encrypted FROM bot_configs WHERE user_id = $1 AND kind = 'webhook' AND webhook_id = $2`,
    [userId, webhookId]
  );
  const enc = (rows[0] as { webhook_token_encrypted: string | null } | undefined)?.webhook_token_encrypted;
  return enc ? decryptToken(enc) : null;
}

// ── Bot config ─────────────────────────────────────────────────────────────────

export async function saveBotConfig(
  userId: string,
  encryptedToken: string,
  guildId: string,
  vaultChannelIds: string[],
  manifestChannelId: string,
  guildName = "",
  botUsername = ""
): Promise<void> {
  // ID: bc_{userId}_{guildId} — supports multiple servers per user.
  // Legacy rows used bc_{userId}; those are migrated on first save.
  const id = `bc_${userId}_${guildId}`;
  await (await db()).query(
    `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_username, bot_token_encrypted, vault_channel_ids, manifest_channel_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT(id) DO UPDATE SET
       guild_name = EXCLUDED.guild_name,
       bot_username = EXCLUDED.bot_username,
       bot_token_encrypted = EXCLUDED.bot_token_encrypted,
       vault_channel_ids = EXCLUDED.vault_channel_ids,
       manifest_channel_id = EXCLUDED.manifest_channel_id`,
    [id, userId, guildId, guildName, botUsername, encryptedToken, JSON.stringify(vaultChannelIds), manifestChannelId, new Date().toISOString()]
  );
  await ensureSpaceMember(userId, guildId, guildName);
}

type RawBotConfigRow = {
  id: string; user_id: string; guild_id: string; guild_name: string; bot_username: string;
  bot_token_encrypted: string; vault_channel_ids: string; manifest_channel_id: string;
  last_synced_at: string | null;
};

function rowToBotConfig(row: RawBotConfigRow): BotConfig {
  return {
    id: row.id,
    userId: row.user_id,
    guildId: row.guild_id,
    guildName: row.guild_name ?? "",
    botUsername: row.bot_username ?? "",
    vaultChannelIds: JSON.parse(row.vault_channel_ids) as string[],
    manifestChannelId: row.manifest_channel_id,
    lastSyncedAt: row.last_synced_at ?? null,
  };
}

export async function markServerSynced(userId: string, guildId: string): Promise<void> {
  await (await db()).query(
    `UPDATE bot_configs SET last_synced_at = $1 WHERE user_id = $2 AND guild_id = $3`,
    [new Date().toISOString(), userId, guildId]
  );
}

// Returns the first/any config for a user — used by auth context
export async function getBotConfig(userId: string): Promise<BotConfig | null> {
  const { rows } = await (await db()).query(
    `SELECT * FROM bot_configs WHERE user_id = $1 AND kind = 'bot' ORDER BY created_at ASC LIMIT 1`,
    [userId]
  );
  const row = rows[0] as RawBotConfigRow | undefined;
  return row ? rowToBotConfig(row) : null;
}

// Returns ALL configs for a user (all connected servers)
export async function getAllBotConfigs(userId: string): Promise<BotConfig[]> {
  const { rows } = await (await db()).query(
    `SELECT * FROM bot_configs WHERE user_id = $1 AND kind = 'bot' ORDER BY created_at ASC`,
    [userId]
  );
  return (rows as RawBotConfigRow[]).map(rowToBotConfig);
}

/**
 * A bot connected to this guild that can reach a file posted there: the
 * uploader's first, then any active member's (oldest first). Only for use after
 * the caller's access to the file was checked; it never grants access itself.
 */
export async function botConfigForGuild(guildId: string, uploaderId: string | null): Promise<BotConfig | null> {
  const { rows } = await (await db()).query(
    `SELECT b.* FROM bot_configs b
     WHERE b.guild_id = $1 AND b.kind = 'bot'
       AND (b.user_id = $2 OR ${activeMemberOfGuild("b.user_id", "$1")})
     ORDER BY (b.user_id = $2) DESC, b.created_at ASC
     LIMIT 1`,
    [guildId, uploaderId ?? ""]
  );
  const row = rows[0] as RawBotConfigRow | undefined;
  return row ? rowToBotConfig(row) : null;
}

export async function removeBotConfig(userId: string, guildId: string): Promise<void> {
  // Handle both id formats: new bc_{userId}_{guildId} and legacy bc_{userId}
  await (await db()).query(
    `DELETE FROM bot_configs WHERE user_id = $1 AND guild_id = $2 AND kind = 'bot'`,
    [userId, guildId]
  );
}

export async function getDecryptedBotToken(userId: string, guildId?: string): Promise<string | null> {
  let row: { bot_token_encrypted: string } | undefined;
  if (guildId) {
    const { rows } = await (await db()).query(
      `SELECT bot_token_encrypted FROM bot_configs WHERE user_id = $1 AND guild_id = $2 AND kind = 'bot'`,
      [userId, guildId]
    );
    row = rows[0] as typeof row;
  } else {
    const { rows } = await (await db()).query(
      `SELECT bot_token_encrypted FROM bot_configs WHERE user_id = $1 AND kind = 'bot' ORDER BY created_at ASC LIMIT 1`,
      [userId]
    );
    row = rows[0] as typeof row;
  }
  if (!row) return null;
  return decryptToken(row.bot_token_encrypted);
}

export async function botConfigToDiscVaultConfig(botConfig: BotConfig): Promise<DiscVaultConfig> {
  const token = await getDecryptedBotToken(botConfig.userId, botConfig.guildId);
  if (!token) throw new Error("Bot token not found");
  return {
    botToken: token,
    guildId: botConfig.guildId,
    vaultChannelIds: botConfig.vaultChannelIds,
    manifestChannelId: botConfig.manifestChannelId,
  };
}

// ── Files & upload state ───────────────────────────────────────────────────────

// ── Files posted through a webhook vault (desktop app) ─────────────────────────

// Saving a file again (a retried upload, a sync from Discord) keeps the title it
// was renamed to: the files.title column wins over the incoming manifest's.
// The folder is a column the upsert never touches, so a move is kept too.
const KEEP_TITLE = `jsonb_set(EXCLUDED.manifest_json::jsonb, '{title}', to_jsonb(files.title))::text`;

/**
 * Saves a finished desktop upload. Server, channel and webhook come from the
 * caller's own vault, never from the request. Returns "conflict" when the file
 * id already belongs to someone else (or was deleted), and nothing is changed.
 */
export async function saveVaultFile(
  manifest: Manifest,
  meta: {
    ownerId: string; guildId: string; channelId: string; webhookId: string; manifestMessageId: string | null;
    /** Checked with normalizeFolder; '' is the top level. Only set when the file is new. */
    folder?: string;
  }
): Promise<"saved" | "conflict"> {
  const insert = async (c: Queryable) => {
    const { rows } = await c.query(
      `INSERT INTO files (id, title, filename, size, mime_type, total_chunks, file_sha256, created_at, manifest_json,
                          owner_id, guild_id, manifest_channel_id, manifest_message_id, webhook_id, folder)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT(id) DO UPDATE SET
         manifest_json = ${KEEP_TITLE},
         manifest_message_id = COALESCE(EXCLUDED.manifest_message_id, files.manifest_message_id)
       WHERE files.owner_id = EXCLUDED.owner_id AND files.webhook_id = EXCLUDED.webhook_id AND files.deleted_at IS NULL
       RETURNING id, (xmax = 0) AS inserted`,
      [manifest.fileId, manifest.title, manifest.originalFilename, manifest.size,
       manifest.mimeType, manifest.totalChunks, manifest.fileSha256,
       manifest.createdAt, JSON.stringify(manifest),
       meta.ownerId, meta.guildId, meta.channelId, meta.manifestMessageId, meta.webhookId, meta.folder ?? ""]
    );
    return rows[0] as { id: string; inserted?: boolean } | undefined;
  };
  if (!meta.folder) return (await insert(await db())) ? "saved" : "conflict";
  // Into a folder: the folder rows are made in the same transaction, and a new
  // file takes the stored case of an existing folder ("movies" → "Movies").
  return withTx(async (c) => {
    const spaceId = await lockSpaceOfGuild(c, meta.guildId, "share");
    const row = await insert(c);
    if (!row) return "conflict";
    if (row.inserted && spaceId) {
      const folder = (await ensureFolderPaths(c, spaceId, [meta.folder!], meta.ownerId)).get(meta.folder!)!.path;
      if (folder !== meta.folder) await c.query(`UPDATE files SET folder = $2 WHERE id = $1`, [row.id, folder]);
    }
    return "saved";
  });
}

export interface VaultFileEntry {
  manifest: Manifest;
  ownerId: string | null;
  guildId: string;
  webhookId: string | null;
  createdAt: string;
  /** '' is the top level */
  folder?: string;
  /** The server (space) of the file's guild */
  serverId?: string | null;
  /** That server's owner: may rename, move and delete any file in it */
  spaceOwnerId?: string | null;
  uploaderName?: string | null;
  /** The live folder row of `folder` (null at the top level, or in a guild with no server) */
  folderId?: string | null;
  /** The caller starred it */
  starred?: boolean;
}

/**
 * The access rule, in one place (PLAN section 3): an active member row in the
 * server of that guild. Every listing, link, download and delete check uses it,
 * here as SQL and through userHasGuild / memberSpaceIds in code. `user` and
 * `guild` are SQL expressions (a parameter or a column).
 */
export function activeMemberOfGuild(user: string, guild: string): string {
  return `EXISTS (SELECT 1 FROM space_members am JOIN spaces asp ON asp.id = am.space_id
    WHERE asp.guild_id = ${guild} AND am.user_id = ${user} AND am.status = 'active')`;
}

/**
 * Every file the user may see: those in a server where they are an active
 * member, plus their own (even after being removed). One row per file.
 */
export async function listVaultFiles(userId: string): Promise<VaultFileEntry[]> {
  const { rows } = await (await db()).query(
    `SELECT f.manifest_json, f.owner_id, f.guild_id, f.webhook_id, f.created_at, f.folder,
            sp.id AS space_id, sp.owner_id AS space_owner_id, u.username AS uploader_name, fo.id AS folder_id,
            EXISTS (SELECT 1 FROM stars st WHERE st.user_id = $1 AND st.item_kind = 'file' AND st.item_id = f.id) AS starred
     FROM files f
     LEFT JOIN spaces sp ON sp.guild_id = f.guild_id
     LEFT JOIN users u ON u.id = f.owner_id
     LEFT JOIN folders fo ON fo.space_id = sp.id AND fo.trashed_at IS NULL AND f.folder <> '' AND lower(fo.path) = lower(f.folder)
     WHERE f.deleted_at IS NULL AND f.trashed_at IS NULL
       AND (f.owner_id = $1 OR ${activeMemberOfGuild("$1", "f.guild_id")})
     ORDER BY f.created_at DESC`,
    [userId]
  );
  return (rows as Array<{
    manifest_json: string; owner_id: string | null; guild_id: string; webhook_id: string | null; created_at: string;
    folder?: string | null; space_id?: string | null; space_owner_id?: string | null; uploader_name?: string | null;
    folder_id?: string | null; starred?: boolean;
  }>).map((r) => ({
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
  }));
}

export interface FileMeta {
  ownerId: string | null;
  guildId: string;
  manifestChannelId: string | null;
  manifestMessageId: string | null;
  /** Checked with normalizeFolder; '' is the top level. Only set when the file is new. */
  folder?: string;
}

/**
 * Inserts or updates a bot-posted file (website bot path, sync). An existing row
 * is only updated when it is live, was posted by a bot (no webhook) and has the
 * same owner, so nobody can take over a file id: not another user, not a sync
 * that names no owner for someone's file, not anyone for a deleted file.
 * Discord locations are only filled in when still empty. Returns "conflict" when
 * the row exists and nothing was changed.
 */
export async function saveFile(manifest: Manifest, meta?: FileMeta): Promise<"saved" | "conflict"> {
  const guildId = meta?.guildId ?? manifest.chunks[0]?.discordGuildId ?? null;
  const folder = meta?.folder ?? "";
  const insert = async (c: Queryable) => {
    const { rows } = await c.query(
      `INSERT INTO files (id, title, filename, size, mime_type, total_chunks, file_sha256, created_at, manifest_json,
                          owner_id, guild_id, manifest_channel_id, manifest_message_id, folder)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT(id) DO UPDATE SET
         manifest_json = ${KEEP_TITLE},
         guild_id = COALESCE(files.guild_id, EXCLUDED.guild_id),
         manifest_channel_id = COALESCE(files.manifest_channel_id, EXCLUDED.manifest_channel_id),
         manifest_message_id = COALESCE(files.manifest_message_id, EXCLUDED.manifest_message_id)
       WHERE files.owner_id IS NOT DISTINCT FROM EXCLUDED.owner_id
         AND files.deleted_at IS NULL
         AND files.webhook_id IS NULL
       RETURNING id, (xmax = 0) AS inserted`,
      [manifest.fileId, manifest.title, manifest.originalFilename, manifest.size,
       manifest.mimeType, manifest.totalChunks, manifest.fileSha256,
       manifest.createdAt, JSON.stringify(manifest),
       meta?.ownerId ?? null, guildId, meta?.manifestChannelId ?? null, meta?.manifestMessageId ?? null, folder]
    );
    return rows[0] as { id: string; inserted?: boolean } | undefined;
  };
  if (!folder || !guildId) return (await insert(await db())) ? "saved" : "conflict";
  // Into a folder (a website folder upload): as saveVaultFile, the folder rows
  // are made in the same transaction, in the stored case of existing ones.
  return withTx(async (c) => {
    const spaceId = await lockSpaceOfGuild(c, guildId, "share");
    const row = await insert(c);
    if (!row) return "conflict";
    if (row.inserted && spaceId) {
      const stored = (await ensureFolderPaths(c, spaceId, [folder], meta?.ownerId ?? null)).get(folder)!.path;
      if (stored !== folder) await c.query(`UPDATE files SET folder = $2 WHERE id = $1`, [row.id, stored]);
    }
    return "saved";
  });
}

// Every live file in the servers where this user is an active member, plus their
// own. Sharing works by server membership (PLAN D3). One row per file.
export async function listFilesForUser(userId: string): Promise<FileEntry[]> {
  const { rows } = await (await db()).query(
    `SELECT f.manifest_json, f.owner_id, f.guild_id, f.webhook_id, f.folder,
            sp.id AS space_id, sp.name AS space_name, sp.owner_id AS space_owner_id, u.username AS uploader_name,
            (SELECT b.guild_name FROM bot_configs b
             WHERE b.user_id = $1 AND b.guild_id = f.guild_id AND b.guild_name <> '' LIMIT 1) AS guild_name
     FROM files f
     LEFT JOIN spaces sp ON sp.guild_id = f.guild_id
     LEFT JOIN users u ON u.id = f.owner_id
     WHERE f.deleted_at IS NULL AND f.trashed_at IS NULL
       AND (f.owner_id = $1 OR ${activeMemberOfGuild("$1", "f.guild_id")})
     ORDER BY f.created_at DESC`,
    [userId]
  );
  return (rows as Array<{
    manifest_json: string; owner_id: string | null; guild_id: string; webhook_id: string | null; guild_name: string | null;
    folder?: string | null; space_id?: string | null; space_name?: string | null; space_owner_id?: string | null;
    uploader_name?: string | null;
  }>).map((r) => {
    const canEdit = r.owner_id === userId || (!!r.space_owner_id && r.space_owner_id === userId);
    return {
      ...(JSON.parse(r.manifest_json) as Manifest),
      _serverName: r.space_name || r.guild_name || (r.webhook_id ? "Your vault channel" : r.guild_id),
      _guildId: r.guild_id,
      _canDelete: canEdit,
      _serverId: r.space_id ?? null,
      _folder: r.folder ?? "",
      _uploader: r.owner_id ? { id: r.owner_id, name: r.uploader_name ?? "Unknown" } : null,
      _canEdit: canEdit,
    };
  });
}

/** Whether the user has any vault at all: a bot server or a webhook vault channel. */
export async function userHasAnyVault(userId: string): Promise<boolean> {
  const { rows } = await (await db()).query(`SELECT 1 FROM bot_configs WHERE user_id = $1 LIMIT 1`, [userId]);
  return rows.length > 0;
}

export interface FileRow {
  id: string;
  ownerId: string | null;
  guildId: string | null;
  /** The webhook that posted it, or null when a bot did. */
  webhookId: string | null;
  manifestChannelId: string | null;
  manifestMessageId: string | null;
  deleted: boolean;
  manifest: Manifest;
  /** The owner of the file's server, who may rename, move and delete it */
  spaceOwnerId?: string | null;
  folder?: string;
  /** In Trash: hidden from every list and download until restored */
  trashed?: boolean;
  trashedAt?: string | null;
  trashedBy?: string | null;
  /** The folder whose deletion sent it to Trash; null when it was trashed on its own */
  trashedWith?: string | null;
}

export async function getFileRow(fileId: string): Promise<FileRow | null> {
  const { rows } = await (await db()).query(
    `SELECT f.id, f.owner_id, f.guild_id, f.webhook_id, f.manifest_channel_id, f.manifest_message_id, f.deleted_at,
            f.manifest_json, f.folder, sp.owner_id AS space_owner_id, f.trashed_at, f.trashed_by, f.trashed_with
     FROM files f LEFT JOIN spaces sp ON sp.guild_id = f.guild_id
     WHERE f.id = $1`,
    [fileId]
  );
  const r = rows[0] as {
    id: string; owner_id: string | null; guild_id: string | null; webhook_id: string | null; manifest_channel_id: string | null;
    manifest_message_id: string | null; deleted_at: string | null; manifest_json: string;
    folder?: string | null; space_owner_id?: string | null;
    trashed_at?: string | null; trashed_by?: string | null; trashed_with?: string | null;
  } | undefined;
  if (!r) return null;
  return {
    id: r.id,
    ownerId: r.owner_id,
    guildId: r.guild_id,
    webhookId: r.webhook_id,
    manifestChannelId: r.manifest_channel_id,
    manifestMessageId: r.manifest_message_id,
    deleted: r.deleted_at !== null,
    manifest: JSON.parse(r.manifest_json) as Manifest,
    spaceOwnerId: r.space_owner_id ?? null,
    folder: r.folder ?? "",
    trashed: r.trashed_at != null,
    trashedAt: r.trashed_at ?? null,
    trashedBy: r.trashed_by ?? null,
    trashedWith: r.trashed_with ?? null,
  };
}

const UPDATE_FILE = `UPDATE files SET
       title = COALESCE($2::text, title),
       manifest_json = CASE WHEN $2::text IS NULL THEN manifest_json
                            ELSE jsonb_set(manifest_json::jsonb, '{title}', to_jsonb($2::text))::text END,
       folder = COALESCE($3::text, folder)
     WHERE id = $1 AND deleted_at IS NULL AND trashed_at IS NULL
     RETURNING id`;

/**
 * Renames and/or moves a live file (not one in Trash). The title is changed in
 * the stored manifest too. A move makes the folder rows of the new path in
 * the same transaction (made by `actorId`), and takes the stored case of an
 * existing folder.
 */
export async function updateFile(
  fileId: string,
  patch: { title?: string; folder?: string },
  actorId: string | null = null
): Promise<boolean | "not-member"> {
  if (patch.folder === undefined || patch.folder === "") {
    const { rows } = await (await db()).query(UPDATE_FILE, [fileId, patch.title ?? null, patch.folder ?? null]);
    return rows.length > 0;
  }
  const folder = patch.folder;
  return withTx(async (c) => {
    const { rows: found } = await c.query(
      `SELECT guild_id FROM files WHERE id = $1 AND deleted_at IS NULL AND trashed_at IS NULL`,
      [fileId]
    );
    const guildId = (found[0] as { guild_id: string | null } | undefined)?.guild_id;
    if (guildId === undefined) return false;
    const spaceId = guildId ? await lockSpaceOfGuild(c, guildId, "share") : null;
    if (spaceId && actorId) {
      // Only an active member makes folders in a server. Someone removed (or
      // gone) may still move their own file into a folder that is there.
      const { rows: member } = await c.query(
        `SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active'`,
        [spaceId, actorId]
      );
      if (member.length === 0) {
        const { rows: there } = await c.query(
          `SELECT path FROM folders WHERE space_id = $1 AND trashed_at IS NULL AND lower(path) = lower($2)`,
          [spaceId, folder]
        );
        const path = (there[0] as { path: string } | undefined)?.path;
        if (path === undefined) return "not-member";
        const { rows } = await c.query(UPDATE_FILE, [fileId, patch.title ?? null, path]);
        return rows.length > 0;
      }
    }
    const stored = spaceId ? (await ensureFolderPaths(c, spaceId, [folder], actorId)).get(folder)!.path : folder;
    const { rows } = await c.query(UPDATE_FILE, [fileId, patch.title ?? null, stored]);
    return rows.length > 0;
  });
}

// Live files on a server that are missing an owner or a Discord copy of their
// manifest (uploads from before those were recorded).
export async function listFilesNeedingRepair(guildId: string): Promise<FileRow[]> {
  const { rows } = await (await db()).query(
    `SELECT id FROM files
     WHERE guild_id = $1 AND deleted_at IS NULL AND (owner_id IS NULL OR manifest_message_id IS NULL)`,
    [guildId]
  );
  const out: FileRow[] = [];
  for (const r of rows as Array<{ id: string }>) {
    const row = await getFileRow(r.id);
    if (row) out.push(row);
  }
  return out;
}

export async function repairFile(
  fileId: string,
  patch: { ownerId?: string; manifestChannelId?: string; manifestMessageId?: string }
): Promise<void> {
  await (await db()).query(
    `UPDATE files SET
       owner_id = COALESCE(owner_id, $2),
       manifest_channel_id = COALESCE(manifest_channel_id, $3),
       manifest_message_id = COALESCE(manifest_message_id, $4)
     WHERE id = $1`,
    [fileId, patch.ownerId ?? null, patch.manifestChannelId ?? null, patch.manifestMessageId ?? null]
  );
}

/** Whether the user is an active member of the server for this guild: the library's access rule. */
export async function userHasGuild(userId: string, guildId: string): Promise<boolean> {
  const { rows } = await (await db()).query(`SELECT ${activeMemberOfGuild("$1", "$2")} AS ok`, [userId, guildId]);
  return (rows[0] as { ok?: boolean } | undefined)?.ok === true;
}

// ── Servers (spaces), members and invites ─────────────────────────────────────

export type MemberRole = "owner" | "member";
/** 'left' is a member who left on their own: an invite or a vault brings them back. 'removed' never comes back by itself. */
export type MemberStatus = "active" | "removed" | "left";

export interface Space {
  id: string;
  guildId: string;
  name: string;
  ownerId: string;
  createdAt: string;
}

/** A server as one of its members sees it (PLAN section 4, `Server`). */
export interface ServerSummary {
  id: string;
  guildId: string;
  name: string;
  role: MemberRole;
  /** You have an active webhook vault in this guild: the desktop app can upload here */
  canUpload: boolean;
  /** The website can upload here: an active webhook vault or a bot of yours in this guild */
  canUploadFromWeb: boolean;
  memberCount: number;
  fileCount: number;
  totalBytes: number;
}

export interface MemberRow {
  userId: string;
  name: string;
  avatar: string | null;
  role: MemberRole;
  canUpload: boolean;
  joinedAt: string;
}

export interface InviteRow {
  hint: string;
  createdAt: string;
  expiresAt: string | null;
  maxUses: number | null;
  uses: number;
}

/** 'sp_' + 12 URL-safe random characters */
export function newSpaceId(): string {
  return `sp_${randomBytes(9).toString("base64url")}`;
}

/** The servers where the user has an active member row. */
export async function memberSpaceIds(userId: string): Promise<string[]> {
  const { rows } = await (await db()).query(
    `SELECT space_id FROM space_members WHERE user_id = $1 AND status = 'active'`,
    [userId]
  );
  return (rows as Array<{ space_id: string }>).map((r) => r.space_id);
}

const ACTIVE_WEBHOOK_IN = (user: string, guild: string) =>
  `EXISTS (SELECT 1 FROM bot_configs wb WHERE wb.user_id = ${user} AND wb.guild_id = ${guild}
           AND wb.kind = 'webhook' AND wb.active = true)`;

type RawServerRow = {
  id: string; guild_id: string; name: string; role: string; can_upload: boolean; can_upload_web: boolean;
  member_count: string | number; file_count: string | number; total_bytes: string | number | null;
};

function rowToServer(r: RawServerRow): ServerSummary {
  return {
    id: r.id,
    guildId: r.guild_id,
    name: r.name,
    role: r.role === "owner" ? "owner" : "member",
    canUpload: r.can_upload === true,
    canUploadFromWeb: r.can_upload_web === true,
    memberCount: Number(r.member_count) || 0,
    fileCount: Number(r.file_count) || 0,
    totalBytes: Number(r.total_bytes ?? 0) || 0,
  };
}

async function queryServers(userId: string, spaceId: string | null): Promise<ServerSummary[]> {
  const { rows } = await (await db()).query(
    `SELECT s.id, s.guild_id, s.name, m.role,
            ${ACTIVE_WEBHOOK_IN("$1", "s.guild_id")} AS can_upload,
            (${ACTIVE_WEBHOOK_IN("$1", "s.guild_id")}
             OR EXISTS (SELECT 1 FROM bot_configs bb WHERE bb.user_id = $1 AND bb.guild_id = s.guild_id AND bb.kind = 'bot')) AS can_upload_web,
            (SELECT COUNT(*) FROM space_members x WHERE x.space_id = s.id AND x.status = 'active') AS member_count,
            (SELECT COUNT(*) FROM files f WHERE f.guild_id = s.guild_id AND f.deleted_at IS NULL AND f.trashed_at IS NULL) AS file_count,
            (SELECT COALESCE(SUM(f.size), 0) FROM files f WHERE f.guild_id = s.guild_id AND f.deleted_at IS NULL AND f.trashed_at IS NULL) AS total_bytes
     FROM space_members m JOIN spaces s ON s.id = m.space_id
     WHERE m.user_id = $1 AND m.status = 'active' AND ($2::text IS NULL OR s.id = $2::text)
     ORDER BY m.joined_at ASC, s.name ASC`,
    [userId, spaceId]
  );
  return (rows as RawServerRow[]).map(rowToServer);
}

/** Every server the user is an active member of, oldest membership first. */
export function listServers(userId: string): Promise<ServerSummary[]> {
  return queryServers(userId, null);
}

/** One server as the user sees it, or null when they aren't an active member. */
export async function getServer(userId: string, spaceId: string): Promise<ServerSummary | null> {
  return (await queryServers(userId, spaceId))[0] ?? null;
}

export async function getSpace(spaceId: string): Promise<Space | null> {
  const { rows } = await (await db()).query(
    `SELECT id, guild_id, name, owner_id, created_at FROM spaces WHERE id = $1`,
    [spaceId]
  );
  const r = rows[0] as { id: string; guild_id: string; name: string; owner_id: string; created_at: string } | undefined;
  return r ? { id: r.id, guildId: r.guild_id, name: r.name, ownerId: r.owner_id, createdAt: r.created_at } : null;
}

export async function getMembership(
  spaceId: string,
  userId: string
): Promise<{ role: MemberRole; status: MemberStatus } | null> {
  const { rows } = await (await db()).query(
    `SELECT role, status FROM space_members WHERE space_id = $1 AND user_id = $2`,
    [spaceId, userId]
  );
  const r = rows[0] as { role: string; status: string } | undefined;
  if (!r) return null;
  return {
    role: r.role === "owner" ? "owner" : "member",
    status: r.status === "active" ? "active" : r.status === "left" ? "left" : "removed",
  };
}

/** The user's member row in the server of a guild, if that server exists. */
export async function getGuildMembership(
  userId: string,
  guildId: string
): Promise<{ spaceId: string; role: MemberRole; status: MemberStatus } | { spaceId: string; role: null; status: null } | null> {
  const { rows } = await (await db()).query(
    `SELECT s.id AS space_id, m.role, m.status
     FROM spaces s LEFT JOIN space_members m ON m.space_id = s.id AND m.user_id = $1
     WHERE s.guild_id = $2`,
    [userId, guildId]
  );
  const r = rows[0] as { space_id: string; role: string | null; status: string | null } | undefined;
  if (!r) return null;
  if (!r.status) return { spaceId: r.space_id, role: null, status: null };
  return {
    spaceId: r.space_id,
    role: r.role === "owner" ? "owner" : "member",
    status: r.status === "active" ? "active" : r.status === "left" ? "left" : "removed",
  };
}

/**
 * Connecting a vault in a guild: makes the guild's server if it has none (this
 * user owns it, named "<username>'s server" or the guild's name), then adds the
 * user as an active member. A member who left comes back; a removed one stays
 * removed (D7). Returns the server and the user's status in it.
 */
export async function ensureSpaceMember(
  userId: string,
  guildId: string,
  name = ""
): Promise<{ serverId: string; status: MemberStatus } | null> {
  const d = await db();
  if (!_backfilled) await runBackfill(); // the backfill names the right owner: give it a go first
  const now = new Date().toISOString();
  // The owner is whoever connected first in this guild, as in the backfill, so a
  // vault connected while the backfill was failing can't take the server over.
  await d.query(
    `INSERT INTO spaces (id, guild_id, name, owner_id, created_at)
     SELECT $1::text, $2::text,
            left(COALESCE(NULLIF(trim($5::text), ''),
                          (SELECT g.guild_name FROM bot_configs g
                           WHERE g.guild_id = $2::text AND g.guild_name <> '' ORDER BY g.created_at ASC LIMIT 1),
                          u.username || '''s server'), 60),
            u.id, $4::text
     FROM users u
     WHERE u.id = COALESCE(
       (SELECT b.user_id FROM bot_configs b JOIN users bu ON bu.id = b.user_id
        WHERE b.guild_id = $2::text ORDER BY b.created_at ASC LIMIT 1),
       $3::text)
     ON CONFLICT (guild_id) DO NOTHING`,
    [newSpaceId(), guildId, userId, now, name]
  );
  const { rows } = await d.query(`SELECT id, owner_id FROM spaces WHERE guild_id = $1`, [guildId]);
  const space = rows[0] as { id: string; owner_id: string } | undefined;
  if (!space) return null;
  if (space.owner_id !== userId) {
    // the owner always has a member row
    await d.query(
      `INSERT INTO space_members (space_id, user_id, role, status, joined_at)
       VALUES ($1, $2, 'owner', 'active', $3) ON CONFLICT (space_id, user_id) DO NOTHING`,
      [space.id, space.owner_id, now]
    );
  }
  const { rows: member } = await d.query(
    `INSERT INTO space_members (space_id, user_id, role, status, joined_at)
     VALUES ($1, $2, $3, 'active', $4)
     ON CONFLICT (space_id, user_id) DO UPDATE SET status = 'active', joined_at = EXCLUDED.joined_at
       WHERE space_members.status = 'left'
     RETURNING status`,
    [space.id, userId, space.owner_id === userId ? "owner" : "member", now]
  );
  if (member.length > 0) return { serverId: space.id, status: "active" };
  const m = await getMembership(space.id, userId);
  return { serverId: space.id, status: m?.status ?? "active" };
}

export async function renameSpace(spaceId: string, name: string): Promise<void> {
  await (await db()).query(`UPDATE spaces SET name = $2 WHERE id = $1`, [spaceId, name]);
}

/** The active members of a server, owner first. */
export async function listMembers(spaceId: string): Promise<MemberRow[]> {
  const { rows } = await (await db()).query(
    `SELECT m.user_id, u.username, u.avatar, m.role, m.joined_at,
            ${ACTIVE_WEBHOOK_IN("m.user_id", "s.guild_id")} AS can_upload
     FROM space_members m JOIN spaces s ON s.id = m.space_id JOIN users u ON u.id = m.user_id
     WHERE m.space_id = $1 AND m.status = 'active'
     ORDER BY (m.role = 'owner') DESC, m.joined_at ASC`,
    [spaceId]
  );
  return (rows as Array<{ user_id: string; username: string; avatar: string | null; role: string; joined_at: string; can_upload: boolean }>)
    .map((r): MemberRow => ({
      userId: r.user_id,
      name: r.username,
      avatar: r.avatar,
      role: r.role === "owner" ? "owner" : "member",
      canUpload: r.can_upload === true,
      joinedAt: r.joined_at,
    }));
}

/**
 * Ends an active, non-owner membership: 'removed' by the owner (never undone by
 * connecting a vault), or 'left' by the member. Leaving also turns off the
 * member's webhook vaults in that guild, so uploads stop going there; their
 * files stay, and so do the stored tokens that delete them. Returns false when
 * there was no such membership.
 */
export async function endMembership(spaceId: string, userId: string, status: "removed" | "left"): Promise<boolean> {
  const d = await db();
  const { rows } = await d.query(
    `UPDATE space_members SET status = $3
     WHERE space_id = $1 AND user_id = $2 AND status = 'active' AND role <> 'owner'
     RETURNING user_id`,
    [spaceId, userId, status]
  );
  if (rows.length === 0) return false;
  if (status === "left") {
    await d.query(
      `UPDATE bot_configs SET active = false
       WHERE user_id = $1 AND kind = 'webhook' AND guild_id = (SELECT guild_id FROM spaces WHERE id = $2)`,
      [userId, spaceId]
    );
  }
  return true;
}

// An invite that can still be used: not revoked, not expired, uses left. $NOW is the time.
const LIVE_INVITE = (alias: string, now: string) =>
  `${alias}.revoked_at IS NULL AND (${alias}.expires_at IS NULL OR ${alias}.expires_at > ${now})
   AND (${alias}.max_uses IS NULL OR ${alias}.uses < ${alias}.max_uses)`;

type RawInviteRow = { code_hint: string; created_at: string; expires_at: string | null; max_uses: number | null; uses: number };
const rowToInvite = (r: RawInviteRow): InviteRow => ({
  hint: r.code_hint,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  maxUses: r.max_uses === null ? null : Number(r.max_uses),
  uses: Number(r.uses) || 0,
});

/** Stores an invite by its hash. The code itself is never stored. */
export async function createInvite(inv: {
  codeHash: string; hint: string; spaceId: string; createdBy: string; expiresAt: string | null; maxUses: number | null;
}): Promise<InviteRow> {
  const createdAt = new Date().toISOString();
  await (await db()).query(
    `INSERT INTO space_invites (code_hash, code_hint, space_id, created_by, created_at, expires_at, max_uses, uses)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0)`,
    [inv.codeHash, inv.hint, inv.spaceId, inv.createdBy, createdAt, inv.expiresAt, inv.maxUses]
  );
  return { hint: inv.hint, createdAt, expiresAt: inv.expiresAt, maxUses: inv.maxUses, uses: 0 };
}

/** A server's live invites, newest first. */
export async function listLiveInvites(spaceId: string): Promise<InviteRow[]> {
  const { rows } = await (await db()).query(
    `SELECT code_hint, created_at, expires_at, max_uses, uses FROM space_invites i
     WHERE i.space_id = $1 AND ${LIVE_INVITE("i", "$2")}
     ORDER BY i.created_at DESC`,
    [spaceId, new Date().toISOString()]
  );
  return (rows as RawInviteRow[]).map(rowToInvite);
}

/** Revokes the server's live invites with this hint; returns how many. */
export async function revokeInvites(spaceId: string, hint: string): Promise<number> {
  const now = new Date().toISOString();
  const { rows } = await (await db()).query(
    `UPDATE space_invites i SET revoked_at = $3
     WHERE i.space_id = $1 AND i.code_hint = $2 AND ${LIVE_INVITE("i", "$3")}
     RETURNING i.code_hint`,
    [spaceId, hint, now]
  );
  return rows.length;
}

export interface InvitePreview {
  spaceId: string;
  name: string;
  ownerName: string;
  memberCount: number;
  fileCount: number;
}

/** What a live invite leads to, or null when the code is unknown, revoked, expired or used up. */
export async function getInvitePreview(codeHash: string): Promise<InvitePreview | null> {
  const { rows } = await (await db()).query(
    `SELECT s.id AS space_id, s.name, u.username AS owner_name,
            (SELECT COUNT(*) FROM space_members x WHERE x.space_id = s.id AND x.status = 'active') AS member_count,
            (SELECT COUNT(*) FROM files f WHERE f.guild_id = s.guild_id AND f.deleted_at IS NULL AND f.trashed_at IS NULL) AS file_count
     FROM space_invites i JOIN spaces s ON s.id = i.space_id JOIN users u ON u.id = s.owner_id
     WHERE i.code_hash = $1 AND ${LIVE_INVITE("i", "$2")}`,
    [codeHash, new Date().toISOString()]
  );
  const r = rows[0] as { space_id: string; name: string; owner_name: string; member_count: string | number; file_count: string | number } | undefined;
  if (!r) return null;
  return {
    spaceId: r.space_id,
    name: r.name,
    ownerName: r.owner_name,
    memberCount: Number(r.member_count) || 0,
    fileCount: Number(r.file_count) || 0,
  };
}

/**
 * Joins a server through a live invite, in one statement: a new member, or one
 * who left, becomes active, and the invite's use is counted only then. An
 * active member (a double click, a second tab) or a removed one changes
 * nothing and spends no use. The invite row is locked, so two accepts at once
 * can't both take its last use. Returns null when the invite is not live;
 * joined is false when the membership didn't change.
 */
export async function acceptInvite(
  codeHash: string,
  userId: string
): Promise<{ spaceId: string; joined: boolean } | null> {
  const { rows } = await (await db()).query(
    `WITH inv AS (
       SELECT i.code_hash, i.space_id FROM space_invites i
       WHERE i.code_hash = $1::text AND ${LIVE_INVITE("i", "$3::text")}
       FOR UPDATE
     ), joined AS (
       INSERT INTO space_members (space_id, user_id, role, status, joined_at)
       SELECT inv.space_id, $2::text, 'member', 'active', $3::text FROM inv
       ON CONFLICT (space_id, user_id) DO UPDATE SET status = 'active', joined_at = EXCLUDED.joined_at
         WHERE space_members.status = 'left'
       RETURNING space_id
     ), used AS (
       UPDATE space_invites u SET uses = u.uses + 1
       FROM inv WHERE u.code_hash = inv.code_hash AND EXISTS (SELECT 1 FROM joined)
       RETURNING u.code_hash
     )
     SELECT inv.space_id, EXISTS (SELECT 1 FROM joined) AS joined, (SELECT count(*) FROM used) AS used
     FROM inv`,
    [codeHash, userId, new Date().toISOString()]
  );
  const r = rows[0] as { space_id: string; joined: boolean } | undefined;
  return r ? { spaceId: r.space_id, joined: r.joined === true } : null;
}

/**
 * Deletes for good a file that is still in Trash from the same trashing
 * (`trashedAt` as it was read), and for the purge, in Trash since before
 * `cutoff`. False when it was restored, trashed again or deleted meanwhile:
 * then nothing changes and its pieces must stay.
 */
export async function markTrashedFileDeleted(fileId: string, trashedAt: string, cutoff: string | null = null): Promise<boolean> {
  const { rows } = await (await db()).query(
    `UPDATE files SET deleted_at = $1
     WHERE id = $2 AND deleted_at IS NULL AND trashed_at = $3::text AND ($4::text IS NULL OR trashed_at < $4::text)
     RETURNING id`,
    [new Date().toISOString(), fileId, trashedAt, cutoff]
  );
  if (rows.length === 0) return false;
  await (await db()).query(`DELETE FROM upload_state WHERE file_id = $1`, [fileId]);
  return true;
}

export async function markFileDeleted(fileId: string): Promise<void> {
  await (await db()).query(`UPDATE files SET deleted_at = $1 WHERE id = $2`, [new Date().toISOString(), fileId]);
  await (await db()).query(`DELETE FROM upload_state WHERE file_id = $1`, [fileId]);
}

export async function initUploadState(fileId: string, totalChunks: number): Promise<void> {
  if (totalChunks === 0) return;
  const pg = await db();
  // Batch in groups of 500 rows to stay well under Postgres's 65535 param limit
  const BATCH = 500;
  for (let start = 0; start < totalChunks; start += BATCH) {
    const end = Math.min(start + BATCH, totalChunks);
    const values: string[] = [];
    const params: (string | number)[] = [];
    let p = 1;
    for (let i = start; i < end; i++) {
      values.push(`($${p++}, $${p++}, 'pending', NULL, NULL)`);
      params.push(fileId, i);
    }
    await pg.query(
      `INSERT INTO upload_state (file_id, chunk_index, status, message_id, channel_id)
       VALUES ${values.join(", ")} ON CONFLICT DO NOTHING`,
      params
    );
  }
}

export async function markChunkUploaded(
  fileId: string, chunkIndex: number,
  messageId: string, channelId: string, chunkSha256: string
): Promise<void> {
  await (await db()).query(
    `UPDATE upload_state SET status='uploaded', message_id=$1, channel_id=$2, chunk_sha256=$3
     WHERE file_id=$4 AND chunk_index=$5`,
    [messageId, channelId, chunkSha256, fileId, chunkIndex]
  );
}

export async function markChunkFailed(fileId: string, chunkIndex: number): Promise<void> {
  await (await db()).query(
    `UPDATE upload_state SET status='failed' WHERE file_id=$1 AND chunk_index=$2`,
    [fileId, chunkIndex]
  );
}

export async function getPendingChunks(fileId: string): Promise<
  Array<{ file_id: string; chunk_index: number; status: string; message_id: string | null; channel_id: string | null; chunk_sha256: string | null }>
> {
  const { rows } = await (await db()).query(
    `SELECT * FROM upload_state WHERE file_id=$1 AND status!='uploaded' ORDER BY chunk_index`,
    [fileId]
  );
  return rows as Array<{ file_id: string; chunk_index: number; status: string; message_id: string | null; channel_id: string | null; chunk_sha256: string | null }>;
}

export async function getUploadedChunks(fileId: string): Promise<
  Array<{ file_id: string; chunk_index: number; status: string; message_id: string; channel_id: string; chunk_sha256: string }>
> {
  const { rows } = await (await db()).query(
    `SELECT * FROM upload_state WHERE file_id=$1 AND status='uploaded' ORDER BY chunk_index`,
    [fileId]
  );
  return rows as Array<{ file_id: string; chunk_index: number; status: string; message_id: string; channel_id: string; chunk_sha256: string }>;
}
