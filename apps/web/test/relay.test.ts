import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../discord-relay/worker.js";
import { discordFetch } from "@/lib/discord-http";

const KEY = "relay-key-for-tests";
const env = { RELAY_KEY: KEY };
let upstream: Array<{ url: string; method: string; headers: Headers }> = [];

beforeEach(() => {
  upstream = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    upstream.push({ url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers) });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json", "x-ratelimit-remaining": "4", "set-cookie": "__cf=1" },
    });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.DISCORD_RELAY_URL;
  delete process.env.DISCORD_RELAY_KEY;
});

const call = (method: string, path: string, key: string | null = KEY, headers: Record<string, string> = {}) =>
  worker.fetch(
    new Request(`https://relay.example${path}`, {
      method,
      headers: { ...(key ? { "x-relay-key": key } : {}), ...headers },
      body: method === "GET" ? undefined : "x=1",
    }),
    env,
  ) as Promise<Response>;

describe("relay worker", () => {
  it("refuses requests without the right key", async () => {
    expect((await call("GET", "/api/v10/users/@me", null)).status).toBe(403);
    expect((await call("GET", "/api/v10/users/@me", "wrong")).status).toBe(403);
    expect(upstream).toHaveLength(0);
  });

  it.each([
    ["POST", "/api/v10/oauth2/token"],
    ["GET", "/api/v10/users/@me"],
    ["POST", "/api/v10/webhooks/123/abc-DEF_1?wait=true"],
    ["GET", "/api/v10/webhooks/123/abc"],
    ["GET", "/api/v10/webhooks/123/abc/messages/456"],
    ["DELETE", "/api/v10/webhooks/123/abc/messages/456"],
    ["DELETE", "/api/v10/webhooks/123/abc"],
  ])("relays %s %s to discord.com", async (method, path) => {
    const res = await call(method, path, KEY, { authorization: "Bearer x", cookie: "secret=1" });
    expect(res.status).toBe(200);
    expect(upstream[0]!.url).toBe(`https://discord.com${path}`);
    expect(upstream[0]!.headers.get("x-relay-key")).toBeNull();
    expect(upstream[0]!.headers.get("cookie")).toBeNull();
    expect(upstream[0]!.headers.get("authorization")).toBe("Bearer x");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("4");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it.each([
    ["GET", "/api/v10/channels/1/messages"],
    ["POST", "/api/v10/channels/1/messages"],
    ["GET", "/api/v10/guilds/1"],
    ["PATCH", "/api/v10/webhooks/123/abc"],
    ["GET", "/api/v10/webhooks/123/abc/../../users/@me"],
  ])("refuses %s %s", async (method, path) => {
    expect((await call(method, path)).status).toBe(404);
    expect(upstream).toHaveLength(0);
  });
});

describe("discordFetch", () => {
  it("calls Discord directly when no relay is set", async () => {
    await discordFetch("/api/v10/users/@me");
    expect(upstream[0]!.url).toBe("https://discord.com/api/v10/users/@me");
    expect(upstream[0]!.headers.get("x-relay-key")).toBeNull();
  });

  it("goes through the relay with its key when set", async () => {
    process.env.DISCORD_RELAY_URL = "https://relay.example/";
    process.env.DISCORD_RELAY_KEY = KEY;
    await discordFetch("/api/v10/oauth2/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(upstream[0]!.url).toBe("https://relay.example/api/v10/oauth2/token");
    expect(upstream[0]!.headers.get("x-relay-key")).toBe(KEY);
    expect(upstream[0]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
  });
});
