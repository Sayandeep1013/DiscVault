import { beforeEach, describe, expect, it, vi } from "vitest";

// S6 listing join: the library query counts every vault a user has in a server
// (bot, current webhook, older webhook), lists each file once, and names a
// webhook vault plainly. Postgres is replaced; the SQL is checked as sent.

const queries: Array<{ sql: string; params: unknown[] }> = [];
let listingRows: unknown[] = [];
let vaultRows: unknown[] = [];

vi.mock("pg", () => ({
  Pool: class {
    on() {}
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (sql.includes("FROM files f")) return { rows: listingRows };
      if (sql.includes("SELECT 1 FROM bot_configs WHERE user_id = $1 LIMIT 1")) return { rows: vaultRows };
      return { rows: [] };
    }
  },
}));

process.env.DATABASE_URL = "postgres://test";
const { listFilesForUser, userHasAnyVault } = await import("@/lib/db");

const m = (id: string) => JSON.stringify({ version: 1, fileId: id, title: id, originalFilename: `${id}.bin`, size: 1,
  mimeType: "x", chunkSize: 1, totalChunks: 0, fileSha256: "", createdAt: "2026-12-14", chunks: [] });

beforeEach(() => {
  queries.length = 0;
  listingRows = [];
  vaultRows = [];
});

describe("listFilesForUser", () => {
  it("joins on any vault kind, once per file", async () => {
    await listFilesForUser("u1");
    const q = queries.find((x) => x.sql.includes("FROM files f"))!;
    expect(q.params).toEqual(["u1"]);
    expect(q.sql).not.toMatch(/kind\s*=\s*'bot'/);
    expect(q.sql).not.toMatch(/\bJOIN\b/); // a JOIN would repeat a file per matching vault
    expect(q.sql).toMatch(/EXISTS \(SELECT 1 FROM bot_configs b WHERE b\.user_id = \$1 AND b\.guild_id = f\.guild_id\)/);
    expect(q.sql).toMatch(/deleted_at IS NULL/);
  });

  it("names the server, or 'Your vault channel' for a webhook vault without one", async () => {
    listingRows = [
      { manifest_json: m("wh"), owner_id: "u1", guild_id: "g1", webhook_id: "555", guild_name: null },
      { manifest_json: m("bot"), owner_id: "u2", guild_id: "g2", webhook_id: null, guild_name: "Friends" },
      { manifest_json: m("old"), owner_id: null, guild_id: "g3", webhook_id: null, guild_name: null },
    ];
    const files = await listFilesForUser("u1");
    expect(files.map((f) => [f.fileId, f._serverName, f._guildId, f._canDelete])).toEqual([
      ["wh", "Your vault channel", "g1", true],
      ["bot", "Friends", "g2", false],
      ["old", "g3", "g3", false],
    ]);
  });
});

describe("userHasAnyVault", () => {
  it("counts bot and webhook rows alike", async () => {
    vaultRows = [{ "?column?": 1 }];
    expect(await userHasAnyVault("u1")).toBe(true);
    const q = queries.find((x) => x.sql.includes("SELECT 1 FROM bot_configs"))!;
    expect(q.sql).not.toMatch(/kind/);
    vaultRows = [];
    expect(await userHasAnyVault("u1")).toBe(false);
  });
});
