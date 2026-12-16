import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// ── Fakes: database, Discord (webhook calls go through fetch, bot calls through the adapter) ──

const SECRET = "OLD-WEBHOOK-SECRET_x.1";
const CURRENT_SECRET = "CURRENT-WEBHOOK-SECRET_y.2";
const chunk = (i: number) => ({
  index: i, discordGuildId: "g1", discordChannelId: "c1", discordMessageId: `${100 + i}`,
  attachmentName: `f1.part00000${i}.bin`, chunkSha256: "a".repeat(64),
});
const manifest = { version: 1, fileId: "f1", title: "t", originalFilename: "t.bin", size: 3, mimeType: "x", chunkSize: 1,
  totalChunks: 3, fileSha256: "", createdAt: "2026-12-14", chunks: [chunk(0), chunk(1), chunk(2)] };

let session: { user_id: string; source?: string } | null;
let row: Record<string, unknown> | null;
let vault: { webhookId: string } | null;
let hasGuild = false;
let botGuilds: string[];
let webhookAnswer: (() => Response) | null; // what GET /webhooks/{id}/{token} answers, when set
const deleted: string[] = [];
const pending: Array<Promise<unknown>> = [];
const botCalls: string[] = [];
const webCalls: Array<{ method: string; url: string }> = [];
const logs: string[] = [];
let botFail: unknown = null; // what the bot client throws, when set

vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<unknown>) => { pending.push(fn()); },
}));
vi.mock("@/lib/db", () => ({
  dbQuery: vi.fn(async () => []), // Recent (drive-db): not modelled here
  getUserBySession: vi.fn(async () => session && { source: "desktop", ...session, username: "t", avatar: null }),
  getBotConfig: vi.fn(async () => null),
  getFileRow: vi.fn(async () => row),
  getActiveWebhookVault: vi.fn(async () => vault),
  markFileDeleted: vi.fn(async (id: string) => { deleted.push(id); }),
  userHasGuild: vi.fn(async () => hasGuild),
  getWebhookToken: vi.fn(async (owner: string, id: string) =>
    owner === "u1" && id === "444" ? SECRET : owner === "u1" && id === "555" ? CURRENT_SECRET : null),
  getAllBotConfigs: vi.fn(async () => botGuilds.map((guildId) => ({ guildId }))),
  botConfigToDiscVaultConfig: vi.fn(async () => ({ botToken: "BOT-TOKEN" })),
  botConfigForGuild: vi.fn(async () => null), // no other member's bot in that server
}));
vi.mock("@discvault/discord-adapter", () => ({
  createDiscordClient: () => ({
    get: async (route: string) => {
      botCalls.push(`GET ${route}`);
      if (botFail) throw botFail;
      return { attachments: [{ url: `https://cdn.example${route}`, filename: "x" }] };
    },
    delete: async (route: string) => { botCalls.push(`DELETE ${route}`); },
  }),
}));

const fileRoute = await import("@/app/api/v2/files/[fileId]/route");
const linksRoute = await import("@/app/api/v2/files/[fileId]/links/route");
const downloadRoute = await import("@/app/api/download/[fileId]/route");
const params = { params: Promise.resolve({ fileId: "f1" }) };
const req = (path: string, method = "GET") =>
  new NextRequest(`https://discvault.example${path}`, { method, headers: { authorization: "Bearer t" } });

beforeEach(() => {
  session = { user_id: "u1" };
  vault = { webhookId: "555" };
  hasGuild = false;
  botGuilds = ["g1"];
  webhookAnswer = null;
  botFail = null;
  row = { id: "f1", ownerId: "u1", guildId: "g1", webhookId: "555", manifestChannelId: "c1", manifestMessageId: "199",
    deleted: false, manifest };
  for (const a of [deleted, pending, botCalls, webCalls, logs]) a.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    webCalls.push({ method: init?.method ?? "GET", url });
    if (webhookAnswer && !url.includes("/messages/")) return webhookAnswer();
    const mid = url.split("/").pop();
    if ((init?.method ?? "GET") === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ attachments: [{ url: `https://cdn.example/${mid}`, filename: `f1.part00000${Number(mid) - 100}.bin` }] });
  }));
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("DELETE /api/v2/files/:id", () => {
  it("current vault: checks the webhook, hides the file and hands the app every message id, deletes nothing", async () => {
    const res = await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params);
    expect(await res.json()).toEqual({ ok: true, removedBy: "app", messageIds: ["100", "101", "102", "199"] });
    expect(deleted).toEqual(["f1"]);
    await Promise.all(pending);
    expect(webCalls.map((c) => c.method)).toEqual(["GET"]);
    expect(webCalls[0]!.url).toMatch(/\/api\/v10\/webhooks\/555\/[^/]+$/);
  });

  it.each<[string]>([["web"], ["cli"]])(
    "current vault, %s session: it never holds the webhook URL, so the server deletes the pieces",
    async (source) => {
      session = { user_id: "u1", source };
      const res = await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params);
      expect(await res.json()).toEqual({ ok: true, removedBy: "server" });
      expect(deleted).toEqual(["f1"]);
      await Promise.all(pending);
      expect(webCalls.map((c) => c.method)).toEqual(["GET", "DELETE", "DELETE", "DELETE", "DELETE"]);
      expect(webCalls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop()).sort()).toEqual(["100", "101", "102", "199"]);
      expect(webCalls.every((c) => c.url.includes("/webhooks/555/"))).toBe(true);
      const said = logs.join("\n");
      expect(said).not.toContain(CURRENT_SECRET);
      expect(said).toContain("4/4 Discord messages removed");
    }
  );

  it("older vault: the server deletes through the old webhook, and the token stays out of logs", async () => {
    row = { ...row!, webhookId: "444" };
    const res = await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params);
    expect(await res.json()).toEqual({ ok: true, removedBy: "server" });
    await Promise.all(pending);
    expect(webCalls.map((c) => c.method)).toEqual(["GET", "DELETE", "DELETE", "DELETE", "DELETE"]);
    expect(webCalls[0]!.url).toContain("/webhooks/444/");
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(logs.join("\n")).toContain("4/4 Discord messages removed");
  });

  it("bot file: the server deletes through the bot", async () => {
    row = { ...row!, webhookId: null };
    await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params);
    await Promise.all(pending);
    expect(botCalls.filter((c) => c.startsWith("DELETE"))).toHaveLength(4);
  });

  it.each([["current", "555"], ["older", "444"]])("%s vault whose webhook is gone in Discord: 409, the file stays", async (_kind, webhookId) => {
    row = { ...row!, webhookId };
    webhookAnswer = () => Response.json({ message: "Unknown Webhook", code: 10015 }, { status: 404 });
    const res = await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "The vault channel's webhook is gone, so DiscVault can't remove this file's pieces." });
    expect(deleted).toHaveLength(0);
    await Promise.all(pending);
    expect(webCalls.map((c) => c.method)).toEqual(["GET"]);
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(CURRENT_SECRET);
  });

  it("Discord can't be asked about the webhook: 502, the file stays, no token in the answer", async () => {
    row = { ...row!, webhookId: "444" };
    webhookAnswer = () => Response.json({ message: `boom /api/webhooks/444/${SECRET}` }, { status: 500 });
    const res = await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(deleted).toHaveLength(0);
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  it("a vault channel the server has no token for: 409, the file stays", async () => {
    row = { ...row!, webhookId: "999" };
    const res = await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/no longer connected/);
    expect(deleted).toHaveLength(0);
    expect(webCalls).toHaveLength(0);
  });

  it("a bot file whose server has no bot connected any more: 409, the file stays", async () => {
    row = { ...row!, webhookId: null };
    botGuilds = [];
    const res = await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/server is no longer connected/);
    expect(deleted).toHaveLength(0);
  });

  it("only the owner may delete; a deleted file is gone", async () => {
    session = { user_id: "u2" };
    expect((await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params)).status).toBe(403);
    row = { ...row!, deleted: true };
    session = { user_id: "u1" };
    expect((await fileRoute.DELETE(req("/api/v2/files/f1", "DELETE"), params)).status).toBe(404);
    expect(deleted).toHaveLength(0);
  });
});

