import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Sharing S1, S2, S4 at the database: the SQL db.ts sends, with Postgres
// replaced. Each test says what the database should answer.

const calls: Array<{ sql: string; params: unknown[] }> = [];
let answer: (sql: string, params: unknown[]) => unknown[] = () => [];

vi.mock("pg", () => ({
  Pool: class {
    on() {}
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: answer(sql, params) };
    }
  },
}));

process.env.DATABASE_URL = "postgres://test";
const db = await import("@/lib/db");
const { newInviteCode } = await import("@/lib/server-invites");

const flat = (s: string) => s.replace(/\s+/g, " ");
const find = (re: RegExp) => {
  const c = calls.find((x) => re.test(flat(x.sql)));
  if (!c) throw new Error(`no query matching ${re}`);
  return { sql: flat(c.sql), params: c.params };
};

beforeEach(async () => {
  answer = () => [];
  await db.memberSpaceIds("warm-up"); // runs the start-up queries once
  calls.length = 0;
});

describe("S1 backfill", () => {
  async function run() {
    const fake: Array<{ sql: string; params: unknown[] }> = [];
    await db.backfillSpaces({ query: (async (sql: string, params: unknown[] = []) => { fake.push({ sql: flat(sql), params }); return { rows: [] }; }) as never }, "2026-12-16T00:00:00.000Z");
    return fake;
  }

  it("makes one server per guild that has none, owned by the user who connected first", async () => {
    const [spaces] = await run();
    expect(spaces!.sql).toMatch(/^INSERT INTO spaces \(id, guild_id, name, owner_id, created_at\)/);
    // one row per guild: the earliest vault's user
    expect(spaces!.sql).toContain("SELECT DISTINCT ON (guild_id) guild_id, user_id FROM bot_configs ORDER BY guild_id, created_at ASC");
    expect(spaces!.sql).toContain("WHERE NOT EXISTS (SELECT 1 FROM spaces s WHERE s.guild_id = f.guild_id)");
    expect(spaces!.sql).toContain("ON CONFLICT (guild_id) DO NOTHING");
    // named after the guild, or "<username>'s server"
    expect(spaces!.sql).toContain("b2.guild_name <> ''");
    expect(spaces!.sql).toContain("u.username || '''s server'");
    expect(spaces!.sql).toMatch(/'sp_' \|\| substr\(md5\(.*\), 1, 12\)/);
    expect(spaces!.params).toEqual(["2026-12-16T00:00:00.000Z"]);
  });

  it("adds every vault's user as an active member, the owner as owner, and keeps existing rows (a removed member stays removed)", async () => {
    const [, members] = await run();
    expect(members!.sql).toMatch(/^INSERT INTO space_members \(space_id, user_id, role, status, joined_at\)/);
    expect(members!.sql).toContain("CASE WHEN b.user_id = s.owner_id THEN 'owner' ELSE 'member' END, 'active'");
    expect(members!.sql).toContain("FROM bot_configs b JOIN spaces s ON s.guild_id = b.guild_id");
    expect(members!.sql).toContain("GROUP BY s.id, b.user_id, s.owner_id");
    expect(members!.sql).toMatch(/ON CONFLICT \(space_id, user_id\) DO NOTHING$/);
  });

  it("runs at start-up, and a failing backfill doesn't stop the app", async () => {
    vi.resetModules();
    const fresh = await import("@/lib/db");
    calls.length = 0;
    answer = (sql) => {
      if (sql.includes("INSERT INTO spaces")) throw new Error("boom");
      return [{ space_id: "sp_1" }];
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await fresh.memberSpaceIds("u1")).toEqual(["sp_1"]);
    expect(calls.some((c) => /CREATE TABLE IF NOT EXISTS spaces/.test(c.sql))).toBe(true);
    expect(calls.some((c) => /CREATE TABLE IF NOT EXISTS space_invites/.test(c.sql))).toBe(true);
    expect(calls.some((c) => /ALTER TABLE files ADD COLUMN IF NOT EXISTS folder TEXT NOT NULL DEFAULT ''/.test(c.sql))).toBe(true);
    vi.restoreAllMocks();
  });

  it("a failed backfill is tried again on a later db() call, at most every 30 s, until it works", async () => {
    vi.resetModules();
    const fresh = await import("@/lib/db");
    let t = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => t);
    vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    answer = (sql) => {
      if (fail && sql.includes("DISTINCT ON (guild_id)")) throw new Error("boom");
      return [];
    };
    calls.length = 0;
    const tries = () => calls.filter((c) => c.sql.includes("DISTINCT ON (guild_id)")).length;
    await fresh.memberSpaceIds("u1");
    expect(tries()).toBe(1); // at start-up: failed
    t += 10_000;
    await fresh.memberSpaceIds("u1");
    expect(tries()).toBe(1); // too soon to try again
    t += fresh.BACKFILL_RETRY_MS;
    await fresh.memberSpaceIds("u1");
    expect(tries()).toBe(2); // tried again: failed again
    fail = false;
    t += fresh.BACKFILL_RETRY_MS;
    await fresh.memberSpaceIds("u1");
    expect(tries()).toBe(3); // worked
    expect(calls.some((c) => flat(c.sql).includes("GROUP BY s.id, b.user_id, s.owner_id"))).toBe(true);
    t += fresh.BACKFILL_RETRY_MS * 10;
    await fresh.memberSpaceIds("u1");
    expect(tries()).toBe(3); // and never again
    vi.restoreAllMocks();
  });

  it("connecting a vault while the backfill is failing tries it first; the server goes to whoever connected first", async () => {
    vi.resetModules();
    const fresh = await import("@/lib/db");
    vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    answer = (sql) => {
      if (fail && sql.includes("DISTINCT ON (guild_id)")) throw new Error("boom");
      return sql.includes("SELECT id, owner_id FROM spaces") ? [{ id: "sp_1", owner_id: "u0" }] : [];
    };
    await fresh.memberSpaceIds("u1"); // start-up: the backfill fails
    calls.length = 0;
    fail = false;
    await fresh.saveWebhookVault("u1", { webhookId: "555", encryptedToken: "enc", guildId: "g1", channelId: "c1" });
    const sqls = calls.map((c) => flat(c.sql).trim());
    const backfillAt = sqls.findIndex((s) => s.includes("DISTINCT ON (guild_id)"));
    const makeAt = sqls.findIndex((s) => s.startsWith("INSERT INTO spaces") && !s.includes("DISTINCT ON"));
    expect(backfillAt).toBeGreaterThanOrEqual(0);
    expect(makeAt).toBeGreaterThan(backfillAt);
    // the earliest connected user in that guild owns a new server, the caller only when there is none
    expect(sqls[makeAt]).toContain(
      "WHERE u.id = COALESCE( (SELECT b.user_id FROM bot_configs b JOIN users bu ON bu.id = b.user_id WHERE b.guild_id = $2::text ORDER BY b.created_at ASC LIMIT 1), $3::text)"
    );
    expect(sqls[makeAt]).toContain("g.guild_name <> ''");
    // the owner (u0, not the caller) gets their member row
    const ownerRow = calls.find((c) => c.sql.includes("'owner', 'active'") && c.params[1] === "u0");
    expect(ownerRow?.params.slice(0, 2)).toEqual(["sp_1", "u0"]);
    expect(flat(ownerRow!.sql)).toContain("ON CONFLICT (space_id, user_id) DO NOTHING");
    vi.restoreAllMocks();
  });
});

