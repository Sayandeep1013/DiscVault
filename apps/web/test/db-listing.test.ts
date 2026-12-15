import { beforeEach, describe, expect, it, vi } from "vitest";

// Listing: the library query lists each file once, shows the files of servers
// where the user is an active member plus their own (sharing S1), and names a
// webhook vault plainly. Postgres is replaced; the SQL is checked as sent.

const queries: Array<{ sql: string; params: unknown[] }> = [];
let listingRows: unknown[] = [];
let vaultRows: unknown[] = [];
let upsertRows: unknown[] = [];

vi.mock("pg", () => ({
  Pool: class {
    on() {}
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (sql.includes("FROM files f")) return { rows: listingRows };
      if (sql.includes("SELECT 1 FROM bot_configs WHERE user_id = $1 LIMIT 1")) return { rows: vaultRows };
      if (sql.includes("INSERT INTO files")) return { rows: upsertRows };
      return { rows: [] };
    }
  },
}));

process.env.DATABASE_URL = "postgres://test";
const { listFilesForUser, saveFile, userHasAnyVault } = await import("@/lib/db");

const m = (id: string) => JSON.stringify({ version: 1, fileId: id, title: id, originalFilename: `${id}.bin`, size: 1,
  mimeType: "x", chunkSize: 1, totalChunks: 0, fileSha256: "", createdAt: "2026-12-14", chunks: [] });

beforeEach(() => {
  queries.length = 0;
  listingRows = [];
  vaultRows = [];
  upsertRows = [];
});

describe("listFilesForUser", () => {
  it("follows server membership, plus the user's own files, once per file", async () => {
    await listFilesForUser("u1");
    const q = queries.find((x) => x.sql.includes("FROM files f"))!;
    expect(q.params).toEqual(["u1"]);
    expect(q.sql).not.toMatch(/kind\s*=\s*'bot'/);
    // only joins that match one row per file: a guild has one server, a file one uploader
    expect(q.sql.match(/\bJOIN\b/g)?.length).toBe(3);
    expect(q.sql).toMatch(/LEFT JOIN spaces sp ON sp\.guild_id = f\.guild_id/);
    expect(q.sql).toMatch(/LEFT JOIN users u ON u\.id = f\.owner_id/);
    expect(q.sql).toMatch(/f\.owner_id = \$1 OR EXISTS \(SELECT 1 FROM space_members am JOIN spaces asp/);
    expect(q.sql).toMatch(/am\.status = 'active'/);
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

  it("names the server by its DiscVault name, and its owner may change any file in it", async () => {
    listingRows = [
      { manifest_json: m("a"), owner_id: "u2", guild_id: "g1", webhook_id: "555", guild_name: "Old name", folder: "Movies/2024",
        space_id: "sp_1", space_name: "Film club", space_owner_id: "u1", uploader_name: "friend" },
      { manifest_json: m("b"), owner_id: "u2", guild_id: "g2", webhook_id: null, guild_name: null, folder: "",
        space_id: "sp_2", space_name: "Theirs", space_owner_id: "u2", uploader_name: "friend" },
    ];
    const files = await listFilesForUser("u1");
    expect(files.map((f) => [f._serverName, f._serverId, f._folder, f._uploader, f._canEdit, f._canDelete])).toEqual([
      ["Film club", "sp_1", "Movies/2024", { id: "u2", name: "friend" }, true, true],
      ["Theirs", "sp_2", "", { id: "u2", name: "friend" }, false, false],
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

describe("saveFile (bot path and sync): no file id takeover", () => {
  const manifest = JSON.parse(m("vv_AbCdEfG")) as Parameters<typeof saveFile>[0];
  const meta = { ownerId: "u1", guildId: "g1", manifestChannelId: "mc", manifestMessageId: "9" };

  it("only updates a live, bot-posted row with the same owner, and never moves ownership", async () => {
    upsertRows = [{ id: "vv_AbCdEfG" }];
    expect(await saveFile(manifest, meta)).toBe("saved");
    const q = queries.find((x) => x.sql.includes("INSERT INTO files"))!;
    const sql = q.sql.replace(/\s+/g, " ");
    expect(sql).toMatch(/ON CONFLICT\(id\) DO UPDATE SET .* WHERE files\.owner_id IS NOT DISTINCT FROM EXCLUDED\.owner_id AND files\.deleted_at IS NULL AND files\.webhook_id IS NULL RETURNING id/);
    expect(sql).not.toMatch(/owner_id = COALESCE/);
    expect(q.params[0]).toBe("vv_AbCdEfG");
    expect(q.params[9]).toBe("u1");
  });

  it("no row inserted or updated is a conflict", async () => {
    upsertRows = [];
    expect(await saveFile(manifest, meta)).toBe("conflict");
    expect(await saveFile(manifest, { ...meta, ownerId: null })).toBe("conflict");
  });
});
