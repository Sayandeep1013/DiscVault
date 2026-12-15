import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

// Record every SQL call instead of talking to Postgres.
const calls: Array<{ sql: string; params: unknown[] }> = [];
vi.mock("pg", () => {
  class Pool {
    on() {}
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: [] };
    }
  }
  return { Pool };
});

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

beforeEach(() => {
  process.env.DATABASE_URL = "postgres://test/test";
  calls.length = 0;
  vi.resetModules(); // fresh db module, so start-up migrations run in every test
});

describe("sessions are stored hashed", () => {
  it("createSession writes the hash, never the token", async () => {
    const { createSession } = await import("@/lib/db");
    await createSession("plain-token-abc", "user-1", "desktop");
    const insert = calls.find((c) => c.sql.includes("INSERT INTO sessions"))!;
    expect(insert.params[0]).toBe(sha("plain-token-abc"));
    expect(JSON.stringify(insert.params)).not.toContain("plain-token-abc");
    expect(insert.params[3]).toBe("desktop");
  });

  it("lookup and delete use the hash", async () => {
    const { getUserBySession, deleteSession } = await import("@/lib/db");
    await getUserBySession("plain-token-abc");
    await deleteSession("plain-token-abc");
    const lookup = calls.find((c) => c.sql.includes("FROM sessions s"))!;
    const del = calls.find((c) => c.sql.includes("DELETE FROM sessions"))!;
    expect(lookup.params[0]).toBe(sha("plain-token-abc"));
    expect(del.params[0]).toBe(sha("plain-token-abc"));
  });

  it("the one-time migration only touches unhashed rows", async () => {
    const { getUserBySession } = await import("@/lib/db");
    await getUserBySession("x");
    const migration = calls.find((c) => c.sql.includes("UPDATE sessions"));
    expect(migration?.sql).toMatch(/WHERE hashed = false/);
    expect(migration?.sql).toMatch(/sha256/);
  });
});

describe("bot paths never read webhook vaults", () => {
  it("every bot config query filters kind = 'bot'", async () => {
    const db = await import("@/lib/db");
    await db.getBotConfig("u");
    await db.getAllBotConfigs("u");
    await db.getDecryptedBotToken("u", "g").catch(() => null);
    await db.getDecryptedBotToken("u").catch(() => null);
    await db.removeBotConfig("u", "g");
    // The library listing reads every vault kind on purpose (S6): test/db-listing.test.ts
    // The start-up servers backfill reads every vault kind too (test/servers.test.ts)
    const reads = calls.filter(
      (c) => /FROM bot_configs|JOIN bot_configs/.test(c.sql) && !/^\s*(CREATE|ALTER|INSERT INTO space)/.test(c.sql)
    );
    expect(reads.length).toBe(5);
    for (const r of reads) expect(r.sql).toMatch(/kind = 'bot'/);
  });
});

describe("vault files", () => {
  it("saving refuses to take over another owner's or webhook's file", async () => {
    const db = await import("@/lib/db");
    await db.saveVaultFile(
      { version: 1, fileId: "vv_abcdefghij", title: "t", originalFilename: "t", size: 0, mimeType: "x", chunkSize: 1, totalChunks: 0, fileSha256: "", createdAt: "2026-12-14", chunks: [] },
      { ownerId: "u1", guildId: "g", channelId: "c", webhookId: "w", manifestMessageId: null }
    );
    const insert = calls.find((c) => c.sql.includes("INSERT INTO files"))!;
    expect(insert.sql).toMatch(/WHERE files\.owner_id = EXCLUDED\.owner_id AND files\.webhook_id = EXCLUDED\.webhook_id AND files\.deleted_at IS NULL/);
    expect(insert.sql).toMatch(/RETURNING id/);
  });

  it("listing returns each file once, by server membership", async () => {
    const db = await import("@/lib/db");
    await db.listVaultFiles("u1");
    const q = calls.find((c) => c.sql.includes("FROM files f"))!;
    // D3: access is an active member row, not having a vault in the guild
    expect(q.sql).toMatch(/EXISTS \(SELECT 1 FROM space_members/);
    expect(q.sql).toMatch(/status = 'active'/);
    expect(q.sql).not.toMatch(/bot_configs/);
    // only one-row joins (a guild has one server, a file one uploader)
    expect(q.sql).toMatch(/LEFT JOIN spaces sp ON sp\.guild_id = f\.guild_id/);
    expect(q.sql).toMatch(/LEFT JOIN users u ON u\.id = f\.owner_id/);
  });
});
