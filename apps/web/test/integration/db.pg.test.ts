import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Manifest } from "@discvault/core";

// The shared-servers SQL against a real Postgres (16, as on Neon): the start-up
// migration from main's schema, the backfill, invites (the accept CTE under
// concurrency), the membership rules and renames surviving a second save.
// Nothing here is mocked. It runs only when DATABASE_URL points at a local
// Postgres (CI's service container): it makes its own database and drops it
// at the end, so every run starts fresh.
//   pnpm --filter @discvault/web test:pg

const BASE_URL = process.env.DATABASE_URL ?? "";
const LOCAL = /@(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE_URL);
if (process.env.CI_REQUIRE_PG && !LOCAL) {
  throw new Error("CI_REQUIRE_PG is set but DATABASE_URL is not a local Postgres: the integration test would be skipped");
}

type Db = typeof import("@/lib/db");
const DB_NAME = `dv_it_${randomBytes(4).toString("hex")}`;
const testUrl = () => {
  const u = new URL(BASE_URL);
  u.pathname = `/${DB_NAME}`;
  return u.toString();
};

let sql: Pool; // straight to the test database, for seeding and checking
const modules: Db[] = []; // every copy of db.ts loaded, so all their pools get closed
let db: Db;

async function freshDb(): Promise<Db> {
  vi.resetModules();
  const m = await import("@/lib/db");
  modules.push(m);
  return m;
}
const one = async <T>(text: string, params: unknown[] = []): Promise<T> => (await sql.query(text, params)).rows[0] as T;
const all = async <T>(text: string, params: unknown[] = []): Promise<T[]> => (await sql.query(text, params)).rows as T[];
const spaceOf = async (guild: string) => (await one<{ id: string }>(`SELECT id FROM spaces WHERE guild_id = $1`, [guild])).id;
const usesOf = async (hash: string) => (await one<{ uses: number }>(`SELECT uses FROM space_invites WHERE code_hash = $1`, [hash])).uses;
const statusOf = async (space: string, user: string) =>
  (await one<{ status: string } | undefined>(`SELECT status FROM space_members WHERE space_id = $1 AND user_id = $2`, [space, user]))?.status;

function manifest(fileId: string, guild: string, title = fileId): Manifest {
  return {
    version: 1, fileId, title, originalFilename: `${fileId}.bin`, size: 1000, mimeType: "application/octet-stream",
    chunkSize: 1000, totalChunks: 1, fileSha256: "", createdAt: "2026-06-01T00:00:00.000Z",
    chunks: [{ index: 0, discordGuildId: guild, discordChannelId: `c_${guild}`, discordMessageId: "100",
      attachmentName: `${fileId}.part000000.bin`, chunkSha256: "a".repeat(64) }],
  };
}

// main's schema (apps/web/src/lib/db.ts on main, after all its ALTERs): no
// spaces, space_members, space_invites, nor files.folder.
const OLD_SCHEMA = `
  CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL, avatar TEXT, created_at TEXT NOT NULL);
  CREATE TABLE sessions (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'web', hashed BOOLEAN NOT NULL DEFAULT false, device_name TEXT);
  CREATE TABLE bot_configs (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, guild_id TEXT NOT NULL,
    guild_name TEXT NOT NULL DEFAULT '', bot_username TEXT NOT NULL DEFAULT '', bot_token_encrypted TEXT NOT NULL,
    vault_channel_ids TEXT NOT NULL, manifest_channel_id TEXT NOT NULL, created_at TEXT NOT NULL, last_synced_at TEXT,
    kind TEXT NOT NULL DEFAULT 'bot', webhook_id TEXT, webhook_token_encrypted TEXT, active BOOLEAN NOT NULL DEFAULT true);
  CREATE TABLE files (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, filename TEXT NOT NULL, size BIGINT NOT NULL, mime_type TEXT,
    total_chunks INTEGER NOT NULL, file_sha256 TEXT NOT NULL, created_at TEXT NOT NULL, manifest_json TEXT NOT NULL,
    owner_id TEXT, guild_id TEXT, manifest_channel_id TEXT, manifest_message_id TEXT, deleted_at TEXT, webhook_id TEXT);
  CREATE INDEX files_guild_idx ON files (guild_id);
  CREATE TABLE upload_state (
    file_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, status TEXT NOT NULL, message_id TEXT, channel_id TEXT,
    chunk_sha256 TEXT, PRIMARY KEY (file_id, chunk_index));
  CREATE TABLE login_codes (
    code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, challenge TEXT NOT NULL,
    expires_at TEXT NOT NULL);
`;