describe("renames survive a second save of the same file", () => {
  const manifest = {
    version: 1, fileId: "f1", title: "Original name", originalFilename: "a.bin", size: 1, mimeType: "x",
    chunkSize: 1, totalChunks: 1, fileSha256: "", createdAt: "2026-12-16T00:00:00.000Z", chunks: [],
  } as never;

  it("saveFile and saveVaultFile keep files.title inside manifest_json on conflict, and never touch the folder", async () => {
    answer = () => [{ id: "f1" }];
    await db.saveFile(manifest, { ownerId: "u1", guildId: "g1" } as never);
    await db.saveVaultFile(manifest, { ownerId: "u1", guildId: "g1", channelId: "c1", webhookId: "555", manifestMessageId: null });
    const both = calls.filter((c) => c.sql.includes("INSERT INTO files")).map((c) => flat(c.sql));
    expect(both).toHaveLength(2);
    for (const sql of both) {
      const onConflict = sql.split("DO UPDATE SET")[1]!;
      expect(onConflict).toContain("manifest_json = jsonb_set(EXCLUDED.manifest_json::jsonb, '{title}', to_jsonb(files.title))::text");
      expect(onConflict).not.toContain("manifest_json = EXCLUDED.manifest_json");
      expect(onConflict).not.toMatch(/\bfolder\b/);
      expect(onConflict).not.toMatch(/\btitle = /);
    }
  });
});

