import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Manifest } from "@discvault/core";
import { LOCAL, freshDatabase, json, req, seedSession } from "./pg-helpers";

// The drive redesign's server side (docs/redesign/PLAN.md, F1-F5) against a
// real Postgres 16: the SQL and the route handlers together, nothing mocked
// but Discord. Old clients (desktop 0.1.x, today's website) only know
// files.folder and don't know Trash; every block checks they still see the
// right thing.
//   pnpm --filter @discvault/web test:pg

const pending: Array<Promise<unknown>> = [];
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<unknown>) => { pending.push(Promise.resolve().then(fn)); },
}));

type Db = typeof import("@/lib/db");
let db: Db;
let sql: Pool;
let drop: () => Promise<void> = async () => {};
let G1 = ""; // alice's server
const G1_GUILD = "100000000000000001";
const G1_CHANNEL = "200000000000000001";

const one = async <T>(text: string, params: unknown[] = []): Promise<T> => (await sql.query(text, params)).rows[0] as T;
const all = async <T>(text: string, params: unknown[] = []): Promise<T[]> => (await sql.query(text, params)).rows as T[];
const folderOf = async (fileId: string) => (await one<{ folder: string }>(`SELECT folder FROM files WHERE id = $1`, [fileId])).folder;
const folderId = async (path: string) =>
  (await one<{ id: string }>(`SELECT id FROM folders WHERE space_id = $1 AND trashed_at IS NULL AND lower(path) = lower($2)`, [G1, path])).id;
const livePaths = async () =>
  (await all<{ path: string }>(`SELECT path FROM folders WHERE space_id = $1 AND trashed_at IS NULL ORDER BY lower(path) COLLATE "C"`, [G1])).map((r) => r.path);

function emptyManifest(fileId: string, title = fileId): Manifest {
  return {
    version: 1, fileId, title, originalFilename: title, size: 0, mimeType: "application/octet-stream", chunkSize: 1000,
    totalChunks: 0, fileSha256: "", createdAt: "2026-12-16T00:00:00.000Z", chunks: [],
  };
}

async function seedFile(id: string, owner: string | null, folder: string, opts: { deleted?: boolean; size?: number; mime?: string; title?: string; createdAt?: string } = {}) {
  const title = opts.title ?? id;
  const m = { ...emptyManifest(id, title), size: opts.size ?? 1000, mimeType: opts.mime ?? "video/mp4" };
  await sql.query(
    `INSERT INTO files (id, title, filename, size, mime_type, total_chunks, file_sha256, created_at, manifest_json,
       owner_id, guild_id, manifest_channel_id, deleted_at, folder)
     VALUES ($1, $2, $2, $3, $4, 0, '', $5, $6, $7, $8, $9, $10, $11)`,
    [id, title, m.size, m.mimeType, opts.createdAt ?? "2026-12-01T00:00:00.000Z", JSON.stringify(m), owner, G1_GUILD,
     G1_CHANNEL, opts.deleted ? "2026-12-02T00:00:00.000Z" : null, folder]
  );
}