async function seedLegacy(): Promise<void> {
  await sql.query(OLD_SCHEMA);
  for (const u of ["alice", "bob", "carol", "dave", "erin", "frank", "gina", "hank"]) {
    await sql.query(`INSERT INTO users (id, username, avatar, created_at) VALUES ($1, $1, NULL, '2026-01-01T00:00:00.000Z')`, [u]);
  }
  await sql.query(
    `INSERT INTO sessions (token, user_id, expires_at, source, hashed) VALUES ('h1', 'alice', '2099-01-01T00:00:00.000Z', 'web', true)`
  );
  // Two bots in G1 (alice connected first), one webhook vault in G2
  const bot = (id: string, user: string, guild: string, at: string) =>
    sql.query(
      `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_username, bot_token_encrypted, vault_channel_ids,
         manifest_channel_id, created_at) VALUES ($1, $2, $3, 'Film Club', 'vaultbot', 'enc', '["c_G1"]', 'm_G1', $4)`,
      [id, user, guild, at]
    );
  await bot("bc_bob_G1", "bob", "G1", "2026-02-01T00:00:00.000Z");
  await bot("bc_alice_G1", "alice", "G1", "2026-01-15T00:00:00.000Z");
  await sql.query(
    `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_username, bot_token_encrypted, vault_channel_ids,
       manifest_channel_id, created_at, kind, webhook_id, webhook_token_encrypted, active)
     VALUES ('wh_W2', 'carol', 'G2', '', '', '', '["c_G2"]', 'c_G2', '2026-03-01T00:00:00.000Z', 'webhook', 'W2', 'enc', true)`
  );
  const file = (id: string, owner: string | null, guild: string, opts: { webhook?: string; deleted?: boolean } = {}) =>
    sql.query(
      `INSERT INTO files (id, title, filename, size, mime_type, total_chunks, file_sha256, created_at, manifest_json,
         owner_id, guild_id, manifest_channel_id, manifest_message_id, deleted_at, webhook_id)
       VALUES ($1::text, $1::text, $1::text || '.bin', 1000, 'video/mp4', 1, '', '2026-04-01T00:00:00.000Z', $2, $3, $4, $5, '199', $6, $7)`,
      [id, JSON.stringify(manifest(id, guild)), owner, guild, `c_${guild}`,
       opts.deleted ? "2026-05-01T00:00:00.000Z" : null, opts.webhook ?? null]
    );
  await file("f_alice", "alice", "G1");
  await file("f_bob", "bob", "G1");
  await file("f_carol", "carol", "G2", { webhook: "W2" });
  await file("f_deleted", "alice", "G1", { deleted: true });
  await file("f_noowner", null, "G1");
}