describe("S1 the access rule", () => {
  it("memberSpaceIds: active member rows only", async () => {
    answer = () => [{ space_id: "sp_1" }, { space_id: "sp_2" }];
    expect(await db.memberSpaceIds("u1")).toEqual(["sp_1", "sp_2"]);
    const q = find(/FROM space_members WHERE user_id/);
    expect(q.sql).toContain("status = 'active'");
    expect(q.params).toEqual(["u1"]);
  });

  it("userHasGuild follows membership of the guild's server, not having a vault there", async () => {
    answer = () => [{ ok: true }];
    expect(await db.userHasGuild("u1", "g1")).toBe(true);
    answer = () => [{ ok: false }];
    expect(await db.userHasGuild("u1", "g1")).toBe(false);
    const q = find(/space_members am JOIN spaces asp/);
    expect(q.sql).toContain("asp.guild_id = $2 AND am.user_id = $1 AND am.status = 'active'");
    expect(q.sql).not.toContain("bot_configs");
    expect(q.params).toEqual(["u1", "g1"]);
  });

  it("a removed member sees no files but their own (both listings)", async () => {
    await db.listVaultFiles("u1");
    await db.listFilesForUser("u1");
    const both = calls.filter((c) => c.sql.includes("FROM files f")).map((c) => flat(c.sql));
    expect(both).toHaveLength(2);
    for (const sql of both) {
      expect(sql).toContain("(f.owner_id = $1 OR EXISTS (SELECT 1 FROM space_members am JOIN spaces asp ON asp.id = am.space_id WHERE asp.guild_id = f.guild_id AND am.user_id = $1 AND am.status = 'active'))");
    }
  });

  it("a file row carries its server's owner, who may change it", async () => {
    answer = (sql) => sql.includes("FROM files f LEFT JOIN spaces")
      ? [{ id: "f1", owner_id: "u2", guild_id: "g1", webhook_id: "w", manifest_channel_id: "c", manifest_message_id: null,
           deleted_at: null, manifest_json: "{}", folder: "A/B", space_owner_id: "u1" }]
      : [];
    expect(await db.getFileRow("f1")).toMatchObject({ ownerId: "u2", spaceOwnerId: "u1", folder: "A/B" });
  });
});

describe("S2 Pick the channel", () => {
  const v = { webhookId: "555", encryptedToken: "enc", guildId: "g1", channelId: "c1" };

  it("turns off only the user's older webhook vaults in the same guild", async () => {
    answer = (sql) => (sql.includes("SELECT id, owner_id FROM spaces") ? [{ id: "sp_1", owner_id: "u9" }] : sql.includes("RETURNING status") ? [{ status: "active" }] : []);
    expect(await db.saveWebhookVault("u1", v)).toEqual({ serverId: "sp_1", status: "active" });
    const off = find(/^UPDATE bot_configs SET active = false/);
    expect(off.sql).toContain("WHERE user_id = $1 AND kind = 'webhook' AND guild_id = $2 AND id <> $3");
    expect(off.params).toEqual(["u1", "g1", "wh_555"]);
  });

  it("makes the server when missing, named '<username>'s server' when the guild has no name", async () => {
    await db.saveWebhookVault("u1", v);
    const make = find(/^INSERT INTO spaces/);
    expect(make.sql).toContain("u.username || '''s server'");
    expect(make.sql).toContain("ON CONFLICT (guild_id) DO NOTHING");
    expect(make.params[0]).toMatch(/^sp_[A-Za-z0-9_-]{12}$/);
    expect(make.params.slice(1, 3)).toEqual(["g1", "u1"]);
  });

  it("joins as owner when the user owns the server, else as member", async () => {
    answer = (sql) => (sql.includes("SELECT id, owner_id FROM spaces") ? [{ id: "sp_1", owner_id: "u1" }] : []);
    await db.saveWebhookVault("u1", v);
    expect(find(/^INSERT INTO space_members .*RETURNING status/).params.slice(0, 3)).toEqual(["sp_1", "u1", "owner"]);
    calls.length = 0;
    answer = (sql) => (sql.includes("SELECT id, owner_id FROM spaces") ? [{ id: "sp_1", owner_id: "u9" }] : []);
    await db.saveWebhookVault("u1", v);
    expect(find(/^INSERT INTO space_members .*RETURNING status/).params.slice(0, 3)).toEqual(["sp_1", "u1", "member"]);
  });

  it("a removed member stays removed: the vault is saved, the member row is not reactivated", async () => {
    answer = (sql) => {
      if (sql.includes("SELECT id, owner_id FROM spaces")) return [{ id: "sp_1", owner_id: "u9" }];
      if (sql.includes("SELECT role, status FROM space_members")) return [{ role: "member", status: "removed" }];
      return []; // the member upsert changes nothing
    };
    expect(await db.saveWebhookVault("u1", v)).toEqual({ serverId: "sp_1", status: "removed" });
    expect(calls.some((c) => c.sql.includes("INSERT INTO bot_configs"))).toBe(true);
    const join = find(/^INSERT INTO space_members .*RETURNING status/);
    expect(join.sql).toContain("ON CONFLICT (space_id, user_id) DO UPDATE SET status = 'active', joined_at = EXCLUDED.joined_at WHERE space_members.status = 'left'");
  });

  it("uploads don't default to a guild the user was removed from", async () => {
    await db.getActiveWebhookVault("u1");
    await db.listActiveWebhookVaults("u1");
    for (const re of [/^SELECT b\.\* FROM bot_configs b/, /^SELECT DISTINCT ON \(b\.guild_id\)/]) {
      expect(find(re).sql).toContain("NOT EXISTS (SELECT 1 FROM space_members xm JOIN spaces xs ON xs.id = xm.space_id WHERE xs.guild_id = b.guild_id AND xm.user_id = b.user_id AND xm.status <> 'active')");
    }
  });
});