describe("GET /api/v2/files/:id/links", () => {
  it("older vault: fresh links through the old webhook, matched by piece name", async () => {
    row = { ...row!, webhookId: "444" };
    const res = await linksRoute.GET(req("/api/v2/files/f1/links?from=1&count=5"), params);
    expect(await res.json()).toEqual({
      links: [{ index: 1, url: "https://cdn.example/101" }, { index: 2, url: "https://cdn.example/102" }],
    });
  });

  it("bot file: through the bot; someone else in the same server may fetch", async () => {
    row = { ...row!, webhookId: null, ownerId: "u2" };
    hasGuild = true;
    const res = await linksRoute.GET(req("/api/v2/files/f1/links?from=0&count=1"), params);
    expect(res.status).toBe(200);
    expect(botCalls).toEqual(["GET " + "/channels/c1/messages/100"]);
  });

  it("someone with no vault in that server gets nothing", async () => {
    row = { ...row!, ownerId: "u2" };
    expect((await linksRoute.GET(req("/api/v2/files/f1/links"), params)).status).toBe(404);
  });

  it("refuses pieces the file doesn't have", async () => {
    for (const q of ["from=3", "from=-1", "count=0", "from=x"]) {
      expect((await linksRoute.GET(req(`/api/v2/files/f1/links?${q}`), params)).status, q).toBe(400);
    }
  });

  it("a Discord failure says so without the token", async () => {
    row = { ...row!, webhookId: "444" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 500 })));
    const res = await linksRoute.GET(req("/api/v2/files/f1/links"), params);
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(SECRET);
  });
});

// @discordjs/rest's RateLimitError, as thrown when rejectOnRateLimit says give up
const rateLimited = () =>
  Object.assign(new Error("Too Many Requests"), { name: "RateLimitError", retryAfter: 1_830_000, scope: "user", global: false });

describe("Discord tells the bot to wait", () => {
  it("links: 503 with how long, not a bare 502", async () => {
    row = { ...row!, webhookId: null };
    botFail = rateLimited();
    const res = await linksRoute.GET(req("/api/v2/files/f1/links"), params);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain("Try again in about 31 minutes");
  });

  it("download check: says so before any download starts", async () => {
    row = { ...row!, webhookId: null };
    botFail = rateLimited();
    const res = await downloadRoute.GET(req("/api/download/f1?check=1"), params);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain("Try again in about 31 minutes");
  });

  it("download without check: the same message, as JSON, instead of a stream that breaks off", async () => {
    row = { ...row!, webhookId: null };
    botFail = rateLimited();
    const res = await downloadRoute.GET(req("/api/download/f1"), params);
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("download check: ok when the first piece can be reached, without fetching the bytes", async () => {
    row = { ...row!, webhookId: null };
    const res = await downloadRoute.GET(req("/api/download/f1?check=1"), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(botCalls).toEqual(["GET /channels/c1/messages/100"]);
    expect(webCalls.filter((c) => c.url.startsWith("https://cdn.example"))).toEqual([]);
  });

  it("any other error is not mistaken for a wait", async () => {
    row = { ...row!, webhookId: null };
    botFail = Object.assign(new Error("Missing Access"), { code: 50001, status: 403 });
    const res = await linksRoute.GET(req("/api/v2/files/f1/links"), params);
    expect(res.status).toBe(502);
  });
});
