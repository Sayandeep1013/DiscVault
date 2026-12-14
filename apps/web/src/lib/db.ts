import { Pool } from "pg";
import type { Manifest } from "@discvault/core";
import { decryptToken } from "./crypto";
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
  _canDelete: boolean;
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
    _ready = true;
  }
  return resilientPool(pool());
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
 * Stores a new webhook vault as the user's active one. Older webhook vaults stay,
 * marked inactive, so files they posted can still be fetched and deleted.
 */
export async function saveWebhookVault(
  userId: string,
  v: { webhookId: string; encryptedToken: string; guildId: string; channelId: string }
): Promise<void> {
  const d = await db();
  await d.query(`UPDATE bot_configs SET active = false WHERE user_id = $1 AND kind = 'webhook'`, [userId]);
  await d.query(
    `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_username, bot_token_encrypted,
       vault_channel_ids, manifest_channel_id, created_at, kind, webhook_id, webhook_token_encrypted, active)
     VALUES ($1, $2, $3, '', '', '', $4, $5, $6, 'webhook', $7, $8, true)
     ON CONFLICT(id) DO UPDATE SET webhook_token_encrypted = EXCLUDED.webhook_token_encrypted, active = true`,
    [`wh_${v.webhookId}`, userId, v.guildId, JSON.stringify([v.channelId]), v.channelId,
     new Date().toISOString(), v.webhookId, v.encryptedToken]
  );
}

