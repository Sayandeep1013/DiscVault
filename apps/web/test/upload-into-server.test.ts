import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Website uploads go into the server the person picked (guildId), not wherever
// the server would choose. The live bug: an old bot in one guild won over the
// webhook vault of the server on screen. Here the user has a webhook vault in
// guild 100 and a bot in guild 200.

const SECRET = "WEBHOOK-SECRET_abc.123-xyz";
const FILE_ID = "vv_AbCdEfG";
const VAULT = {
  id: "wh_555", userId: "u1", guildId: "100", channelId: "c100", webhookId: "555", active: true,
  createdAt: "2026-12-10T00:00:00.000Z", serverId: "sp_new",
};
const BOT = {
  id: "bc_u1_200", userId: "u1", guildId: "200", guildName: "ReinD Experimental", botUsername: "bot",
  vaultChannelIds: ["c200"], manifestChannelId: "m200", lastSyncedAt: "2026-01-01T00:00:00.000Z",
};

let membership: Record<string, "active" | "removed" | "left">;
const botUploads: string[] = [];
const vaultSaves: Array<Record<string, unknown>> = [];
const botSaves: Array<Record<string, unknown>> = [];
const webhookPosts: string[] = [];

vi.mock("@/lib/db", () => ({
  getUserBySession: vi.fn(async () => ({ user_id: "u1", username: "spare", avatar: null, source: "web" })),
  getBotConfig: vi.fn(async () => BOT), // the old bot: what uploads used to default to
  getAllBotConfigs: vi.fn(async () => [BOT]),
  botConfigToDiscVaultConfig: vi.fn(async (c: typeof BOT) => ({
    botToken: "BOT-TOKEN", guildId: c.guildId, vaultChannelIds: c.vaultChannelIds, manifestChannelId: c.manifestChannelId,
  })),
  getActiveWebhookVault: vi.fn(async () => VAULT),
  listActiveWebhookVaults: vi.fn(async () => [VAULT]),
  getWebhookToken: vi.fn(async (owner: string, id: string) => (owner === "u1" && id === "555" ? SECRET : null)),
  getGuildMembership: vi.fn(async (_user: string, guildId: string) =>
    membership[guildId] ? { spaceId: `sp_${guildId}`, role: "member", status: membership[guildId] } : null),
  getFileRow: vi.fn(async () => null),
  saveVaultFile: vi.fn(async (_m: unknown, meta: Record<string, unknown>) => { vaultSaves.push(meta); return "saved"; }),
  saveFile: vi.fn(async (_m: unknown, meta: Record<string, unknown>) => { botSaves.push(meta); return "saved"; }),
}));
vi.mock("@discvault/discord-adapter", () => ({
  createDiscordClient: () => ({}),
  uploadChunk: vi.fn(async (_rest: unknown, channelId: string, name: string) => {
    botUploads.push(`${channelId} ${name}`);
    return { messageId: "800", channelId, attachmentId: "801", attachmentUrl: "x" };
  }),
}));

const chunkRoute = await import("@/app/api/upload/chunk/route");
const finalizeRoute = await import("@/app/api/upload/finalize/route");
const { CANT_UPLOAD_HERE_MESSAGE } = await import("@/lib/config-resolver");
const { REMOVED_MESSAGE } = await import("@/lib/server-invites");
const { TOO_BIG_MESSAGE, WEBHOOK_UPLOAD_LIMIT } = await import("@/lib/upload-limits");

const BASE = "https://discvault.example";
const piece = (headers: Record<string, string> = {}) => {
  const r = new NextRequest(`${BASE}/api/upload/chunk`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-file-id": FILE_ID, "x-chunk-index": "0", "x-file-size": "20", ...headers },
    body: new Uint8Array(20).fill(7).buffer as ArrayBuffer,
  });
  r.cookies.set("dv_session", "web-session");
  return r;
};
const finalize = (body: Record<string, unknown>) => {
  const r = new NextRequest(`${BASE}/api/upload/finalize`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  r.cookies.set("dv_session", "web-session");
  return r;
};
const finalBody = (guildId: string | undefined, where: { guild: string; channel: string }) => ({
  ...(guildId ? { guildId } : {}),
  fileId: FILE_ID, filename: "notes.txt", title: "notes.txt", size: 20,
  chunks: [{ index: 0, messageId: "900", channelId: where.channel, guildId: where.guild, chunkSha256: "a".repeat(64) }],
});

beforeEach(() => {
  membership = { "100": "active", "200": "active" };
  for (const a of [botUploads, vaultSaves, botSaves, webhookPosts]) a.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    webhookPosts.push(String(input));
    const file = (init?.body as FormData).get("files[0]") as Blob;
    return Response.json({ id: "901", attachments: [{ id: "902", size: file.size }] });
  }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("uploads go where guildId says", () => {
  it("the webhook vault's server (100): through its webhook, though a bot exists elsewhere", async () => {
    const res = await chunkRoute.POST(piece({ "x-guild-id": "100" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ guildId: "100", channelId: "c100" });
    expect(webhookPosts).toHaveLength(1);
    expect(webhookPosts[0]).toContain("/webhooks/555/");
    expect(botUploads).toHaveLength(0);

    const fin = await finalizeRoute.POST(finalize(finalBody("100", { guild: "100", channel: "c100" })));
    expect(await fin.json()).toEqual({ ok: true, fileId: FILE_ID });
    expect(vaultSaves).toEqual([expect.objectContaining({ guildId: "100", webhookId: "555" })]);
    expect(botSaves).toHaveLength(0);
  });

  it("the bot's server (200): through the bot", async () => {
    const res = await chunkRoute.POST(piece({ "x-guild-id": "200" }));
    expect(await res.json()).toMatchObject({ guildId: "200", channelId: "c200" });
    expect(botUploads).toEqual([`c200 ${FILE_ID}.part000000.bin`]);
    expect(webhookPosts).toHaveLength(0);

    const fin = await finalizeRoute.POST(finalize(finalBody("200", { guild: "200", channel: "c200" })));
    expect(await fin.json()).toEqual({ ok: true, fileId: FILE_ID });
    expect(botSaves).toEqual([expect.objectContaining({ guildId: "200", ownerId: "u1" })]);
    expect(vaultSaves).toHaveLength(0);
  });

  it("finalize puts the file in the folder a folder upload gave, by webhook or bot; a bad folder is a 400", async () => {
    const viaBot = await finalizeRoute.POST(finalize({ ...finalBody("200", { guild: "200", channel: "c200" }), folder: " The Series/Book 1 " }));
    expect(viaBot.status).toBe(200);
    expect(botSaves).toEqual([expect.objectContaining({ guildId: "200", folder: "The Series/Book 1" })]);
    const viaWebhook = await finalizeRoute.POST(finalize({ ...finalBody("100", { guild: "100", channel: "c100" }), folder: "Inbox" }));
    expect(viaWebhook.status).toBe(200);
    expect(vaultSaves).toEqual([expect.objectContaining({ guildId: "100", folder: "Inbox" })]);
    const bad = await finalizeRoute.POST(finalize({ ...finalBody("200", { guild: "200", channel: "c200" }), folder: "../up" }));
    expect(bad.status).toBe(400);
    expect(botSaves).toHaveLength(1);
  });

  it("finalize refuses pieces that aren't in the chosen server's channels", async () => {
    const intoVault = await finalizeRoute.POST(finalize(finalBody("100", { guild: "200", channel: "c200" })));
    expect(intoVault.status).toBe(400);
    const intoBot = await finalizeRoute.POST(finalize(finalBody("200", { guild: "100", channel: "c100" })));
    expect(intoBot.status).toBe(400);
    expect(vaultSaves).toHaveLength(0);
    expect(botSaves).toHaveLength(0);
  });

  it("no guildId: as before (the bot wins), for the CLI and older pages", async () => {
    const res = await chunkRoute.POST(piece());
    expect(await res.json()).toMatchObject({ guildId: "200" });
    expect(botUploads).toHaveLength(1);
  });

  it("a guild with neither a vault nor a bot of yours: 409, nothing posted", async () => {
    membership["300"] = "active";
    expect(await (await chunkRoute.POST(piece({ "x-guild-id": "300" }))).json()).toEqual({ error: CANT_UPLOAD_HERE_MESSAGE });
    const fin = await finalizeRoute.POST(finalize(finalBody("300", { guild: "300", channel: "c300" })));
    expect(fin.status).toBe(409);
    expect(await fin.json()).toEqual({ error: "You can't upload into this server" });
    expect(botUploads).toHaveLength(0);
    expect(webhookPosts).toHaveLength(0);
  });

  it("removed from that server: 403, whichever way it would go", async () => {
    for (const guild of ["100", "200", "300"]) {
      membership[guild] = "removed";
      const res = await chunkRoute.POST(piece({ "x-guild-id": guild }));
      expect(res.status, guild).toBe(403);
      expect(await res.json()).toEqual({ error: REMOVED_MESSAGE });
      expect((await finalizeRoute.POST(finalize(finalBody(guild, { guild, channel: `c${guild}` })))).status, guild).toBe(403);
    }
    expect(botUploads).toHaveLength(0);
    expect(webhookPosts).toHaveLength(0);
  });

  it("the webhook vault's 100 MB cap still holds; a bad guildId is a 400", async () => {
    const big = await chunkRoute.POST(piece({ "x-guild-id": "100", "x-file-size": String(WEBHOOK_UPLOAD_LIMIT + 1) }));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: TOO_BIG_MESSAGE });
    expect((await chunkRoute.POST(piece({ "x-guild-id": "abc" }))).status).toBe(400);
    expect((await finalizeRoute.POST(finalize({ ...finalBody(undefined, { guild: "200", channel: "c200" }), guildId: 5 }))).status).toBe(400);
  });
});
