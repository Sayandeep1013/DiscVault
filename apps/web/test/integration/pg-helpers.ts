import { createHash, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { NextRequest } from "next/server";

// Shared by the real-Postgres tests: a throwaway database per test file, sign-in
// tokens, requests to the route handlers.

export const BASE_URL = process.env.DATABASE_URL ?? "";
export const LOCAL = /@(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE_URL);
if (process.env.CI_REQUIRE_PG && !LOCAL) {
  throw new Error("CI_REQUIRE_PG is set but DATABASE_URL is not a local Postgres: the integration test would be skipped");
}

/** BASE_URL with another database (and optionally another role). */
export function urlFor(dbName: string, role?: { user: string; password: string }): string {
  const u = new URL(BASE_URL);
  u.pathname = `/${dbName}`;
  if (role) {
    u.username = role.user;
    u.password = role.password;
  }
  return u.toString();
}

export async function admin<T>(fn: (p: Pool) => Promise<T>): Promise<T> {
  const p = new Pool({ connectionString: BASE_URL, max: 1 });
  try {
    return await fn(p);
  } finally {
    await p.end();
  }
}

/** Makes an empty database and points DATABASE_URL at it; drop() undoes both. */
export async function freshDatabase(prefix: string): Promise<{ name: string; url: string; drop: () => Promise<void> }> {
  const name = `${prefix}_${randomBytes(4).toString("hex")}`;
  await admin((p) => p.query(`CREATE DATABASE ${name}`));
  const url = urlFor(name);
  process.env.DATABASE_URL = url;
  return {
    name,
    url,
    drop: async () => {
      process.env.DATABASE_URL = BASE_URL;
      await admin((p) => p.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}

/** The Bearer token of a seeded session for this user. */
export const tokenOf = (user: string) => `tok_${user}`;

export async function seedSession(sql: Pool, user: string, source: "web" | "desktop" = "web"): Promise<void> {
  const hash = createHash("sha256").update(tokenOf(user), "utf8").digest("hex");
  await sql.query(
    `INSERT INTO sessions (token, user_id, expires_at, source, hashed) VALUES ($1, $2, '2099-01-01T00:00:00.000Z', $3, true)
     ON CONFLICT (token) DO NOTHING`,
    [hash, user, source]
  );
}

export function req(path: string, user: string | null, init?: { method?: string; body?: unknown }): NextRequest {
  return new NextRequest(`https://discvault.example${path}`, {
    method: init?.method ?? "GET",
    headers: user ? { authorization: `Bearer ${tokenOf(user)}` } : {},
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

export const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });
