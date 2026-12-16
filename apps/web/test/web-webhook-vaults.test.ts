import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// S6: the website's older paths work for someone whose only vault is a webhook
// (a channel picked on Discord's screen). Database and Discord are replaced.

const SECRET = "WEBHOOK-SECRET_abc.123-xyz";
const OLD_SECRET = "OLD-WEBHOOK-SECRET_x.1";
const BOT_TOKEN = "BOT-TOKEN.secret";
const piece = (i: number) => Buffer.from(`piece ${i} bytes `.repeat(3 + i));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const chunk = (i: number) => ({
  index: i, discordGuildId: "g1", discordChannelId: "c1", discordMessageId: `${100 + i}`,
  attachmentName: `f1.part00000${i}.bin`, chunkSha256: sha(piece(i)),
});
const manifest = {
  version: 1, fileId: "f1", title: "Holiday video", originalFilename: "holiday.mp4",
  size: piece(0).length + piece(1).length, mimeType: "video/mp4", chunkSize: 9437184,
  totalChunks: 2, fileSha256: "", createdAt: "2026-12-14T00:00:00.000Z", chunks: [chunk(0), chunk(1)],
};

let session: { user_id: string } | null;
let vault: { webhookId: string; guildId: string; channelId: string } | null;
let botConfig: Record<string, unknown> | null;
let anyVault: boolean;
let spaces: string[];
let row: Record<string, unknown> | null;
let hasGuild: boolean;
let library: unknown[];
let failWebhook: boolean;
let failDeletes: boolean;
let goneWebhook: boolean;
const deleted: string[] = [];
const pending: Array<Promise<unknown>> = [];
const botCalls: string[] = [];
const webCalls: Array<{ method: string; url: string }> = [];
const logs: string[] = [];

vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<unknown>) => { pending.push(fn()); },
}));
vi.mock("@/lib/vault-sync", () => ({ syncServer: vi.fn(async () => ({})) }));
vi.mock("@/lib/discord-oauth", async (orig) => ({
  ...(await orig<typeof import("@/lib/discord-oauth")>()),
  exchangeCode: vi.fn(async () => "access"),
  getDiscordUser: vi.fn(async () => ({ id: "u1", username: "tester", global_name: null, avatar: null })),
}));
vi.mock("@/lib/db", () => ({
  dbQuery: vi.fn(async () => []), // Recent (drive-db): not modelled here
  getUserBySession: vi.fn(async () => session && { ...session, username: "tester", avatar: null, source: "web" }),
  upsertUser: vi.fn(async () => {}),
  createSession: vi.fn(async () => {}),
  createLoginCode: vi.fn(async () => {}),
  getBotConfig: vi.fn(async () => botConfig),
  getAllBotConfigs: vi.fn(async () => (botConfig ? [botConfig] : [])),
  botConfigForGuild: vi.fn(async () => null),
  getDecryptedBotToken: vi.fn(async () => (botConfig ? BOT_TOKEN : null)),
  botConfigToDiscVaultConfig: vi.fn(async () => ({ botToken: BOT_TOKEN })),
  getActiveWebhookVault: vi.fn(async () => vault),
  getWebhookToken: vi.fn(async (owner: string, id: string) =>
    owner === "u1" && id === "555" ? SECRET : owner === "u1" && id === "444" ? OLD_SECRET : null),
  userHasAnyVault: vi.fn(async () => anyVault),
  memberSpaceIds: vi.fn(async () => spaces),
  listFilesForUser: vi.fn(async () => library),
  getFileRow: vi.fn(async () => row),
  userHasGuild: vi.fn(async () => hasGuild),
  markFileDeleted: vi.fn(async (id: string) => { deleted.push(id); }),
}));
vi.mock("@discvault/discord-adapter", () => ({
  createDiscordClient: () => ({
    get: async (route: string) => {
      botCalls.push(`GET ${route}`);
      if (route === "/users/@me") return { id: "b1", username: "vaultbot" };
      if (route.startsWith("/channels/c1/messages/")) {
        const mid = route.split("/").pop()!;
        return { attachments: [{ url: `https://cdn.discordapp.com/attachments/c1/${mid}/p.bin?ex=1&hm=sig`, filename: `f1.part00000${Number(mid) - 100}.bin` }] };
      }
      return [];
    },
    delete: async (route: string) => { botCalls.push(`DELETE ${route}`); },
  }),
}));

const filesRoute = await import("@/app/api/files/route");
const meRoute = await import("@/app/api/auth/me/route");
const callbackRoute = await import("@/app/api/auth/callback/route");
const deleteRoute = await import("@/app/api/files/[fileId]/route");
const downloadRoute = await import("@/app/api/download/[fileId]/route");
const debugRoute = await import("@/app/api/debug/route");
const { generateState } = await import("@/lib/auth");

const BASE = "https://discvault.example";
const params = { params: Promise.resolve({ fileId: "f1" }) };
const req = (path: string, method = "GET") => {
  const r = new NextRequest(`${BASE}${path}`, { method });
  r.cookies.set("dv_session", "web-session");
  return r;
};
/** Everything a request left behind, to check for secrets. */
const trail = () => [JSON.stringify(webCalls.filter((c) => !c.url.includes("/webhooks/"))), logs.join("\n")].join("\n");

beforeEach(() => {
  session = { user_id: "u1" };
  vault = { webhookId: "555", guildId: "g1", channelId: "c1" };
  botConfig = null;
  anyVault = true;
  spaces = [];
  hasGuild = true;
  failWebhook = false;
  failDeletes = false;
  goneWebhook = false;
  library = [{ ...manifest, _serverName: "Your vault channel", _guildId: "g1", _canDelete: true }];
  row = { id: "f1", ownerId: "u1", guildId: "g1", webhookId: "555", manifestChannelId: "c1", manifestMessageId: "199",
    deleted: false, manifest };
  for (const a of [deleted, pending, botCalls, webCalls, logs]) a.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    webCalls.push({ method, url });
    if (url.startsWith("https://cdn.discordapp.com/")) {
      const mid = Number(new URL(url).pathname.split("/")[3]);
      return new Response(piece(mid - 100));
    }
    if (failWebhook || (failDeletes && method === "DELETE")) {
      return Response.json({ message: `Invalid Webhook Token https://discord.com/api/webhooks/555/${SECRET}`, code: 50027 }, { status: 401 });
    }
    if (goneWebhook) return Response.json({ message: "Unknown Webhook", code: 10015 }, { status: 404 });
    const m = url.match(/\/webhooks\/(\d+)\/[^/]+(?:\/messages\/(\d+))?$/);
    if (!m) return new Response("unexpected", { status: 500 });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (!m[2]) {
      // Discord's webhook object carries its token and link: they must never be passed on
      return Response.json({ id: m[1], name: "DiscVault", channel_id: "c1", guild_id: "g1", token: SECRET,
        url: `https://discord.com/api/webhooks/${m[1]}/${SECRET}` });
    }
    const mid = m[2];
    return Response.json({ attachments: [{ url: `https://cdn.discordapp.com/attachments/c1/${mid}/p.bin?ex=1&hm=sig`, filename: `f1.part00000${Number(mid) - 100}.bin` }] });
  }));
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function expectNoSecrets(text: string) {
  for (const s of [SECRET, OLD_SECRET, BOT_TOKEN]) expect(text).not.toContain(s);
  expect(text).not.toMatch(/\/webhooks\/\d+\/(?!\[redacted\])[A-Za-z0-9_.-]+/);
}

