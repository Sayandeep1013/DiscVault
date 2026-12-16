import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL, freshDatabase, json, req } from "./pg-helpers";
import { G1_GUILD, names, seedSearchWorld, type Hit } from "./search-world";

// F5 search on a database with pg_trgm (CI's Postgres 16 runs as a superuser,
// as Neon's owner role can add it). The ILIKE fallback: search-ilike.pg.test.ts.

describe.skipIf(!LOCAL)("search with pg_trgm", () => {
  let db: typeof import("@/lib/db");
  let search: typeof import("@/app/api/v2/search/route");
  let sql: Pool;
  let drop: () => Promise<void> = async () => {};
  let G1 = "";
  let G2 = "";
  const find = async (query: string, user = "alice") => {
    const r = await json(await search.GET(req(`/api/v2/search?${query}`, user)));
    expect(r.status).toBe(200);
    return r.body as { mode: string; hits: Hit[] };
  };
  const ids = async (query: string, user = "alice") => names((await find(query, user)).hits).sort();

  beforeAll(async () => {
    const fresh = await freshDatabase("dv_search");
    drop = fresh.drop;
    sql = new Pool({ connectionString: fresh.url, max: 2 });
    db = await import("@/lib/db");
    await db.memberSpaceIds("nobody"); // makes the schema
    ({ G1, G2 } = await seedSearchWorld(sql, db));
    search = await import("@/app/api/v2/search/route");
  });

  afterAll(async () => {
    await db?.closeDb().catch(() => {});
    await sql?.end().catch(() => {});
    await drop();
  });

  it("uses pg_trgm, with its indexes", async () => {
    expect(await db.searchMode()).toBe("trgm");
    const idx = (await sql.query(`SELECT indexname FROM pg_indexes WHERE indexname LIKE '%trgm%' ORDER BY 1`)).rows.map((r) => r.indexname);
    expect(idx).toEqual(["files_folder_trgm_idx", "files_title_trgm_idx", "folders_name_trgm_idx"]);
  });

  it("finds names anywhere in them, any case, only in what the user can see", async () => {
    const r = await find("q=INTERSTELLAR");
    expect(r.mode).toBe("trgm");
    // not dave's server, not Trash, not deleted
    expect(names(r.hits).sort()).toEqual(["file:f_inter", "file:f_sound"]);
    expect(await ids("q=interstellar", "dave")).toEqual(["file:f_other"]);
    const hit = r.hits.find((h) => h.manifest?.fileId === "f_inter") as Record<string, unknown>;
    expect(hit).toMatchObject({ kind: "file", serverId: G1, folder: "Films/Sci-Fi", uploader: { id: "alice", name: "alice" } });
    expect(hit.folderId).toEqual(expect.any(String));
  });

  it("a folder whose name matches comes before a file that is only in it", async () => {
    const r = await find("q=sci");
    expect(names(r.hits)).toEqual(["folder:Films/Sci-Fi", "file:f_inter"]);
    expect(r.hits[0]).toMatchObject({ kind: "folder", name: "Sci-Fi", serverId: G1 });
  });

  it("forgives a typo", async () => {
    expect(await ids("q=intersteller")).toEqual(["file:f_inter", "file:f_sound"]);
  });

  it("takes % and _ literally", async () => {
    expect(await ids("q=100%25")).toEqual(["file:f_pct"]);
    expect(await ids("q=_")).toEqual(["file:f_pct", "file:f_report"]);
  });

  it("filters by type, server, uploader, date and size", async () => {
    expect(await ids("type=video")).toEqual(["file:f_inter"]);
    expect(await ids("type=audio")).toEqual(["file:f_sound"]);
    expect(await ids("type=image")).toEqual(["file:f_photo"]);
    expect(await ids("type=document")).toEqual(["file:f_pct", "file:f_report"]);
    expect(await ids("type=archive")).toEqual(["file:f_zip"]);
    expect(await ids("type=folder")).toEqual(["folder:Docs", "folder:Docs/Old", "folder:Films", "folder:Films/Sci-Fi", "folder:Music"]);
    expect((await ids("type=file")).length).toBe(6);
    expect(await ids(`q=interstellar&serverId=${G2}`)).toEqual([]); // alice isn't in it
    expect(await ids("uploader=bob&type=file")).toEqual(["file:f_report", "file:f_sound"]);
    expect(await ids("type=file&after=2026-11-15")).toEqual(["file:f_sound"]);
    expect(await ids("type=file&before=2026-11-15&after=2026-10-15")).toEqual(["file:f_inter"]);
    expect(await ids(`minSize=${100 * 1024 * 1024}`)).toEqual(["file:f_inter", "file:f_zip"]);
    expect(await ids(`q=o&maxSize=${2 * 1024 * 1024}`)).toEqual(["file:f_pct", "file:f_report"]);
  });

  it("refuses what it can't read", async () => {
    for (const q of ["", "q=%20%20", "type=movie", "limit=0", "limit=201", "after=yesterday", "minSize=-1", `q=${"x".repeat(201)}`]) {
      expect((await search.GET(req(`/api/v2/search?${q}`, "alice"))).status, q).toBe(400);
    }
    expect((await search.GET(req(`/api/v2/search?q=x`, null))).status).toBe(401);
  });

  it("answers in under 200 ms over 10,000 files", async () => {
    await sql.query(
      `INSERT INTO files (id, title, filename, size, mime_type, total_chunks, file_sha256, created_at, manifest_json,
         owner_id, guild_id, manifest_channel_id, folder)
       SELECT 'p' || i, 'file ' || i || '.bin', 'file ' || i || '.bin', 1000 + i, 'application/octet-stream', 0, '',
              to_char(timestamp '2026-01-01' + i * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS.000"Z"'),
              json_build_object('version', 1, 'fileId', 'p' || i, 'title', 'file ' || i || '.bin',
                'originalFilename', 'file ' || i || '.bin', 'size', 1000 + i, 'mimeType', 'application/octet-stream',
                'chunkSize', 1000, 'totalChunks', 0, 'fileSha256', '', 'createdAt', '2026-01-01T00:00:00.000Z',
                'chunks', json_build_array())::text,
              CASE WHEN i % 2 = 0 THEN 'alice' ELSE 'bob' END, $1, 'm1', 'Bulk/Part ' || (i % 100)
       FROM generate_series(1, 10000) AS i`,
      [G1_GUILD]
    );
    await db.backfillFolders(sql);
    await sql.query(`ANALYZE`);
    const best = async (query: string) => {
      let ms = Infinity;
      for (let i = 0; i < 3; i++) {
        const t = performance.now();
        const r = await search.GET(req(`/api/v2/search?${query}`, "alice"));
        expect(r.status).toBe(200);
        await r.json();
        ms = Math.min(ms, performance.now() - t);
      }
      console.log(`[search] ${query}: ${ms.toFixed(1)} ms`);
      return ms;
    };
    // the exact matches first (the name contains the text), then near ones
    expect(names((await find("q=file%207777")).hits)[0]).toBe("file:p7777");
    const near = (await find("q=file%20777&limit=200")).hits;
    expect(names(near.slice(0, 11)).sort()).toEqual(["file:p777", ...Array.from({ length: 10 }, (_, i) => `file:p777${i}`)].sort());
    expect(near.slice(0, 11).every((h) => h.score >= 3) && near.slice(11).every((h) => h.score < 3)).toBe(true);
    expect(await best("q=file%20777")).toBeLessThan(200);
    expect(await best("q=part%2042")).toBeLessThan(200);
    expect(await best("q=file")).toBeLessThan(200); // every file matches
    expect(await best(`type=file&serverId=${G1}`)).toBeLessThan(200);
  });
});
