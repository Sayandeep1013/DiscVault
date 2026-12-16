import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL, freshDatabase, json, req, seedSession } from "./pg-helpers";

// F2: announcing a folder upload (POST /api/v2/uploads/batch) against a real
// Postgres 16, with the case the redesign is for: a recorded series in five
// layers, The Series / Book 1..5 / Session 1..8 / Act 1..8, 320 files.

const GUILD = "100000000000000001";
const MB = 1024 * 1024;

type Plan = {
  serverId: string;
  parent: { id: string; path: string } | null;
  folders: Array<{ id: string; path: string; created: boolean }>;
  files: Array<{ path: string; name: string; folder: string; folderId: string | null; size: number; existing: { fileId: string; size: number } | null }>;
  totals: { files: number; bytes: number; folders: number; newFolders: number };
};

function series(root = "The Series"): Array<{ path: string; size: number }> {
  const out: Array<{ path: string; size: number }> = [];
  for (let b = 1; b <= 5; b++)
    for (let s = 1; s <= 8; s++)
      for (let a = 1; a <= 8; a++) out.push({ path: `${root}/Book ${b}/Session ${s}/Act ${a}.mp4`, size: (b * 100 + s * 10 + a) * MB });
  return out;
}

describe.skipIf(!LOCAL)("folder uploads on a real Postgres", () => {
  let db: typeof import("@/lib/db");
  let batch: typeof import("@/app/api/v2/uploads/batch/route");
  let files: typeof import("@/app/api/v2/files/route");
  let sql: Pool;
  let drop: () => Promise<void> = async () => {};
  let G = "";
  const post = async (user: string | null, body: unknown) => json(await batch.POST(req("/api/v2/uploads/batch", user, { method: "POST", body })));

  beforeAll(async () => {
    const fresh = await freshDatabase("dv_batch");
    drop = fresh.drop;
    sql = new Pool({ connectionString: fresh.url, max: 2 });
    db = await import("@/lib/db");
    await db.memberSpaceIds("nobody"); // makes the schema
    for (const u of ["alice", "bob", "carol", "dave"]) {
      await sql.query(`INSERT INTO users (id, username, avatar, created_at) VALUES ($1, $1, NULL, '2026-01-01T00:00:00.000Z')`, [u]);
      await seedSession(sql, u);
    }
    // alice owns the server, bob has a bot in it too; carol joined by invite and has no way to upload; dave is outside
    await sql.query(
      `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_token_encrypted, vault_channel_ids, manifest_channel_id, created_at)
       VALUES ('bc_alice', 'alice', $1, 'Film Club', 'enc', '[]', 'm1', '2026-01-01T00:00:00.000Z'),
              ('bc_bob', 'bob', $1, 'Film Club', 'enc', '[]', 'm1', '2026-01-02T00:00:00.000Z')`,
      [GUILD]
    );
    await db.backfillSpaces(sql);
    G = (await sql.query(`SELECT id FROM spaces WHERE guild_id = $1`, [GUILD])).rows[0].id;
    await sql.query(`INSERT INTO space_members (space_id, user_id, role, status, joined_at) VALUES ($1, 'carol', 'member', 'active', '2026-02-01T00:00:00.000Z')`, [G]);
    batch = await import("@/app/api/v2/uploads/batch/route");
    files = await import("@/app/api/v2/files/route");
  });

  afterAll(async () => {
    await db?.closeDb().catch(() => {});
    await sql?.end().catch(() => {});
    await drop();
  });

  it("the series: 320 files, 46 folders made in one go, each file told where it goes", async () => {
    const tree = series();
    const t = performance.now();
    const r = await post("alice", { serverId: G, files: tree });
    const ms = performance.now() - t;
    console.log(`[batch] 320 files, 46 folders: ${ms.toFixed(0)} ms`);
    expect(r.status).toBe(200);
    const plan = r.body as Plan;
    expect(plan.totals).toEqual({ files: 320, bytes: tree.reduce((n, f) => n + f.size, 0), folders: 46, newFolders: 46 });
    expect(plan.parent).toBeNull();
    expect(plan.folders.slice(0, 3).map((f) => f.path)).toEqual(["The Series", "The Series/Book 1", "The Series/Book 1/Session 1"]);
    expect(plan.files[0]).toMatchObject({
      path: "The Series/Book 1/Session 1/Act 1.mp4", name: "Act 1.mp4", folder: "The Series/Book 1/Session 1", size: 111 * MB, existing: null,
    });
    expect(plan.files[319]).toMatchObject({ name: "Act 8.mp4", folder: "The Series/Book 5/Session 8" });

    // the rows: a tree with parents, made by alice
    const rows = (await sql.query(
      `SELECT c.id, c.path, c.name, p.path AS parent, c.created_by FROM folders c LEFT JOIN folders p ON p.id = c.parent_id
       WHERE c.space_id = $1 AND c.trashed_at IS NULL`,
      [G]
    )).rows as Array<{ id: string; path: string; name: string; parent: string | null; created_by: string }>;
    expect(rows).toHaveLength(46);
    for (const row of rows) {
      expect(row.parent).toBe(row.path.includes("/") ? row.path.slice(0, row.path.lastIndexOf("/")) : null);
      expect(row.created_by).toBe("alice");
    }
    const idOf = new Map(rows.map((row) => [row.path, row.id]));
    for (const f of plan.files) expect(f.folderId).toBe(idOf.get(f.folder));
  });

  it("files uploaded where it said show in their folders, and announcing again finds them", async () => {
    const plan = (await post("alice", { serverId: G, files: series() })).body as Plan;
    expect(plan.totals.newFolders).toBe(0);
    expect(plan.files.every((f) => f.existing === null)).toBe(true);
    // the uploads, as the website and the desktop app save them (with the folder the plan gave)
    for (const [i, f] of plan.files.entries()) {
      const id = `s${i}`;
      const m = {
        version: 1, fileId: id, title: f.name, originalFilename: f.name, size: f.size, mimeType: "video/mp4", chunkSize: 9 * MB,
        totalChunks: 0, fileSha256: "", createdAt: "2026-12-16T00:00:00.000Z", chunks: [],
      };
      await db.saveVaultFile(m as never, {
        ownerId: "alice", guildId: GUILD, channelId: "c1", webhookId: "300000000000000001", manifestMessageId: null, folder: f.folder,
      });
    }
    const listed = (await json(await files.GET(req("/api/v2/files", "bob")))).body.files as Array<{ manifest: { fileId: string }; folder: string; folderId: string }>;
    expect(listed).toHaveLength(320);
    const byId = new Map(listed.map((f) => [f.manifest.fileId, f]));
    for (const [i, f] of plan.files.entries()) {
      expect(byId.get(`s${i}`)).toMatchObject({ folder: f.folder, folderId: f.folderId });
    }
    expect((await sql.query(`SELECT count(*)::int AS n FROM folders WHERE space_id = $1`, [G])).rows[0].n).toBe(46);

    const again = (await post("alice", { serverId: G, files: series("the series") })).body as Plan;
    expect(again.totals.newFolders).toBe(0);
    expect(again.files[0]).toMatchObject({ folder: "The Series/Book 1/Session 1", existing: { fileId: "s0", size: 111 * MB } });
    expect(again.files.every((f, i) => f.existing?.fileId === `s${i}`)).toBe(true);
  });

  it("the website's bot uploads land in the folder too (finalize's saveFile takes the folder)", async () => {
    const m = {
      version: 1, fileId: "bot1", title: "Act 9.mp4", originalFilename: "Act 9.mp4", size: 1, mimeType: "video/mp4", chunkSize: 9 * MB,
      totalChunks: 0, fileSha256: "", createdAt: "2026-12-16T00:00:00.000Z", chunks: [],
    };
    expect(await db.saveFile(m as never, { ownerId: "bob", guildId: GUILD, manifestChannelId: "m1", manifestMessageId: null, folder: "the series/Book 1/Session 1" })).toBe("saved");
    const row = (await sql.query(`SELECT folder FROM files WHERE id = 'bot1'`)).rows[0];
    expect(row.folder).toBe("The Series/Book 1/Session 1");
    // saving it again (a sync) never moves it
    expect(await db.saveFile(m as never, { ownerId: "bob", guildId: GUILD, manifestChannelId: "m1", manifestMessageId: null, folder: "Elsewhere" })).toBe("saved");
    expect((await sql.query(`SELECT folder FROM files WHERE id = 'bot1'`)).rows[0].folder).toBe("The Series/Book 1/Session 1");
    expect((await sql.query(`SELECT count(*)::int AS n FROM folders WHERE lower(path) = 'elsewhere'`)).rows[0].n).toBe(0);
    await sql.query(`DELETE FROM files WHERE id = 'bot1'`);
  });

  it("merges into folders already there, whatever their case; into a folder; with empty folders", async () => {
    const r = await post("bob", { serverId: G, files: [{ path: "THE SERIES\\Book 6\\Session 1\\Act 1.mp4", size: 1 }] });
    expect(r.status).toBe(200);
    const plan = r.body as Plan;
    expect(plan.folders.map((f) => [f.path, f.created])).toEqual([
      ["The Series", false], ["The Series/Book 6", true], ["The Series/Book 6/Session 1", true],
    ]);
    expect(plan.files[0]!.folder).toBe("The Series/Book 6/Session 1");

    const top = plan.folders[0]!.id; // The Series
    const into = (await post("bob", { serverId: G, parentId: top, files: [{ path: "Extras/clip.mp4", size: 5 }, { path: "notes.txt", size: 1 }], folders: ["Empty/Deeper"] })).body as Plan;
    expect(into.parent).toEqual({ id: top, path: "The Series" });
    expect(into.folders.map((f) => f.path)).toEqual(["The Series/Empty", "The Series/Empty/Deeper", "The Series/Extras"]);
    expect(into.files.map((f) => [f.folder, f.folderId === null])).toEqual([["The Series/Extras", false], ["The Series", false]]);
    expect(into.files[1]!.folderId).toBe(top);
    expect(into.totals).toEqual({ files: 2, bytes: 6, folders: 3, newFolders: 3 });
  });

  it("refuses outsiders, members who can't upload, a folder that isn't there, and bad bodies", async () => {
    const one = [{ path: "x/y.bin", size: 1 }];
    expect((await post(null, { serverId: G, files: one })).status).toBe(401);
    expect((await post("dave", { serverId: G, files: one })).status).toBe(403);
    const carol = await post("carol", { serverId: G, files: one });
    expect(carol.status).toBe(409);
    expect(carol.body.error).toMatch(/can't upload into this server/);
    expect((await post("alice", { serverId: "sp_nope", files: one })).status).toBe(404);
    expect((await post("alice", { serverId: G, parentId: "fo_nope", files: one })).status).toBe(404);
    expect((await post("alice", { serverId: G, files: [{ path: "a/b.bin", size: 1 }, { path: "A/B.bin", size: 2 }] })).body.error).toMatch(/listed twice/);
    expect((await post("alice", { serverId: G, files: [{ path: `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}/${"g".repeat(60)}/${"h".repeat(60)}/x.bin`, size: 1 }] })).status).toBe(400);
    for (const body of [null, {}, { serverId: G }, { serverId: G, files: [] }, { serverId: G, files: [{ path: "a.bin", size: -1 }] }, { serverId: G, files: [{ path: "a/", size: 1 }] }, { serverId: G, files: [{ path: "../a.bin", size: 1 }] }]) {
      expect((await post("alice", body)).status, JSON.stringify(body)).toBe(400);
    }
    // nothing was made by the refusals
    expect((await sql.query(`SELECT count(*)::int AS n FROM folders WHERE lower(path) LIKE 'x%' OR lower(path) LIKE 'a%'`)).rows[0].n).toBe(0);
  });

  it("a trashed folder can't be uploaded into", async () => {
    const extras = (await sql.query(`SELECT id FROM folders WHERE path = 'The Series/Extras'`)).rows[0].id as string;
    await sql.query(`UPDATE folders SET trashed_at = '2026-12-16T00:00:00.000Z', trashed_by = 'alice', trashed_with = id WHERE id = $1`, [extras]);
    expect((await post("alice", { serverId: G, parentId: extras, files: [{ path: "z.bin", size: 1 }] })).status).toBe(404);
  });
});