describe("library listing (GET /api/files)", () => {
  it("a webhook-only user gets their files, not 'complete setup'", async () => {
    const res = await filesRoute.GET(req("/api/files"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: Array<{ fileId: string; _serverName: string }> };
    expect(body.files.map((f) => f.fileId)).toEqual(["f1"]);
    expect(body.files[0]!._serverName).toBe("Your vault channel");
  });

  it("someone with no vault of any kind is still sent to setup", async () => {
    vault = null;
    anyVault = false;
    expect((await filesRoute.GET(req("/api/files"))).status).toBe(404);
  });

  it("someone who only joined a server through an invite gets the library (sharing D4)", async () => {
    vault = null;
    anyVault = false;
    spaces = ["sp_1"];
    expect((await filesRoute.GET(req("/api/files"))).status).toBe(200);
  });
});

describe("GET /api/auth/me", () => {
  it("reports the webhook vault by its ids, never its link", async () => {
    const res = await meRoute.GET(req("/api/auth/me"));
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({
      authenticated: true, hasBotConfig: false, hasWebhookVault: true, hasVault: true,
      vault: { kind: "webhook", guildId: "g1", channelId: "c1" },
    });
    expectNoSecrets(text);
  });

  it("no vault at all: hasVault is false", async () => {
    vault = null;
    expect(await (await meRoute.GET(req("/api/auth/me"))).json()).toMatchObject({ hasVault: false, vault: null });
  });

  it("a member of a server without a vault: hasServers, so the library doesn't send them to setup", async () => {
    vault = null;
    spaces = ["sp_1"];
    expect(await (await meRoute.GET(req("/api/auth/me"))).json()).toMatchObject({ hasVault: false, hasServers: true });
  });

  it("a bot server alone still counts as a vault", async () => {
    vault = null;
    botConfig = { guildId: "g1" };
    expect(await (await meRoute.GET(req("/api/auth/me"))).json()).toMatchObject({ hasBotConfig: true, hasVault: true });
  });
});

describe("web sign-in (GET /api/auth/callback)", () => {
  async function signIn(): Promise<string> {
    const state = generateState();
    const r = new NextRequest(`${BASE}/api/auth/callback?code=c&state=${state}`);
    r.cookies.set("dv_oauth_state", state);
    const res = await callbackRoute.GET(r);
    expect(res.status).toBe(200);
    return (await res.text()).match(/location\.replace\("([^"]+)"\)/)![1]!;
  }

  it("a webhook vault and no bot goes to the library", async () => {
    expect(new URL(await signIn()).pathname).toBe("/");
  });

  it("a bot and no webhook vault goes to the library", async () => {
    vault = null;
    botConfig = { guildId: "g1" };
    expect(new URL(await signIn()).pathname).toBe("/");
  });

  it("nothing connected yet goes to setup", async () => {
    vault = null;
    expect(new URL(await signIn()).pathname).toBe("/setup");
  });

  it("a member of a server without a vault goes to the library", async () => {
    vault = null;
    spaces = ["sp_1"];
    expect(new URL(await signIn()).pathname).toBe("/");
  });
});

describe("web delete (DELETE /api/files/:id)", () => {
  it("current vault: the server removes every piece and the manifest through the webhook", async () => {
    const res = await deleteRoute.DELETE(req("/api/files/f1", "DELETE"), params);
    expect(await res.json()).toEqual({ ok: true, messages: 3 });
    expect(deleted).toEqual(["f1"]);
    await Promise.all(pending);
    // first the webhook itself, then each message one at a time
    expect(webCalls.map((c) => `${c.method} ${c.url.split("/messages/")[1] ?? "webhook"}`)).toEqual(
      ["GET webhook", "DELETE 100", "DELETE 101", "DELETE 199"]
    );
    expect(webCalls.every((c) => c.url.includes("/webhooks/555/"))).toBe(true);
    expect(logs.join("\n")).toContain("3/3 Discord messages removed");
    expectNoSecrets(trail());
  });

  it("older vault channel: through the old webhook's stored token", async () => {
    row = { ...row!, webhookId: "444" };
    await deleteRoute.DELETE(req("/api/files/f1", "DELETE"), params);
    await Promise.all(pending);
    expect(webCalls).toHaveLength(4); // the webhook check, then 3 deletes
    expect(webCalls.every((c) => c.url.includes("/webhooks/444/"))).toBe(true);
    expectNoSecrets(trail());
  });

  it("bot file: through the bot, as before", async () => {
    vault = null;
    botConfig = { guildId: "g1" };
    row = { ...row!, webhookId: null };
    await deleteRoute.DELETE(req("/api/files/f1", "DELETE"), params);
    await Promise.all(pending);
    expect(botCalls.filter((c) => c.startsWith("DELETE"))).toHaveLength(3);
    expect(webCalls).toHaveLength(0);
  });

  it("a vault channel the server no longer has a token for: refused, and the file stays", async () => {
    row = { ...row!, webhookId: "999" };
    const res = await deleteRoute.DELETE(req("/api/files/f1", "DELETE"), params);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/no longer connected/);
    expect(deleted).toHaveLength(0);
  });

  it("Discord failing to delete is logged without the token", async () => {
    failDeletes = true;
    await deleteRoute.DELETE(req("/api/files/f1", "DELETE"), params);
    await Promise.all(pending);
    expect(logs.join("\n")).toContain("0/3 Discord messages removed");
    expectNoSecrets(logs.join("\n"));
  });

  it("the vault channel's webhook is gone in Discord: 409 in plain words, and the file stays", async () => {
    goneWebhook = true;
    const res = await deleteRoute.DELETE(req("/api/files/f1", "DELETE"), params);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "The vault channel's webhook is gone, so DiscVault can't remove this file's pieces." });
    expect(deleted).toHaveLength(0);
    await Promise.all(pending);
    expect(webCalls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("Discord refusing the webhook check: 502, the file stays, no token anywhere", async () => {
    failWebhook = true;
    const res = await deleteRoute.DELETE(req("/api/files/f1", "DELETE"), params);
    expect(res.status).toBe(502);
    expectNoSecrets(await res.text());
    expect(deleted).toHaveLength(0);
    expectNoSecrets(logs.join("\n"));
  });

  it("only the owner may delete", async () => {
    session = { user_id: "u2" };
    expect((await deleteRoute.DELETE(req("/api/files/f1", "DELETE"), params)).status).toBe(403);
    expect(deleted).toHaveLength(0);
  });
});

describe("web download (GET /api/download/:id)", () => {
  it("a webhook file comes down byte for byte, each piece through a fresh link", async () => {
    const res = await downloadRoute.GET(req("/api/download/f1"), params);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("holiday.mp4");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.equals(Buffer.concat([piece(0), piece(1)]))).toBe(true);
    // message lookup, then the piece itself, one piece at a time
    expect(webCalls.map((c) => (c.url.includes("/webhooks/555/") ? "link" : "cdn"))).toEqual(["link", "cdn", "link", "cdn"]);
    expect(botCalls).toHaveLength(0);
    expectNoSecrets(trail());
  });

  it("older vault channel: through the old webhook", async () => {
    row = { ...row!, webhookId: "444" };
    const res = await downloadRoute.GET(req("/api/download/f1"), params);
    expect(Buffer.from(await res.arrayBuffer()).length).toBe(manifest.size);
    expect(webCalls.filter((c) => c.url.includes("/webhooks/444/"))).toHaveLength(2);
  });

  it("a friend in the same server may download the owner's webhook file", async () => {
    session = { user_id: "u2" };
    vault = null;
    const res = await downloadRoute.GET(req("/api/download/f1"), params);
    expect(Buffer.from(await res.arrayBuffer()).length).toBe(manifest.size);
  });

  it("someone with no vault in that server gets nothing", async () => {
    session = { user_id: "u2" };
    hasGuild = false;
    expect((await downloadRoute.GET(req("/api/download/f1"), params)).status).toBe(404);
    expect(webCalls).toHaveLength(0);
  });

  it("a deleted file is gone", async () => {
    row = { ...row!, deleted: true };
    expect((await downloadRoute.GET(req("/api/download/f1"), params)).status).toBe(404);
  });

  it("the vault channel's token is gone: says so plainly", async () => {
    row = { ...row!, webhookId: "999" };
    const res = await downloadRoute.GET(req("/api/download/f1"), params);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/no longer connected/);
  });

  it("Discord refusing the first piece: a message before any download starts, and no token", async () => {
    failWebhook = true;
    const res = await downloadRoute.GET(req("/api/download/f1"), params);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    const text = await res.text();
    expect(JSON.parse(text).error).toBeTruthy();
    expectNoSecrets(text);
    expectNoSecrets(logs.join("\n"));
  });

  it("Discord refusing mid-download stops the stream, and the log has no token", async () => {
    const real = fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/messages/101")
        ? Response.json({ message: `Invalid Webhook Token https://discord.com/api/webhooks/555/${SECRET}`, code: 50027 }, { status: 401 })
        : real(input, init)));
    const res = await downloadRoute.GET(req("/api/download/f1"), params);
    expect(res.status).toBe(200);
    await expect(res.arrayBuffer()).rejects.toThrow();
    expect(logs.join("\n")).toContain("[download] f1 stopped");
    expectNoSecrets(logs.join("\n"));
  });

  it("bot file: through the bot, as before", async () => {
    vault = null;
    botConfig = { guildId: "g1", manifestChannelId: "m1" };
    row = { ...row!, webhookId: null };
    const res = await downloadRoute.GET(req("/api/download/f1"), params);
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.concat([piece(0), piece(1)]))).toBe(true);
    expect(botCalls).toEqual(["GET /channels/c1/messages/100", "GET /channels/c1/messages/101"]);
  });
});