describe.skipIf(!LOCAL)("the drive on a real Postgres", () => {
  let folders: typeof import("@/app/api/v2/folders/route");
  let folder: typeof import("@/app/api/v2/folders/[folderId]/route");
  let files: typeof import("@/app/api/v2/files/route");
  let file: typeof import("@/app/api/v2/files/[fileId]/route");
  let links: typeof import("@/app/api/v2/files/[fileId]/links/route");
  const fp = (folderId: string) => ({ params: Promise.resolve({ folderId }) });
  const fi = (fileId: string) => ({ params: Promise.resolve({ fileId }) });

  beforeAll(async () => {
    const fresh = await freshDatabase("dv_drive");
    drop = fresh.drop;
    sql = new Pool({ connectionString: fresh.url, max: 2 });
    db = await import("@/lib/db");
    await db.memberSpaceIds("nobody"); // makes the schema
    for (const u of ["alice", "bob", "carol", "dave"]) {
      await sql.query(`INSERT INTO users (id, username, avatar, created_at) VALUES ($1, $1, NULL, '2026-01-01T00:00:00.000Z')`, [u]);
    }
    // alice connected first (owner); bob has a bot there too; carol a webhook vault (the desktop app); dave nothing
    await sql.query(
      `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_token_encrypted, vault_channel_ids, manifest_channel_id, created_at)
       VALUES ('bc_alice', 'alice', $1, 'Film Club', 'enc', '[]', 'm1', '2026-01-01T00:00:00.000Z'),
              ('bc_bob', 'bob', $1, 'Film Club', 'enc', '[]', 'm1', '2026-01-02T00:00:00.000Z')`,
      [G1_GUILD]
    );
    await sql.query(
      `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_username, bot_token_encrypted, vault_channel_ids,
         manifest_channel_id, created_at, kind, webhook_id, webhook_token_encrypted, active)
       VALUES ('wh_W1', 'carol', $1, '', '', '', '[]', $2, '2026-01-03T00:00:00.000Z', 'webhook', '300000000000000001', 'enc', true)`,
      [G1_GUILD, G1_CHANNEL]
    );
    await seedFile("a1", "alice", "Movies/2024");
    await seedFile("b1", "bob", "Movies/2024");
    await seedFile("a2", "alice", "movies/old"); // another case of the same folder
    await seedFile("b2", "bob", "bob stuff/sub");
    await seedFile("a3", "alice", "");
    await seedFile("gone", "alice", "Gone/x", { deleted: true });
    for (const u of ["alice", "bob", "dave"]) await seedSession(sql, u);
    await seedSession(sql, "carol", "desktop");
    await db.backfillSpaces(sql);
    G1 = (await one<{ id: string }>(`SELECT id FROM spaces WHERE guild_id = $1`, [G1_GUILD])).id;

    folders = await import("@/app/api/v2/folders/route");
    folder = await import("@/app/api/v2/folders/[folderId]/route");
    files = await import("@/app/api/v2/files/route");
    file = await import("@/app/api/v2/files/[fileId]/route");
    links = await import("@/app/api/v2/files/[fileId]/links/route");
  });

  afterAll(async () => {
    await Promise.allSettled(pending);
    await db?.closeDb().catch(() => {});
    await sql?.end().catch(() => {});
    await drop();
  });

  describe("F1 folders", () => {
    it("the backfill makes a row for every folder path of a live file, with parents, and is safe to run again", async () => {
      await db.backfillFolders(sql);
      const rows = await all<{ lp: string; parent: string | null }>(
        `SELECT lower(c.path) AS lp, lower(p.path) AS parent FROM folders c LEFT JOIN folders p ON p.id = c.parent_id
         WHERE c.space_id = $1 ORDER BY lower(c.path) COLLATE "C"`,
        [G1]
      );
      expect(rows).toEqual([
        { lp: "bob stuff", parent: null },
        { lp: "bob stuff/sub", parent: "bob stuff" },
        { lp: "movies", parent: null },
        { lp: "movies/2024", parent: "movies" },
        { lp: "movies/old", parent: "movies" },
      ]); // "Movies" and "movies" are one folder; a deleted file's "Gone/x" makes nothing
      expect(await one(`SELECT name FROM folders WHERE lower(path) = 'movies/2024'`)).toEqual({ name: "2024" });
      await db.backfillFolders(sql);
      expect(await one(`SELECT count(*)::int AS n FROM folders`)).toEqual({ n: 5 });
    });

    it("any member lists the folders; canEdit says who may change each; outsiders get 403", async () => {
      const bob = await json(await folders.GET(req(`/api/v2/folders?serverId=${G1}`, "bob")));
      expect(bob.status).toBe(200);
      const edit = Object.fromEntries((bob.body.folders as Array<{ path: string; canEdit: boolean }>).map((f) => [f.path.toLowerCase(), f.canEdit]));
      expect(edit).toEqual({ "bob stuff": true, "bob stuff/sub": true, movies: false, "movies/2024": false, "movies/old": false });
      const alice = await json(await folders.GET(req(`/api/v2/folders?serverId=${G1}`, "alice")));
      expect((alice.body.folders as Array<{ canEdit: boolean }>).every((f) => f.canEdit)).toBe(true); // the owner
      expect((await folders.GET(req(`/api/v2/folders?serverId=${G1}`, "dave"))).status).toBe(403);
      expect((await folders.GET(req(`/api/v2/folders?serverId=${G1}`, null))).status).toBe(401);
    });

    it("the backfill waits for a folder delete in progress, so it never brings back a folder just sent to Trash", async () => {
      await seedFile("ghostfile", "alice", "Ghost"); // a path with no row yet
      const t = await sql.connect();
      try {
        // a delete of "Ghost" in progress: the server's update lock, the row made and trashed with its file
        await t.query("BEGIN");
        await t.query(`SELECT id FROM spaces WHERE id = $1 FOR UPDATE`, [G1]);
        await t.query(`UPDATE files SET trashed_at = '2026-12-16T00:00:00.000Z', trashed_by = 'alice' WHERE id = 'ghostfile'`);
        await t.query(
          `INSERT INTO folders (id, space_id, parent_id, name, path, created_by, created_at, trashed_at, trashed_by, trashed_with)
           VALUES ('fo_ghost', $1, NULL, 'Ghost', 'Ghost', 'alice', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z', 'alice', 'fo_ghost')`,
          [G1]
        );
        const backfill = db.backfillFolders(sql);
        await new Promise((r) => setTimeout(r, 300));
        await t.query("COMMIT");
        await backfill;
      } finally {
        t.release();
      }
      expect(await all(`SELECT id FROM folders WHERE lower(path) = 'ghost' AND trashed_at IS NULL`)).toEqual([]);
      await sql.query(`DELETE FROM files WHERE id = 'ghostfile'`);
      await sql.query(`DELETE FROM folders WHERE id = 'fo_ghost'`);
    });

    it("someone removed from the server can't make folders in it by moving their own file", async () => {
      await sql.query(`INSERT INTO users (id, username, avatar, created_at) VALUES ('erin', 'erin', NULL, '2026-01-01T00:00:00.000Z')`);
      await sql.query(`INSERT INTO space_members (space_id, user_id, role, status, joined_at) VALUES ($1, 'erin', 'member', 'removed', '2026-02-01T00:00:00.000Z')`, [G1]);
      await seedSession(sql, "erin");
      await seedFile("e1", "erin", "");
      try {
        const r = await json(await file.PATCH(req("/", "erin", { method: "PATCH", body: { folder: "Erin's new/deep" } }), fi("e1")));
        expect(r.status).toBe(403);
        expect(r.body.error).toMatch(/removed/i);
        expect(await all(`SELECT id FROM folders WHERE lower(path) LIKE 'erin%'`)).toEqual([]);
        expect(await folderOf("e1")).toBe("");
        // a folder that is there is fine, in its own case
        expect((await file.PATCH(req("/", "erin", { method: "PATCH", body: { folder: "MOVIES/2024" } }), fi("e1"))).status).toBe(200);
        expect(await folderOf("e1")).toBe("Movies/2024");
      } finally {
        await sql.query(`DELETE FROM files WHERE id = 'e1'`);
        await sql.query(`DELETE FROM space_members WHERE user_id = 'erin'`);
      }
    });

    it("makes a folder; the same name in any case is a 409 with the folder; bad names are 400", async () => {
      const parentId = await folderId("bob stuff");
      const made = await json(await folders.POST(req("/api/v2/folders", "bob", { method: "POST", body: { serverId: G1, parentId, name: " New " } })));
      expect(made.status).toBe(201);
      expect(made.body.folder).toMatchObject({ path: "bob stuff/New", name: "New", parentId, createdBy: { id: "bob" }, canEdit: true });
      const again = await json(await folders.POST(req("/api/v2/folders", "alice", { method: "POST", body: { serverId: G1, parentId, name: "new" } })));
      expect(again.status).toBe(409);
      expect(again.body.folder).toMatchObject({ id: made.body.folder.id });
      for (const name of ["a/b", "", ".."]) {
        expect((await folders.POST(req("/api/v2/folders", "bob", { method: "POST", body: { serverId: G1, name } }))).status).toBe(400);
      }
      expect((await folders.POST(req("/api/v2/folders", "dave", { method: "POST", body: { serverId: G1, name: "X" } }))).status).toBe(403);
      expect((await folders.POST(req("/api/v2/folders", "bob", { method: "POST", body: { serverId: G1, parentId: "fo_nope", name: "X" } }))).status).toBe(404);
    });

    it("renaming rewrites every path inside, folders and files, in one go; only the owner when others' files are inside", async () => {
      const movies = await folderId("movies");
      const refused = await json(await folder.PATCH(req("/", "bob", { method: "PATCH", body: { name: "Films" } }), fp(movies)));
      expect(refused.status).toBe(403);
      const ok = await json(await folder.PATCH(req("/", "alice", { method: "PATCH", body: { name: "Films" } }), fp(movies)));
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ folder: { id: movies, path: "Films", name: "Films" }, movedFiles: 3 });
      expect(await folderOf("a1")).toBe("Films/2024");
      expect(await folderOf("b1")).toBe("Films/2024");
      expect(await folderOf("a2")).toBe("Films/old");
      expect(await livePaths()).toEqual(["bob stuff", "bob stuff/New", "bob stuff/sub", "Films", "Films/2024", "Films/old"]);
      // what an old client reads: the same paths on the files
      const listed = await json(await files.GET(req("/api/v2/files", "carol")));
      const a1 = (listed.body.files as Array<{ manifest: Manifest; folder: string; folderId: string | null }>).find((f) => f.manifest.fileId === "a1");
      expect(a1).toMatchObject({ folder: "Films/2024", folderId: await folderId("Films/2024") });
    });

    it("moving: into another folder, never into itself, never onto a taken name; outsiders see nothing", async () => {
      const films = await folderId("Films");
      const inside = await json(await folder.PATCH(req("/", "alice", { method: "PATCH", body: { parentId: await folderId("Films/2024") } }), fp(films)));
      expect(inside.status).toBe(400);
      const bobStuff = await folderId("bob stuff");
      const moved = await json(await folder.PATCH(req("/", "bob", { method: "PATCH", body: { parentId: films } }), fp(bobStuff)));
      expect(moved.status).toBe(200);
      expect(moved.body.folder).toMatchObject({ path: "Films/bob stuff", parentId: films });
      expect(await folderOf("b2")).toBe("Films/bob stuff/sub");
      expect(await livePaths()).toContain("Films/bob stuff/New");
      // back to the top, renamed on the way
      const back = await json(await folder.PATCH(req("/", "bob", { method: "PATCH", body: { parentId: null, name: "Bob's" } }), fp(bobStuff)));
      expect(back.body.folder).toMatchObject({ path: "Bob's", parentId: null });
      expect(await folderOf("b2")).toBe("Bob's/sub");
      // a name already taken there
      const clash = await json(await folder.PATCH(req("/", "alice", { method: "PATCH", body: { parentId: null, name: "bob's" } }), fp(await folderId("Films/old"))));
      expect(clash.status).toBe(409);
      expect(await folderOf("a2")).toBe("Films/old");
      expect((await folder.PATCH(req("/", "dave", { method: "PATCH", body: { name: "Mine" } }), fp(films))).status).toBe(404);
    });

    it("old clients' paths make their folder rows, in the stored case", async () => {
      // the desktop app 0.1.x moves a file by path
      const moved = await json(await file.PATCH(req("/", "bob", { method: "PATCH", body: { folder: "films/2025" } }), fi("b1")));
      expect(moved.status).toBe(200);
      expect(await folderOf("b1")).toBe("Films/2025");
      expect(await one(`SELECT created_by, parent_id FROM folders WHERE path = 'Films/2025'`)).toEqual({
        created_by: "bob", parent_id: await folderId("Films"),
      });
      // and uploads into a new path (an empty file: no pieces to check)
      const up = await json(await files.POST(req("/api/v2/files", "carol", {
        method: "POST", body: { manifest: emptyManifest("vv_carol0001", "notes.txt"), guildId: G1_GUILD, folder: "Inbox/deep" },
      })));
      expect(up.status).toBe(200);
      expect(await folderOf("vv_carol0001")).toBe("Inbox/deep");
      expect(await livePaths()).toEqual(expect.arrayContaining(["Inbox", "Inbox/deep"]));
      // into an existing folder in another case
      expect(await db.saveVaultFile(emptyManifest("vv_carol0002"), {
        ownerId: "carol", guildId: G1_GUILD, channelId: G1_CHANNEL, webhookId: "300000000000000001", manifestMessageId: null, folder: "INBOX",
      })).toBe("saved");
      expect(await folderOf("vv_carol0002")).toBe("Inbox");
    });

    it("a file moves by folder id too; null is the top level; another server's folder is refused", async () => {
      const inbox = await folderId("Inbox");
      expect((await file.PATCH(req("/", "alice", { method: "PATCH", body: { folderId: inbox } }), fi("a3"))).status).toBe(200);
      expect(await folderOf("a3")).toBe("Inbox");
      expect((await file.PATCH(req("/", "alice", { method: "PATCH", body: { folderId: null } }), fi("a3"))).status).toBe(200);
      expect(await folderOf("a3")).toBe("");
      expect((await file.PATCH(req("/", "alice", { method: "PATCH", body: { folderId: "fo_nope" } }), fi("a3"))).status).toBe(404);
      expect((await file.PATCH(req("/", "alice", { method: "PATCH", body: { folderId: inbox, folder: "X" } }), fi("a3"))).status).toBe(400);
    });

    it("deleting sends the folder and everything in it to Trash; old clients stop seeing those files", async () => {
      const films = await folderId("Films");
      expect((await folder.DELETE(req("/", "bob", { method: "DELETE" }), fp(films))).status).toBe(403); // alice's files inside
      const del = await json(await folder.DELETE(req("/", "alice", { method: "DELETE" }), fp(films)));
      expect(del.status).toBe(200);
      expect(del.body).toEqual({ ok: true, trashed: { folders: 4, files: 3 } }); // Films, 2024 (a1), old (a2), 2025 (b1)
      const trashed = await all<{ id: string; trashed_by: string; trashed_with: string }>(
        `SELECT id, trashed_by, trashed_with FROM files WHERE trashed_at IS NOT NULL ORDER BY id`
      );
      expect(trashed).toEqual([
        { id: "a1", trashed_by: "alice", trashed_with: films },
        { id: "a2", trashed_by: "alice", trashed_with: films },
        { id: "b1", trashed_by: "alice", trashed_with: films },
      ]);
      // the desktop app's list and the website's list
      const v2 = (await json(await files.GET(req("/api/v2/files", "bob")))).body.files as Array<{ manifest: Manifest }>;
      expect(v2.map((f) => f.manifest.fileId).sort()).toEqual(["a3", "b2", "vv_carol0001", "vv_carol0002"]);
      expect((await db.listFilesForUser("bob")).map((f) => f.fileId).sort()).toEqual(["a3", "b2", "vv_carol0001", "vv_carol0002"]);
      expect((await db.listServers("alice"))[0]).toMatchObject({ fileCount: 4 });
      // no download links for a file in Trash, and no moving it
      expect((await links.GET(req("/?from=0&count=1", "bob"), fi("b1"))).status).toBe(404);
      expect((await file.PATCH(req("/", "bob", { method: "PATCH", body: { title: "x" } }), fi("b1"))).status).toBe(404);
      // the name is free again
      expect(await livePaths()).not.toContain("Films");
      const again = await folders.POST(req("/api/v2/folders", "bob", { method: "POST", body: { serverId: G1, name: "Films" } }));
      expect(again.status).toBe(201);
    });
  });

  describe("F3 Trash", () => {
    let trashRoute: typeof import("@/app/api/v2/trash/route");
    let restoreRoute: typeof import("@/app/api/v2/trash/restore/route");
    let trashLib: typeof import("@/lib/trash");
    // Discord, as the server's webhook calls reach it: which messages were deleted, through which webhook
    const discordDeletes: string[] = [];
    const GONE_WEBHOOK = "400000000000000009";
    const ALICE_WEBHOOK = "400000000000000001";
    const CAROL_WEBHOOK = "300000000000000001";

    async function seedWebhookFile(
      id: string, owner: string, webhookId: string, messageIds: string[],
      opts: { folder?: string; trashedAt?: string | null; trashedBy?: string } = {}
    ) {
      const m: Manifest = {
        version: 1, fileId: id, title: id, originalFilename: id, size: messageIds.length, mimeType: "video/mp4", chunkSize: 1,
        totalChunks: messageIds.length, fileSha256: "", createdAt: "2026-12-01T00:00:00.000Z",
        chunks: messageIds.map((mid, index) => ({
          index, discordGuildId: G1_GUILD, discordChannelId: G1_CHANNEL, discordMessageId: mid, attachmentName: `${id}.part${index}`, chunkSha256: "",
        })),
      };
      await sql.query(
        `INSERT INTO files (id, title, filename, size, mime_type, total_chunks, file_sha256, created_at, manifest_json,
           owner_id, guild_id, manifest_channel_id, webhook_id, folder, trashed_at, trashed_by)
         VALUES ($1, $1, $1, $2::int, 'video/mp4', $2::int, '', '2026-12-01T00:00:00.000Z', $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, messageIds.length, JSON.stringify(m), owner, G1_GUILD, G1_CHANNEL, webhookId, opts.folder ?? "",
         opts.trashedAt ?? null, opts.trashedAt ? (opts.trashedBy ?? owner) : null]
      );
    }
    const stateOf = async (id: string) =>
      one<{ trashed: boolean; deleted: boolean }>(
        `SELECT trashed_at IS NOT NULL AS trashed, deleted_at IS NOT NULL AS deleted FROM files WHERE id = $1`, [id]
      );
    const trashIds = (body: Record<string, any>) => (body.files as Array<{ manifest: Manifest }>).map((f) => f.manifest.fileId).sort();

    beforeAll(async () => {
      process.env.ENCRYPTION_KEY = "ab".repeat(32);
      const { encryptToken } = await import("@/lib/crypto");
      await sql.query(`UPDATE bot_configs SET webhook_token_encrypted = $1 WHERE id = 'wh_W1'`, [encryptToken("CAROL-SECRET")]);
      for (const [id, webhookId, token] of [["wh_WA", ALICE_WEBHOOK, "ALICE-SECRET"], ["wh_WG", GONE_WEBHOOK, "GONE-SECRET"]] as const) {
        await sql.query(
          `INSERT INTO bot_configs (id, user_id, guild_id, guild_name, bot_username, bot_token_encrypted, vault_channel_ids,
             manifest_channel_id, created_at, kind, webhook_id, webhook_token_encrypted, active)
           VALUES ($1, 'alice', $2, '', '', '', '[]', $3, '2025-12-01T00:00:00.000Z', 'webhook', $4, $5, false)`,
          [id, G1_GUILD, G1_CHANNEL, webhookId, encryptToken(token)]
        );
      }
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const m = /\/webhooks\/(\d+)\/([^/]+)(?:\/messages\/(\d+))?$/.exec(url);
        if (!m) return new Response("unexpected", { status: 500 });
        if (m[1] === GONE_WEBHOOK) return Response.json({ code: 10015, message: "Unknown Webhook" }, { status: 404 });
        if ((init?.method ?? "GET") === "DELETE") {
          discordDeletes.push(`${m[1]}:${m[3]}`);
          return new Response(null, { status: 204 });
        }
        return Response.json({ id: m[1], name: "DiscVault", channel_id: G1_CHANNEL });
      }));
      trashRoute = await import("@/app/api/v2/trash/route");
      restoreRoute = await import("@/app/api/v2/trash/restore/route");
      trashLib = await import("@/lib/trash");
    });

    afterAll(() => {
      vi.unstubAllGlobals();
    });

    it("files go to Trash and back; old clients' lists follow; only the uploader or the owner", async () => {
      const t = await json(await trashRoute.POST(req("/", "alice", { method: "POST", body: { files: ["a3", "vv_carol0001", "nope"] } })));
      expect(t.status).toBe(200);
      expect(t.body.trashed).toEqual({ files: ["a3", "vv_carol0001"], folders: [] }); // alice owns the server
      expect(t.body.refused).toEqual([{ kind: "file", id: "nope", status: 404, error: "File not found" }]);
      const refused = await json(await trashRoute.POST(req("/", "bob", { method: "POST", body: { files: ["vv_carol0002"] } })));
      expect(refused.body.refused).toEqual([{ kind: "file", id: "vv_carol0002", status: 403, error: expect.stringMatching(/uploaded/) }]);
      // the desktop app 0.1.x no longer lists them
      expect(trashIds((await json(await files.GET(req("/api/v2/files", "carol")))).body)).not.toContain("a3");
      // Trash: alice sees both (her file; carol's in her server); carol sees her own; bob sees neither
      const aliceTrash = (await json(await files.GET(req("/api/v2/files?trash=1", "alice")))).body;
      expect(trashIds(aliceTrash)).toEqual(expect.arrayContaining(["a3", "vv_carol0001"]));
      expect((aliceTrash.files as Array<Record<string, any>>).find((f) => f.manifest.fileId === "a3"))
        .toMatchObject({ trashedBy: "alice", trashedWith: null, trashedAt: expect.any(String) });
      expect(trashIds((await json(await files.GET(req("/api/v2/files?trash=1", "carol")))).body)).toEqual(["vv_carol0001"]);
      expect(trashIds((await json(await files.GET(req("/api/v2/files?trash=1", "bob")))).body)).not.toContain("a3");
      // carol brings hers back, into its folder
      const back = await json(await restoreRoute.POST(req("/", "carol", { method: "POST", body: { files: ["vv_carol0001", "a3"] } })));
      expect(back.body.restored.files).toEqual(["vv_carol0001"]);
      expect(back.body.refused).toEqual([{ kind: "file", id: "a3", status: 404, error: "Not in Trash" }]); // not hers
      expect(await folderOf("vv_carol0001")).toBe("Inbox/deep");
      await restoreRoute.POST(req("/", "alice", { method: "POST", body: { files: ["a3"] } }));
      expect(await stateOf("a3")).toEqual({ trashed: false, deleted: false });
    });

    it("a deleted folder comes back with exactly what it took, renamed when its name was taken meanwhile", async () => {
      const films = (await one<{ id: string }>(`SELECT id FROM folders WHERE trashed_with = id AND path = 'Films'`)).id;
      const aliceTrash = (await json(await trashRoute.GET(req("/api/v2/trash", "alice")))).body;
      expect((aliceTrash.folders as Array<{ id: string }>).map((f) => f.id)).toContain(films);
      const bobTrash = (await json(await trashRoute.GET(req("/api/v2/trash", "bob")))).body;
      expect(bobTrash.folders).toEqual([]); // alice deleted it
      expect(bobTrash.files).toEqual([expect.objectContaining({ manifest: expect.objectContaining({ fileId: "b1" }), trashedWith: films })]);
      const bobTry = await json(await restoreRoute.POST(req("/", "bob", { method: "POST", body: { folders: [films] } })));
      expect(bobTry.body.refused).toEqual([{ kind: "folder", id: films, status: 404, error: "Folder not found" }]);

      const r = await json(await restoreRoute.POST(req("/", "alice", { method: "POST", body: { folders: [films] } })));
      expect(r.body.restored.folders).toEqual([expect.objectContaining({ id: films, name: "Films (2)", path: "Films (2)", parentId: null, trashedAt: null })]);
      expect(await folderOf("a1")).toBe("Films (2)/2024");
      expect(await folderOf("a2")).toBe("Films (2)/old");
      expect(await folderOf("b1")).toBe("Films (2)/2025");
      expect(await livePaths()).toEqual(expect.arrayContaining(["Films", "Films (2)", "Films (2)/2024", "Films (2)/2025", "Films (2)/old"]));
      const listed = trashIds((await json(await files.GET(req("/api/v2/files", "carol")))).body);
      expect(listed).toEqual(expect.arrayContaining(["a1", "a2", "b1"]));
    });

    it("a file restored on its own makes its folder again; its folder then comes back under a new name", async () => {
      const inbox = await folderId("Inbox");
      expect((await folder.DELETE(req("/", "carol", { method: "DELETE" }), fp(inbox))).status).toBe(200);
      expect(await stateOf("vv_carol0001")).toEqual({ trashed: true, deleted: false });
      await restoreRoute.POST(req("/", "carol", { method: "POST", body: { files: ["vv_carol0001"] } }));
      expect(await folderOf("vv_carol0001")).toBe("Inbox/deep");
      expect(await livePaths()).toEqual(expect.arrayContaining(["Inbox", "Inbox/deep"]));
      const r = await json(await restoreRoute.POST(req("/", "carol", { method: "POST", body: { folders: [inbox] } })));
      expect(r.body.restored.folders[0]).toMatchObject({ path: "Inbox (2)" });
      expect(await folderOf("vv_carol0002")).toBe("Inbox (2)");
    });

    it("deleting for good removes the pieces through the uploader's webhook; the desktop app gets its own back to remove", async () => {
      await seedWebhookFile("w1", "alice", ALICE_WEBHOOK, ["900000000000000001", "900000000000000002"], { trashedAt: "2026-12-10T00:00:00.000Z" });
      await seedWebhookFile("c1", "carol", CAROL_WEBHOOK, ["900000000000000011"], { trashedAt: "2026-12-10T00:00:00.000Z" });
      await seedWebhookFile("live1", "alice", ALICE_WEBHOOK, ["900000000000000021"]);
      // only things in Trash
      const live = await json(await trashRoute.DELETE(req("/", "alice", { method: "DELETE", body: { files: ["live1"] } })));
      expect(live.body.refused).toEqual([{ kind: "file", id: "live1", status: 404, error: "Not in Trash" }]);
      expect(await stateOf("live1")).toEqual({ trashed: false, deleted: false });

      discordDeletes.length = 0;
      const web = await json(await trashRoute.DELETE(req("/", "alice", { method: "DELETE", body: { files: ["w1"] } })));
      expect(web.body).toMatchObject({ deleted: { files: ["w1"], folders: [] }, removedByApp: [], failed: [] });
      expect(await stateOf("w1")).toEqual({ trashed: true, deleted: true });
      await Promise.all(pending);
      expect(discordDeletes.sort()).toEqual([`${ALICE_WEBHOOK}:900000000000000001`, `${ALICE_WEBHOOK}:900000000000000002`]);

      // carol's desktop app posted c1 through its current webhook: it removes the pieces itself
      discordDeletes.length = 0;
      const desk = await json(await trashRoute.DELETE(req("/", "carol", { method: "DELETE", body: { files: ["c1"] } })));
      expect(desk.body.removedByApp).toEqual([{ fileId: "c1", webhookId: CAROL_WEBHOOK, messageIds: ["900000000000000011"] }]);
      await Promise.all(pending);
      expect(discordDeletes).toEqual([]);
      expect(await stateOf("c1")).toEqual({ trashed: true, deleted: true });
    });

    it("a file whose webhook is gone stays in Trash; Empty Trash takes the rest, folders included", async () => {
      await seedWebhookFile("wg", "alice", GONE_WEBHOOK, ["900000000000000031"], { trashedAt: "2026-12-11T00:00:00.000Z" });
      await seedWebhookFile("w2", "alice", ALICE_WEBHOOK, ["900000000000000041"], { folder: "Old/Stuff" });
      // a folder with a webhook file in it, deleted by alice
      const made = await json(await folders.POST(req("/api/v2/folders", "alice", { method: "POST", body: { serverId: G1, name: "Old" } })));
      expect([200, 201, 409]).toContain(made.status);
      await db.backfillFolders(sql); // "Old/Stuff" for w2, written straight into the table above
      const old = await folderId("Old");
      expect((await folder.DELETE(req("/", "alice", { method: "DELETE" }), fp(old))).status).toBe(200);
      expect(await stateOf("w2")).toEqual({ trashed: true, deleted: false });

      discordDeletes.length = 0;
      const emptied = await json(await trashRoute.DELETE(req("/", "alice", { method: "DELETE", body: { all: true } })));
      expect(emptied.status).toBe(200);
      expect(emptied.body.failed).toEqual([{ id: "wg", status: 409, error: expect.stringMatching(/webhook is gone/) }]);
      expect(emptied.body.deleted.files).toContain("w2");
      expect(emptied.body.deleted.folders).toContain(old);
      expect(await stateOf("wg")).toEqual({ trashed: true, deleted: false });
      expect(await stateOf("w2")).toEqual({ trashed: true, deleted: true });
      expect(await one(`SELECT count(*)::int AS n FROM folders WHERE trashed_with = $1`, [old])).toEqual({ n: 0 });
      await Promise.all(pending);
      expect(discordDeletes).toContain(`${ALICE_WEBHOOK}:900000000000000041`);
      // what alice may still see in Trash: only the file that couldn't go
      const left = (await json(await trashRoute.GET(req("/api/v2/trash", "alice")))).body;
      expect(trashIds(left)).toEqual(["wg"]);
    });

    it("emptying Trash takes all: true; a missing, misspelled or odd body empties nothing", async () => {
      await seedWebhookFile("w_keep", "alice", ALICE_WEBHOOK, ["900000000000000071"], { trashedAt: "2026-12-12T00:00:00.000Z" });
      try {
        const bodies: Array<unknown> = [undefined, {}, { fils: ["w_keep"] }, { serverId: 123 }, { serverId: G1 }, { all: "yes" },
          { all: true, serverId: 5 }, { all: true, files: ["w_keep"] }];
        for (const body of bodies) {
          const r = await trashRoute.DELETE(req("/", "alice", { method: "DELETE", ...(body === undefined ? {} : { body }) }));
          expect(r.status, JSON.stringify(body)).toBe(400);
        }
        expect(await stateOf("w_keep")).toEqual({ trashed: true, deleted: false });
      } finally {
        await sql.query(`DELETE FROM files WHERE id = 'w_keep'`);
      }
    });

    it("a file restored after Empty Trash read it keeps its pieces, even if it is trashed again", async () => {
      await seedWebhookFile("w_race", "alice", ALICE_WEBHOOK, ["900000000000000081"], { trashedAt: "2026-12-12T00:00:00.000Z" });
      try {
        const stale = (await db.getFileRow("w_race"))!; // what Empty Trash read
        expect((await restoreRoute.POST(req("/", "alice", { method: "POST", body: { files: ["w_race"] } }))).status).toBe(200);
        discordDeletes.length = 0;
        const r = await trashLib.deleteFilesForever([stale], { userId: "alice", source: "web" });
        expect(r.deleted).toEqual([]);
        expect(r.failed).toEqual([{ id: "w_race", status: 409, error: trashLib.NO_LONGER_IN_TRASH }]);
        expect(await stateOf("w_race")).toEqual({ trashed: false, deleted: false });
        // trashed again: a new trashing, not the one that was read
        await trashRoute.POST(req("/", "alice", { method: "POST", body: { files: ["w_race"] } }));
        expect((await trashLib.deleteFilesForever([stale], { userId: "alice", source: "web" })).deleted).toEqual([]);
        expect(await stateOf("w_race")).toEqual({ trashed: true, deleted: false });
        await Promise.all(pending);
        expect(discordDeletes).toEqual([]);
      } finally {
        await sql.query(`DELETE FROM files WHERE id = 'w_race'`);
      }
    });

    it("someone removed from the server gets a restored file back at the top level, making no folders", async () => {
      await sql.query(`INSERT INTO users (id, username, avatar, created_at) VALUES ('frank', 'frank', NULL, '2026-01-01T00:00:00.000Z')`);
      await sql.query(`INSERT INTO space_members (space_id, user_id, role, status, joined_at) VALUES ($1, 'frank', 'member', 'removed', '2026-02-01T00:00:00.000Z')`, [G1]);
      await seedSession(sql, "frank");
      await seedWebhookFile("fr1", "frank", ALICE_WEBHOOK, ["900000000000000091"], { folder: "Frank's/Deep", trashedAt: "2026-12-12T00:00:00.000Z" });
      try {
        const r = await json(await restoreRoute.POST(req("/", "frank", { method: "POST", body: { files: ["fr1"] } })));
        expect(r.body.restored.files).toEqual(["fr1"]);
        expect(await folderOf("fr1")).toBe("");
        expect(await all(`SELECT id FROM folders WHERE lower(path) LIKE 'frank%'`)).toEqual([]);
      } finally {
        await sql.query(`DELETE FROM files WHERE id = 'fr1'`);
        await sql.query(`DELETE FROM space_members WHERE user_id = 'frank'`);
      }
    });

    it("the purge deletes what has been in Trash for 30 days, pieces first, and forgets emptied folders", async () => {
      const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
      await seedWebhookFile("w_old", "alice", ALICE_WEBHOOK, ["900000000000000051"], { trashedAt: daysAgo(40) });
      await seedWebhookFile("w_new", "alice", ALICE_WEBHOOK, ["900000000000000061"], { trashedAt: daysAgo(29) });
      // failed before: waits until its next try
      await seedWebhookFile("w_wait", "alice", ALICE_WEBHOOK, ["900000000000000062"], { trashedAt: daysAgo(45) });
      await sql.query(`UPDATE files SET purge_attempts = 2, purge_next_at = $1 WHERE id = 'w_wait'`, [new Date(Date.now() + 3_600_000).toISOString()]);
      await sql.query(
        `INSERT INTO folders (id, space_id, parent_id, name, path, created_by, created_at, trashed_at, trashed_by, trashed_with)
         VALUES ('fo_oldempty', $1, NULL, 'Empty', 'Empty', 'alice', $2, $2, 'alice', 'fo_oldempty')`,
        [G1, daysAgo(31)]
      );
      discordDeletes.length = 0;
      const r = await trashLib.purgeExpiredTrash(Date.now());
      expect(r.purged).toBeGreaterThanOrEqual(1);
      expect(await stateOf("w_old")).toEqual({ trashed: true, deleted: true });
      expect(await stateOf("w_new")).toEqual({ trashed: true, deleted: false });
      expect(discordDeletes).toContain(`${ALICE_WEBHOOK}:900000000000000051`);
      expect(discordDeletes).not.toContain(`${ALICE_WEBHOOK}:900000000000000061`);
      expect(await stateOf("w_wait")).toEqual({ trashed: true, deleted: false });
      expect(discordDeletes).not.toContain(`${ALICE_WEBHOOK}:900000000000000062`);
      expect(await one(`SELECT count(*)::int AS n FROM folders WHERE id = 'fo_oldempty'`)).toEqual({ n: 0 });
    });
  });

  describe("F4 Starred and Recent", () => {
    let stars: typeof import("@/app/api/v2/stars/route");
    let recents: typeof import("@/app/api/v2/recents/route");
    let trashRoute: typeof import("@/app/api/v2/trash/route");
    let restoreRoute: typeof import("@/app/api/v2/trash/restore/route");
    const ids = (list: Array<{ manifest: Manifest }>) => list.map((f) => f.manifest.fileId);

    beforeAll(async () => {
      stars = await import("@/app/api/v2/stars/route");
      recents = await import("@/app/api/v2/recents/route");
      trashRoute = await import("@/app/api/v2/trash/route");
      restoreRoute = await import("@/app/api/v2/trash/restore/route");
    });

    it("stars are each user's own, only on what they can see, and show in the lists", async () => {
      const films2 = await folderId("Films (2)");
      const r = await json(await stars.POST(req("/", "bob", { method: "POST", body: { files: ["a1", "nope"], folders: [films2] } })));
      expect(r.body).toEqual({
        on: true, files: ["a1"], folders: [films2],
        refused: [{ kind: "file", id: "nope", status: 404, error: "File not found" }],
      });
      expect((await json(await stars.POST(req("/", "dave", { method: "POST", body: { files: ["a1"] } })))).body.refused).toHaveLength(1);
      const mine = (await json(await stars.GET(req("/api/v2/stars", "bob")))).body;
      expect(ids(mine.files)).toEqual(["a1"]);
      expect(mine.files[0]).toMatchObject({ starred: true, folder: "Films (2)/2024" });
      expect((mine.folders as Array<{ id: string; starred: boolean }>)).toEqual([expect.objectContaining({ id: films2, starred: true })]);
      expect((await json(await stars.GET(req("/api/v2/stars", "alice")))).body).toEqual({ files: [], folders: [] });
      // the flags on the normal lists
      const listed = (await json(await files.GET(req("/api/v2/files", "bob")))).body.files as Array<{ manifest: Manifest; starred: boolean }>;
      expect(listed.filter((f) => f.starred).map((f) => f.manifest.fileId)).toEqual(["a1"]);
      const fl = (await json(await folders.GET(req(`/api/v2/folders?serverId=${G1}`, "bob")))).body.folders as Array<{ id: string; starred: boolean }>;
      expect(fl.filter((f) => f.starred).map((f) => f.id)).toEqual([films2]);
      // starring twice is fine
      expect((await stars.POST(req("/", "bob", { method: "POST", body: { files: ["a1"] } }))).status).toBe(200);
    });

    it("a starred file in Trash drops out of Starred and comes back with it; unstarring removes it", async () => {
      await trashRoute.POST(req("/", "alice", { method: "POST", body: { files: ["a1"] } }));
      expect(ids((await json(await stars.GET(req("/api/v2/stars", "bob")))).body.files)).toEqual([]);
      await restoreRoute.POST(req("/", "alice", { method: "POST", body: { files: ["a1"] } }));
      expect(ids((await json(await stars.GET(req("/api/v2/stars", "bob")))).body.files)).toEqual(["a1"]);
      await stars.POST(req("/", "bob", { method: "POST", body: { files: ["a1"], on: false } }));
      expect(ids((await json(await stars.GET(req("/api/v2/stars", "bob")))).body.files)).toEqual([]);
      expect((await stars.POST(req("/", "bob", { method: "POST", body: { files: ["a1"], on: "yes" } }))).status).toBe(400);
    });

    it("Recent lists what was opened, newest first, only what the user can still see", async () => {
      expect((await recents.POST(req("/", "bob", { method: "POST", body: { fileId: "b1" } }))).status).toBe(200);
      await new Promise((r) => setTimeout(r, 5));
      expect((await recents.POST(req("/", "bob", { method: "POST", body: { fileId: "a2" } }))).status).toBe(200);
      expect((await recents.POST(req("/", "dave", { method: "POST", body: { fileId: "b1" } }))).status).toBe(404);
      expect((await recents.POST(req("/", "bob", { method: "POST", body: { fileId: "wg" } }))).status).toBe(404); // in Trash
      const r = (await json(await recents.GET(req("/api/v2/recents", "bob")))).body.files as Array<{ manifest: Manifest; openedAt: string }>;
      expect(ids(r)).toEqual(["a2", "b1"]);
      expect(r[0]!.openedAt > r[1]!.openedAt).toBe(true);
      await trashRoute.POST(req("/", "alice", { method: "POST", body: { files: ["a2"] } }));
      expect(ids((await json(await recents.GET(req("/api/v2/recents", "bob")))).body.files)).toEqual(["b1"]);
      await restoreRoute.POST(req("/", "alice", { method: "POST", body: { files: ["a2"] } }));
      expect((await recents.GET(req("/api/v2/recents?limit=0", "bob"))).status).toBe(400);
      expect((await recents.GET(req("/api/v2/recents?limit=201", "bob"))).status).toBe(400); // not cut to 200 silently
      expect((await recents.GET(req("/api/v2/recents?limit=200", "bob"))).status).toBe(200);
    });

    it("keeps the last 200 per user", async () => {
      const { recordRecent } = await import("@/lib/drive-db");
      for (let i = 0; i < 205; i++) {
        await recordRecent("dave", `x${String(i).padStart(3, "0")}`, new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString());
      }
      expect(await one(`SELECT count(*)::int AS n, min(file_id) AS oldest FROM recents WHERE user_id = 'dave'`)).toEqual({ n: 200, oldest: "x005" });
    });
  });
});