export async function getActiveWebhookVault(userId: string): Promise<WebhookVault | null> {
  const { rows } = await (await db()).query(
    `SELECT * FROM bot_configs WHERE user_id = $1 AND kind = 'webhook' AND active = true
     ORDER BY created_at DESC LIMIT 1`,
    [userId]
  );
  const row = rows[0] as RawWebhookVaultRow | undefined;
  return row ? rowToWebhookVault(row) : null;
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

/**
 * Saves a finished desktop upload. Server, channel and webhook come from the
 * caller's own vault, never from the request. Returns "conflict" when the file
 * id already belongs to someone else (or was deleted), and nothing is changed.
 */
export async function saveVaultFile(
  manifest: Manifest,
  meta: { ownerId: string; guildId: string; channelId: string; webhookId: string; manifestMessageId: string | null }
): Promise<"saved" | "conflict"> {
  const { rows } = await (await db()).query(
    `INSERT INTO files (id, title, filename, size, mime_type, total_chunks, file_sha256, created_at, manifest_json,
                        owner_id, guild_id, manifest_channel_id, manifest_message_id, webhook_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT(id) DO UPDATE SET
       manifest_json = EXCLUDED.manifest_json,
       manifest_message_id = COALESCE(EXCLUDED.manifest_message_id, files.manifest_message_id)
     WHERE files.owner_id = EXCLUDED.owner_id AND files.webhook_id = EXCLUDED.webhook_id AND files.deleted_at IS NULL
     RETURNING id`,
    [manifest.fileId, manifest.title, manifest.originalFilename, manifest.size,
     manifest.mimeType, manifest.totalChunks, manifest.fileSha256,
     manifest.createdAt, JSON.stringify(manifest),
     meta.ownerId, meta.guildId, meta.channelId, meta.manifestMessageId, meta.webhookId]
  );
  return rows.length > 0 ? "saved" : "conflict";
}

export interface VaultFileEntry {
  manifest: Manifest;
  ownerId: string | null;
  guildId: string;
  webhookId: string | null;
  createdAt: string;
}

/**
 * Every file the user may see: those in a server where they have any vault (bot
 * or webhook), plus their own. One row per file, however many vaults match.
 */
export async function listVaultFiles(userId: string): Promise<VaultFileEntry[]> {
  const { rows } = await (await db()).query(
    `SELECT f.manifest_json, f.owner_id, f.guild_id, f.webhook_id, f.created_at
     FROM files f
     WHERE f.deleted_at IS NULL
       AND (f.owner_id = $1 OR EXISTS (SELECT 1 FROM bot_configs b WHERE b.user_id = $1 AND b.guild_id = f.guild_id))
     ORDER BY f.created_at DESC`,
    [userId]
  );
  return (rows as Array<{ manifest_json: string; owner_id: string | null; guild_id: string; webhook_id: string | null; created_at: string }>)
    .map((r) => ({
      manifest: JSON.parse(r.manifest_json) as Manifest,
      ownerId: r.owner_id,
      guildId: r.guild_id,
      webhookId: r.webhook_id,
      createdAt: r.created_at,
    }));
}

export interface FileMeta {
  ownerId: string | null;
  guildId: string;
  manifestChannelId: string | null;
  manifestMessageId: string | null;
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
  const { rows } = await (await db()).query(
    `INSERT INTO files (id, title, filename, size, mime_type, total_chunks, file_sha256, created_at, manifest_json,
                        owner_id, guild_id, manifest_channel_id, manifest_message_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT(id) DO UPDATE SET
       manifest_json = EXCLUDED.manifest_json,
       guild_id = COALESCE(files.guild_id, EXCLUDED.guild_id),
       manifest_channel_id = COALESCE(files.manifest_channel_id, EXCLUDED.manifest_channel_id),
       manifest_message_id = COALESCE(files.manifest_message_id, EXCLUDED.manifest_message_id)
     WHERE files.owner_id IS NOT DISTINCT FROM EXCLUDED.owner_id
       AND files.deleted_at IS NULL
       AND files.webhook_id IS NULL
     RETURNING id`,
    [manifest.fileId, manifest.title, manifest.originalFilename, manifest.size,
     manifest.mimeType, manifest.totalChunks, manifest.fileSha256,
     manifest.createdAt, JSON.stringify(manifest),
     meta?.ownerId ?? null, guildId, meta?.manifestChannelId ?? null, meta?.manifestMessageId ?? null]
  );
  return rows.length > 0 ? "saved" : "conflict";
}

// Every live file on the servers this user has connected, through a bot or a
// webhook vault (current or older). Sharing works by server: anyone connected to
// the same server sees the same files. One row per file, however many vaults match.
export async function listFilesForUser(userId: string): Promise<FileEntry[]> {
  const { rows } = await (await db()).query(
    `SELECT f.manifest_json, f.owner_id, f.guild_id, f.webhook_id,
            (SELECT b.guild_name FROM bot_configs b
             WHERE b.user_id = $1 AND b.guild_id = f.guild_id AND b.guild_name <> '' LIMIT 1) AS guild_name
     FROM files f
     WHERE f.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM bot_configs b WHERE b.user_id = $1 AND b.guild_id = f.guild_id)
     ORDER BY f.created_at DESC`,
    [userId]
  );
  return (rows as Array<{ manifest_json: string; owner_id: string | null; guild_id: string; webhook_id: string | null; guild_name: string | null }>).map(
    (r) => ({
      ...(JSON.parse(r.manifest_json) as Manifest),
      _serverName: r.guild_name || (r.webhook_id ? "Your vault channel" : r.guild_id),
      _guildId: r.guild_id,
      _canDelete: r.owner_id === userId,
    })
  );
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
}

export async function getFileRow(fileId: string): Promise<FileRow | null> {
  const { rows } = await (await db()).query(
    `SELECT id, owner_id, guild_id, webhook_id, manifest_channel_id, manifest_message_id, deleted_at, manifest_json
     FROM files WHERE id = $1`,
    [fileId]
  );
  const r = rows[0] as {
    id: string; owner_id: string | null; guild_id: string | null; webhook_id: string | null; manifest_channel_id: string | null;
    manifest_message_id: string | null; deleted_at: string | null; manifest_json: string;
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
  };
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

/** Whether the user has any vault (bot or webhook) in this server: the library's access rule. */
export async function userHasGuild(userId: string, guildId: string): Promise<boolean> {
  const { rows } = await (await db()).query(
    `SELECT 1 FROM bot_configs WHERE user_id = $1 AND guild_id = $2 LIMIT 1`,
    [userId, guildId]
  );
  return rows.length > 0;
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
