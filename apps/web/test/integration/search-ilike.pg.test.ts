import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL, admin, freshDatabase, json, req, urlFor } from "./pg-helpers";
import { names, seedSearchWorld, type Hit } from "./search-world";

// F5 search where pg_trgm can't be added: the app connects as a role that may
// not CREATE in the database, so CREATE EXTENSION is refused and search falls
// back to ILIKE. The same matches for exact text; no typo matching.

describe.skipIf(!LOCAL)("search without pg_trgm (ILIKE)", () => {
  let db: typeof import("@/lib/db");
  let search: typeof import("@/app/api/v2/search/route");
  let sql: Pool; // the admin, in the test's database
  let drop: () => Promise<void> = async () => {};
  const role = `dv_app_${randomBytes(4).toString("hex")}`;
  let G1 = "";
  const ids = async (query: string) => {
    const r = await json(await search.GET(req(`/api/v2/search?${query}`, "alice")));
    expect(r.status).toBe(200);
    expect(r.body.mode).toBe("ilike");
    return r.body.hits as Hit[];
  };

  beforeAll(async () => {
    const fresh = await freshDatabase("dv_search_ilike");
    await admin((p) => p.query(`CREATE ROLE ${role} LOGIN PASSWORD 'app'`));
    drop = async () => {
      await fresh.drop();
      await admin((p) => p.query(`DROP ROLE IF EXISTS ${role}`));
    };
    sql = new Pool({ connectionString: fresh.url, max: 2 });
    // tables in public, nothing more: no CREATE on the database, so no extensions
    await sql.query(`REVOKE CREATE ON DATABASE ${fresh.name} FROM PUBLIC`);
    await sql.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`);
    process.env.DATABASE_URL = urlFor(fresh.name, { user: role, password: "app" });
    db = await import("@/lib/db");
    await db.memberSpaceIds("nobody"); // makes the schema, as the app's role
    ({ G1 } = await seedSearchWorld(sql, db));
    search = await import("@/app/api/v2/search/route");
  });

  afterAll(async () => {
    await db?.closeDb().catch(() => {});
    await sql?.end().catch(() => {});
    await drop();
  });

  it("falls back to ILIKE when pg_trgm can't be added", async () => {
    expect(await db.searchMode()).toBe("ilike");
    expect((await sql.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`)).rows).toEqual([]);
  });

  it("finds the same exact matches, in the same order, with the same filters", async () => {
    expect(names(await ids("q=INTERSTELLAR")).sort()).toEqual(["file:f_inter", "file:f_sound"]);
    expect(names(await ids("q=sci"))).toEqual(["folder:Films/Sci-Fi", "file:f_inter"]);
    expect(names(await ids("q=100%25"))).toEqual(["file:f_pct"]);
    expect(names(await ids("q=_")).sort()).toEqual(["file:f_pct", "file:f_report"]);
    expect(names(await ids("type=video"))).toEqual(["file:f_inter"]);
    expect(names(await ids("uploader=bob&type=file")).sort()).toEqual(["file:f_report", "file:f_sound"]);
    expect(names(await ids(`q=o&maxSize=${2 * 1024 * 1024}&serverId=${G1}`)).sort()).toEqual(["file:f_pct", "file:f_report"]);
  });

  it("doesn't forgive typos", async () => {
    expect(await ids("q=intersteller")).toEqual([]);
  });
});