describe("GET /api/debug", () => {
  it("shows the webhook vault by id and what Discord says, never its token or link", async () => {
    const res = await debugRoute.GET(req("/api/debug"));
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, Record<string, unknown>>;
    expect(body.webhookVault).toMatchObject({
      ok: true, webhookId: "555", guildId: "g1", channelId: "c1", tokenDecrypted: true,
      discord: { ok: true, name: "DiscVault", channelId: "c1" },
    });
    expectNoSecrets(text);
    expectNoSecrets(logs.join("\n"));
  });

  it("a Discord error that quotes the webhook link is redacted", async () => {
    failWebhook = true;
    const text = await (await debugRoute.GET(req("/api/debug"))).text();
    expect(text).toContain("[redacted]");
    expectNoSecrets(text);
  });

  it("a webhook deleted in Discord shows as gone, through the same check a delete makes", async () => {
    goneWebhook = true;
    const text = await (await debugRoute.GET(req("/api/debug"))).text();
    expect(JSON.parse(text)).toMatchObject({ webhookVault: { discord: { ok: false, gone: true, status: 404, code: 10015 } } });
    expect(webCalls.filter((c) => c.url.includes("/webhooks/555/")).map((c) => c.method)).toEqual(["GET"]);
    expectNoSecrets(text);
  });

  it("with a bot as well: the bot token never appears either", async () => {
    botConfig = { guildId: "g1", vaultChannelIds: ["c1"], manifestChannelId: "m1" };
    const text = await (await debugRoute.GET(req("/api/debug"))).text();
    expect(JSON.parse(text)).toMatchObject({ botConfig: { ok: true, tokenDecrypted: true }, discordBot: { ok: true } });
    expectNoSecrets(text);
  });
});