describe("D4 a bot that can reach a file in a guild", () => {
  it("the uploader's first, else an active member's; a removed member's bot is never picked", async () => {
    answer = () => [{ id: "bc", user_id: "u2", guild_id: "g1", guild_name: "", bot_username: "", vault_channel_ids: "[]", manifest_channel_id: "m", last_synced_at: null }];
    expect(await db.botConfigForGuild("g1", "u2")).toMatchObject({ userId: "u2", guildId: "g1" });
    const q = find(/^SELECT b\.\* FROM bot_configs b WHERE b\.guild_id = \$1 AND b\.kind = 'bot'/);
    expect(q.sql).toContain("(b.user_id = $2 OR EXISTS (SELECT 1 FROM space_members am JOIN spaces asp ON asp.id = am.space_id WHERE asp.guild_id = $1 AND am.user_id = b.user_id AND am.status = 'active'))");
    expect(q.sql).toContain("ORDER BY (b.user_id = $2) DESC, b.created_at ASC LIMIT 1");
    expect(q.params).toEqual(["g1", "u2"]);
    answer = () => [];
    expect(await db.botConfigForGuild("g1", null)).toBeNull();
  });
});

describe("S3 leaving and removing", () => {
  it("never ends the owner's membership; leaving turns off your vaults in that guild", async () => {
    answer = (sql) => (sql.includes("UPDATE space_members") ? [{ user_id: "u2" }] : []);
    expect(await db.endMembership("sp_1", "u2", "left")).toBe(true);
    expect(find(/^UPDATE space_members SET status = \$3/).sql).toContain("AND status = 'active' AND role <> 'owner'");
    expect(find(/^UPDATE bot_configs SET active = false/).params).toEqual(["u2", "sp_1"]);
  });

  it("removing keeps the vault (uploads are refused by membership instead)", async () => {
    answer = (sql) => (sql.includes("UPDATE space_members") ? [{ user_id: "u2" }] : []);
    expect(await db.endMembership("sp_1", "u2", "removed")).toBe(true);
    expect(calls.some((c) => c.sql.includes("UPDATE bot_configs"))).toBe(false);
  });
});

describe("S4 invites at the database", () => {
  it("stores the hash and hint, never the code", async () => {
    const { code, hash, hint } = newInviteCode();
    expect(hash).toBe(createHash("sha256").update(code, "utf8").digest("hex"));
    await db.createInvite({ codeHash: hash, hint, spaceId: "sp_1", createdBy: "u1", expiresAt: null, maxUses: 3 });
    const q = find(/^INSERT INTO space_invites/);
    expect(q.params.slice(0, 4)).toEqual([hash, code.slice(0, 4), "sp_1", "u1"]);
    expect(JSON.stringify(calls)).not.toContain(code);
  });

  it("accepting is one statement: the live invite is locked, the join comes first, and a use counts only when it changed something", async () => {
    answer = () => [{ space_id: "sp_1", joined: true, used: "1" }];
    expect(await db.acceptInvite("h", "u2")).toEqual({ spaceId: "sp_1", joined: true });
    expect(calls).toHaveLength(1);
    const q = find(/^WITH inv AS/);
    expect(q.sql).toContain("i.revoked_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > $3::text) AND (i.max_uses IS NULL OR i.uses < i.max_uses) FOR UPDATE");
    // brings back someone who left, never someone removed or already active
    expect(q.sql).toContain("ON CONFLICT (space_id, user_id) DO UPDATE SET status = 'active', joined_at = EXCLUDED.joined_at WHERE space_members.status = 'left' RETURNING space_id");
    expect(q.sql).toContain("UPDATE space_invites u SET uses = u.uses + 1 FROM inv WHERE u.code_hash = inv.code_hash AND EXISTS (SELECT 1 FROM joined)");
    expect(q.params.slice(0, 2)).toEqual(["h", "u2"]);
    answer = () => [{ space_id: "sp_1", joined: false, used: "0" }];
    expect(await db.acceptInvite("h", "u2")).toEqual({ spaceId: "sp_1", joined: false });
    answer = () => [];
    expect(await db.acceptInvite("h", "u2")).toBeNull();
  });

  it("codes are 12 URL-safe characters and differ each time", () => {
    const codes = new Set(Array.from({ length: 50 }, () => newInviteCode().code));
    expect(codes.size).toBe(50);
    for (const c of codes) expect(c).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });
});
