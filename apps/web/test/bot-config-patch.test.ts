import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Settings > Bot servers > Edit: the server being edited is checked and saved with ITS bot's token.
// The bug: the route always took the user's first config and token, so with two servers on two
// bots, editing the second validated its channels with the first bot and saved the wrong token.

const FIRST = {
  id: "bc_u1_100", userId: "u1", guildId: "100", guildName: "First", botUsername: "BotOne",
  vaultChannelIds: ["c100"], manifestChannelId: "m100", lastSyncedAt: "2026-01-01T00:00:00.000Z",
};
const SECOND = {
  id: "bc_u1_200", userId: "u1", guildId: "200", guildName: "Second", botUsername: "BotTwo",
  vaultChannelIds: ["c200"], manifestChannelId: "m200", lastSyncedAt: "2026-01-01T00:00:00.000Z",
};
const TOKENS: Record<string, string> = { "100": "TOKEN-ONE", "200": "TOKEN-TWO" };

const clients: string[] = [];
const calls: Array<{ token: string; route: string }> = [];
const saves: unknown[][] = [];

vi.mock("@/lib/db", () => ({
  getUserBySession: vi.fn(async () => ({ user_id: "u1", username: "sayan", avatar: null, source: "web" })),
  getBotConfig: vi.fn(async () => FIRST),
  getAllBotConfigs: vi.fn(async () => [FIRST, SECOND]),
  getDecryptedBotToken: vi.fn(async (_u: string, guildId?: string) => (guildId ? TOKENS[guildId] : TOKENS["100"]) ?? null),
  saveBotConfig: vi.fn(async (...args: unknown[]) => {
    saves.push(args);
  }),
}));
vi.mock("@/lib/crypto", () => ({ encryptToken: (t: string) => `enc(${t})`, decryptToken: (t: string) => t }));
vi.mock("@discvault/discord-adapter", () => ({
  createDiscordClient: ({ botToken }: { botToken: string }) => {
    clients.push(botToken);
    return {
      get: vi.fn(async (route: string) => {
        calls.push({ token: botToken, route });
        if (route === "/guilds/200") return { name: "Second (renamed)" };
        if (route === "/guilds/100") return { name: "First" };
        return {};
      }),
    };
  },
}));

const route = await import("@/app/api/user/bot-config/patch/route");

const patch = (body: Record<string, unknown>) => {
  const r = new NextRequest("https://discvault.example/api/user/bot-config/patch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  r.cookies.set("dv_session", "web-session");
  return r;
};

beforeEach(() => {
  clients.length = 0;
  calls.length = 0;
  saves.length = 0;
});

describe("POST /api/user/bot-config/patch", () => {
  it("editing the second server uses the second bot's token and saves the second server only", async () => {
    const res = await route.POST(patch({ guildId: "200", vaultChannelIds: ["c201"], manifestChannelId: "m200" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(new Set(clients)).toEqual(new Set(["TOKEN-TWO"]));
    expect(calls.every((c) => c.token === "TOKEN-TWO")).toBe(true);
    expect(saves).toHaveLength(1);
    const [userId, encrypted, guildId, vaultIds, manifest, guildName, botUsername] = saves[0] as unknown[];
    expect({ userId, encrypted, guildId, vaultIds, manifest, guildName, botUsername }).toEqual({
      userId: "u1",
      encrypted: "enc(TOKEN-TWO)",
      guildId: "200",
      vaultIds: ["c201"],
      manifest: "m200",
      guildName: "Second (renamed)",
      botUsername: "BotTwo",
    });
  });

  it("a changed server ID is found by originalGuildId and checked with that server's bot", async () => {
    const res = await route.POST(patch({ originalGuildId: "200", guildId: "300", vaultChannelIds: ["c300"], manifestChannelId: "m300" }));
    expect(res.status).toBe(200);
    expect(new Set(clients)).toEqual(new Set(["TOKEN-TWO"]));
    expect((saves[0] as unknown[])[2]).toBe("300");
  });

  it("a server that isn't one of yours: the same 404 as before, nothing checked or saved", async () => {
    const res = await route.POST(patch({ guildId: "999", vaultChannelIds: ["c1"], manifestChannelId: "m1" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "No bot config found. Complete setup first." });
    expect(clients).toEqual([]);
    expect(saves).toEqual([]);
  });

  it("an older client without guildId still edits the first config, as before", async () => {
    const res = await route.POST(patch({ vaultChannelIds: ["c101"], manifestChannelId: "m100" }));
    expect(res.status).toBe(200);
    expect(new Set(clients)).toEqual(new Set(["TOKEN-ONE"]));
    expect((saves[0] as unknown[])[2]).toBe("100");
  });

  it("missing fields: 400, as before", async () => {
    const res = await route.POST(patch({ guildId: "200", vaultChannelIds: [], manifestChannelId: "m" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Missing required fields" });
  });
});