describe.skipIf(!LOCAL)("shared servers on a real Postgres", () => {
  beforeAll(async () => {
    const admin = new Pool({ connectionString: BASE_URL, max: 1 });
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    await admin.end();
    process.env.DATABASE_URL = testUrl();
    sql = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    await seedLegacy();
  });

  afterAll(async () => {
    for (const m of modules) await m.closeDb().catch(() => {});
    await sql?.end().catch(() => {});
    process.env.DATABASE_URL = BASE_URL;
    const admin = new Pool({ connectionString: BASE_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  it("migrates main's schema at start-up, twice without harm: one server per guild, the first connector owns it", async () => {
    const first = await freshDb();
    expect(await first.memberSpaceIds("alice")).toHaveLength(1); // runs the start-up init
    db = await freshDb();
    expect(await db.memberSpaceIds("alice")).toHaveLength(1); // a second start on the migrated schema

    const spaces = await all<{ guild_id: string; name: string; owner_id: string }>(
      `SELECT guild_id, name, owner_id FROM spaces ORDER BY guild_id`
    );
    expect(spaces).toEqual([
      { guild_id: "G1", name: "Film Club", owner_id: "alice" },
      { guild_id: "G2", name: "carol's server", owner_id: "carol" },
    ]);
    const members = await all<{ guild_id: string; user_id: string; role: string; status: string; joined_at: string }>(
      `SELECT s.guild_id, m.user_id, m.role, m.status, m.joined_at FROM space_members m JOIN spaces s ON s.id = m.space_id
       ORDER BY s.guild_id, m.user_id`
    );
    expect(members).toEqual([
      { guild_id: "G1", user_id: "alice", role: "owner", status: "active", joined_at: "2026-01-15T00:00:00.000Z" },
      { guild_id: "G1", user_id: "bob", role: "member", status: "active", joined_at: "2026-02-01T00:00:00.000Z" },
      { guild_id: "G2", user_id: "carol", role: "owner", status: "active", joined_at: "2026-03-01T00:00:00.000Z" },
    ]);
    const folders = await all<{ folder: string }>(`SELECT DISTINCT folder FROM files`);
    expect(folders).toEqual([{ folder: "" }]);
    // the session kept its hash; nothing else was touched
    expect(await one(`SELECT token, hashed FROM sessions`)).toEqual({ token: "h1", hashed: true });
    expect((await one<{ n: string }>(`SELECT count(*) AS n FROM files`)).n).toBe("5");
  });

  it("servers and previews read back through the real queries", async () => {
    const [server] = await db.listServers("alice");
    expect(server).toMatchObject({ guildId: "G1", name: "Film Club", role: "owner", canUpload: false, canUploadFromWeb: true, memberCount: 2, fileCount: 3, totalBytes: 3000 });
    expect(await db.getServer("carol", await spaceOf("G2"))).toMatchObject({ role: "owner", canUpload: true, canUploadFromWeb: true, fileCount: 1 });
    expect(await db.getServer("dave", await spaceOf("G1"))).toBeNull();
    expect(await db.getGuildMembership("dave", "G1")).toEqual({ spaceId: await spaceOf("G1"), role: null, status: null });
    expect(await db.getGuildMembership("dave", "G9")).toBeNull();
  });

  it("accepting the same invite twice at once joins once and counts one use", async () => {
    const g1 = await spaceOf("G1");
    const hash = `hash_${randomBytes(6).toString("hex")}`;
    await db.createInvite({ codeHash: hash, hint: "abcd", spaceId: g1, createdBy: "alice", expiresAt: null, maxUses: null });
    expect(await db.getInvitePreview(hash)).toMatchObject({ spaceId: g1, name: "Film Club", ownerName: "alice", memberCount: 2 });
    const results = await Promise.all([db.acceptInvite(hash, "erin"), db.acceptInvite(hash, "erin")]);
    expect(results.map((r) => r?.joined).sort()).toEqual([false, true]);
    expect(await usesOf(hash)).toBe(1);
    expect(await statusOf(g1, "erin")).toBe("active");
    // and once more, already a member: nothing counted
    expect(await db.acceptInvite(hash, "erin")).toEqual({ spaceId: g1, joined: false });
    expect(await usesOf(hash)).toBe(1);
  });

  it("max uses 1, two people at once: one joins, the other is turned away", async () => {
    const g1 = await spaceOf("G1");
    const hash = `hash_${randomBytes(6).toString("hex")}`;
    await db.createInvite({ codeHash: hash, hint: "efgh", spaceId: g1, createdBy: "alice", expiresAt: null, maxUses: 1 });
    const [f, g] = await Promise.all([db.acceptInvite(hash, "frank"), db.acceptInvite(hash, "gina")]);
    expect([f, g].filter((r) => r?.joined === true)).toHaveLength(1);
    expect([f, g].filter((r) => r === null)).toHaveLength(1);
    expect(await usesOf(hash)).toBe(1);
    const joined = [await statusOf(g1, "frank"), await statusOf(g1, "gina")];
    expect(joined.filter((s) => s === "active")).toHaveLength(1);
    expect(joined.filter((s) => s === undefined)).toHaveLength(1);
    expect(await db.getInvitePreview(hash)).toBeNull(); // used up
  });

  it("an expired or revoked invite is refused", async () => {
    const g1 = await spaceOf("G1");
    const expired = `hash_${randomBytes(6).toString("hex")}`;
    await db.createInvite({ codeHash: expired, hint: "exp1", spaceId: g1, createdBy: "alice", expiresAt: "2020-01-01T00:00:00.000Z", maxUses: null });
    expect(await db.acceptInvite(expired, "hank")).toBeNull();
    const revoked = `hash_${randomBytes(6).toString("hex")}`;
    await db.createInvite({ codeHash: revoked, hint: "rev1", spaceId: g1, createdBy: "alice", expiresAt: null, maxUses: null });
    expect(await db.revokeInvites(g1, "rev1")).toBe(1);
    expect(await db.acceptInvite(revoked, "hank")).toBeNull();
    expect(await statusOf(g1, "hank")).toBeUndefined();
  });

  it("a removed member is refused, spends no use, and stays removed; a vault doesn't bring them back either", async () => {
    const g1 = await spaceOf("G1");
    expect(await db.endMembership(g1, "bob", "removed")).toBe(true);
    expect(await db.endMembership(g1, "alice", "removed")).toBe(false); // never the owner
    const hash = `hash_${randomBytes(6).toString("hex")}`;
    await db.createInvite({ codeHash: hash, hint: "ijkl", spaceId: g1, createdBy: "alice", expiresAt: null, maxUses: 5 });
    expect(await db.acceptInvite(hash, "bob")).toEqual({ spaceId: g1, joined: false });
    expect(await usesOf(hash)).toBe(0);
    expect(await statusOf(g1, "bob")).toBe("removed");
    // connecting a webhook vault in G1: saved, but the member row stays removed and uploads don't default there
    expect(await db.saveWebhookVault("bob", { webhookId: "W1b", encryptedToken: "enc", guildId: "G1", channelId: "c_G1" }))
      .toEqual({ serverId: g1, status: "removed" });
    expect(await db.getActiveWebhookVault("bob")).toBeNull();
    expect(await db.listActiveWebhookVaults("bob")).toEqual([]);
    expect(await db.userHasGuild("bob", "G1")).toBe(false);
  });

  it("leaving turns off your vaults there; an invite brings you back and counts a use", async () => {
    const g1 = await spaceOf("G1");
    await db.saveWebhookVault("erin", { webhookId: "W1e", encryptedToken: "enc", guildId: "G1", channelId: "c_G1" });
    expect((await db.getActiveWebhookVault("erin"))?.webhookId).toBe("W1e");
    expect(await db.endMembership(g1, "erin", "left")).toBe(true);
    expect(await statusOf(g1, "erin")).toBe("left");
    expect(await db.getActiveWebhookVault("erin")).toBeNull();
    expect((await one<{ active: boolean }>(`SELECT active FROM bot_configs WHERE id = 'wh_W1e'`)).active).toBe(false);
    const hash = `hash_${randomBytes(6).toString("hex")}`;
    await db.createInvite({ codeHash: hash, hint: "mnop", spaceId: g1, createdBy: "alice", expiresAt: null, maxUses: null });
    expect(await db.acceptInvite(hash, "erin")).toEqual({ spaceId: g1, joined: true });
    expect(await statusOf(g1, "erin")).toBe("active");
    expect(await usesOf(hash)).toBe(1);
  });

  it("the library for a member, a removed member and an outsider", async () => {
    const ids = (files: Array<{ manifest: Manifest }>) => files.map((f) => f.manifest.fileId).sort();
    const webIds = (files: Array<{ fileId: string }>) => files.map((f) => f.fileId).sort();
    // erin: an active member of G1 by invite, nothing of her own
    expect(ids(await db.listVaultFiles("erin"))).toEqual(["f_alice", "f_bob", "f_noowner"]);
    expect(webIds(await db.listFilesForUser("erin"))).toEqual(["f_alice", "f_bob", "f_noowner"]);
    // bob, removed: only his own file
    expect(ids(await db.listVaultFiles("bob"))).toEqual(["f_bob"]);
    expect(webIds(await db.listFilesForUser("bob"))).toEqual(["f_bob"]);
    // dave: nothing
    expect(await db.listVaultFiles("dave")).toEqual([]);
    expect(await db.listFilesForUser("dave")).toEqual([]);
    // carol sees her own server only; the owner may edit a member's file
    expect(ids(await db.listVaultFiles("carol"))).toEqual(["f_carol"]);
    const alice = await db.listFilesForUser("alice");
    expect(alice.find((f) => f.fileId === "f_bob")).toMatchObject({ _canEdit: true, _serverName: "Film Club", _folder: "" });
    expect(alice.find((f) => f.fileId === "f_noowner")).toMatchObject({ _uploader: null, _canEdit: true }); // her server
    const erin = await db.listFilesForUser("erin");
    expect(erin.find((f) => f.fileId === "f_noowner")).toMatchObject({ _uploader: null, _canEdit: false });
    expect(erin.find((f) => f.fileId === "f_bob")).toMatchObject({ _canEdit: false, _uploader: { id: "bob", name: "bob" } });
    expect(await db.memberSpaceIds("bob")).toEqual([]);
  });

  it("a bot that can reach a file: the uploader's, else an active member's, never a removed member's", async () => {
    expect((await db.botConfigForGuild("G1", "bob"))?.userId).toBe("bob"); // the uploader's own
    expect((await db.botConfigForGuild("G1", "erin"))?.userId).toBe("alice"); // erin has no bot; bob is removed
    expect((await db.botConfigForGuild("G1", null))?.userId).toBe("alice");
    expect(await db.botConfigForGuild("G2", null)).toBeNull(); // a webhook vault is not a bot
  });

  it("a server made while the backfill hasn't run goes to whoever connected first, who gets an owner row", async () => {
    // dave connected a bot in G3 earlier; no server exists for G3 yet
    await sql.query(
      `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_token_encrypted, vault_channel_ids, manifest_channel_id, created_at)
       VALUES ('bc_dave_G3', 'dave', 'G3', 'Book Club', 'enc', '["c_G3"]', 'm_G3', '2026-05-01T00:00:00.000Z')`
    );
    await sql.query(`DELETE FROM spaces WHERE guild_id = 'G3'`); // in case the backfill already ran for it
    const r = await db.saveWebhookVault("hank", { webhookId: "W3h", encryptedToken: "enc", guildId: "G3", channelId: "c_G3" });
    expect(r?.status).toBe("active");
    expect(await one(`SELECT name, owner_id FROM spaces WHERE guild_id = 'G3'`)).toEqual({ name: "Book Club", owner_id: "dave" });
    const g3 = await spaceOf("G3");
    expect(await all(`SELECT user_id, role, status FROM space_members WHERE space_id = $1 ORDER BY user_id`, [g3])).toEqual([
      { user_id: "dave", role: "owner", status: "active" },
      { user_id: "hank", role: "member", status: "active" },
    ]);
  });

  it("saveFile again after a rename and a move keeps the new title and folder", async () => {
    const m = manifest("f_bot_new", "G1", "Original title");
    const meta = { ownerId: "alice", guildId: "G1", manifestChannelId: "m_G1", manifestMessageId: null };
    expect(await db.saveFile(m, meta)).toBe("saved");
    expect(await db.updateFile("f_bot_new", { title: "Renamed", folder: "Movies/2026" })).toBe(true);
    expect(await db.saveFile(m, { ...meta, manifestMessageId: "555" })).toBe("saved"); // a retried finalize or a sync
    const row = await db.getFileRow("f_bot_new");
    expect(row).toMatchObject({ folder: "Movies/2026", manifestMessageId: "555" });
    expect(row?.manifest.title).toBe("Renamed");
    expect(await one(`SELECT title FROM files WHERE id = 'f_bot_new'`)).toEqual({ title: "Renamed" });
    // still no takeover by someone else
    expect(await db.saveFile(m, { ...meta, ownerId: "erin" })).toBe("conflict");
  });

  it("saveVaultFile again after a rename and a move keeps the new title and folder", async () => {
    const m = manifest("vv_carol_new", "G2", "Original title");
    const meta = { ownerId: "carol", guildId: "G2", channelId: "c_G2", webhookId: "W2", manifestMessageId: null, folder: "Inbox" };
    expect(await db.saveVaultFile(m, meta)).toBe("saved");
    expect(await db.updateFile("vv_carol_new", { title: "Holiday", folder: "Trips" })).toBe(true);
    expect(await db.saveVaultFile(m, { ...meta, manifestMessageId: "777", folder: "Inbox" })).toBe("saved");
    const row = await db.getFileRow("vv_carol_new");
    expect(row).toMatchObject({ folder: "Trips", manifestMessageId: "777", webhookId: "W2" });
    expect(row?.manifest.title).toBe("Holiday");
    expect(await db.saveVaultFile(m, { ...meta, webhookId: "W9" })).toBe("conflict");
  });

  it("a failed backfill is tried again on a later call, not before 30 s, and then makes the server", async () => {
    // hank connected a bot in G4; the next start-up's backfill fails (a trigger refuses new servers)
    await sql.query(
      `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_token_encrypted, vault_channel_ids, manifest_channel_id, created_at)
       VALUES ('bc_hank_G4', 'hank', 'G4', '', 'enc', '["c_G4"]', 'm_G4', '2026-06-01T00:00:00.000Z')`
    );
    await sql.query(`
      CREATE FUNCTION dv_refuse_spaces() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated backfill failure'; END $$;
      CREATE TRIGGER dv_refuse_spaces BEFORE INSERT ON spaces FOR EACH ROW EXECUTE FUNCTION dv_refuse_spaces();
    `);
    let t = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => t);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const restarted = await freshDb();
      expect(await restarted.memberSpaceIds("hank")).toEqual(expect.any(Array)); // starts despite the failure
      expect(errors.mock.calls.some((c) => String(c[0]).includes("servers backfill failed"))).toBe(true);
      expect(await one(`SELECT count(*) AS n FROM spaces WHERE guild_id = 'G4'`)).toEqual({ n: "0" });
      await sql.query(`DROP TRIGGER dv_refuse_spaces ON spaces; DROP FUNCTION dv_refuse_spaces();`);
      t += 10_000;
      await restarted.memberSpaceIds("hank");
      expect(await one(`SELECT count(*) AS n FROM spaces WHERE guild_id = 'G4'`)).toEqual({ n: "0" }); // too soon
      t += restarted.BACKFILL_RETRY_MS;
      await restarted.memberSpaceIds("hank");
      expect(await one(`SELECT name, owner_id FROM spaces WHERE guild_id = 'G4'`)).toEqual({ name: "hank's server", owner_id: "hank" });
      expect(await statusOf(await spaceOf("G4"), "hank")).toBe("active");
    } finally {
      now.mockRestore();
      errors.mockRestore();
      await sql.query(`DROP TRIGGER IF EXISTS dv_refuse_spaces ON spaces; DROP FUNCTION IF EXISTS dv_refuse_spaces();`);
    }
  });
});
