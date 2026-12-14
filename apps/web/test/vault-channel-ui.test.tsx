import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";

// W1 and Settings: the vault channel (no bot) comes first; bot setup is Advanced.

const SECRET = "WEBHOOK-SECRET_abc.123-xyz";
let vault: Record<string, unknown> | null;
let bots: Array<Record<string, unknown>>;
let query = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => query,
}));
vi.mock("@/lib/db", () => ({
  getUserBySession: vi.fn(async () => ({ user_id: "u1", username: "tester", avatar: null, source: "web" })),
  getBotConfig: vi.fn(async () => bots[0] ?? null),
  getAllBotConfigs: vi.fn(async () => bots),
  getActiveWebhookVault: vi.fn(async () => vault),
  getWebhookToken: vi.fn(async () => SECRET),
  saveBotConfig: vi.fn(async () => {}),
  removeBotConfig: vi.fn(async () => {}),
}));

const botConfigRoute = await import("@/app/api/user/bot-config/route");
const { VaultChannelCard, PickChannelPanel, botServersEmptyText, PICK_CHANNEL_HREF } = await import("@/components/VaultChannel");
const { default: SetupPage } = await import("@/app/setup/page");

beforeEach(() => {
  vault = { id: "wh_555", userId: "u1", guildId: "g1", channelId: "c1", webhookId: "555", active: true, createdAt: "2026-12-01T10:00:00.000Z" };
  bots = [];
  query = new URLSearchParams();
});

describe("Settings: GET /api/user/bot-config", () => {
  it("a webhook-only user gets their vault channel by ids and date, never its link", async () => {
    const req = new NextRequest("https://discvault.example/api/user/bot-config");
    req.cookies.set("dv_session", "s");
    const text = await (await botConfigRoute.GET(req)).text();
    expect(JSON.parse(text)).toEqual({
      configured: true,
      vault: { guildId: "g1", channelId: "c1", connectedAt: "2026-12-01T10:00:00.000Z" },
      servers: [],
    });
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("webhook");
  });

  it("nothing connected: not configured, no vault", async () => {
    vault = null;
    const req = new NextRequest("https://discvault.example/api/user/bot-config");
    req.cookies.set("dv_session", "s");
    expect(await (await botConfigRoute.GET(req)).json()).toMatchObject({ configured: false, vault: null });
  });
});

describe("Settings: the vault channel card", () => {
  it("shows the connected channel, its date and Change channel", () => {
    const html = renderToStaticMarkup(<VaultChannelCard vault={{ guildId: "g1", channelId: "c1", connectedAt: "2026-12-01T10:00:00.000Z" }} />);
    expect(html).toContain("Your vault channel");
    expect(html).toMatch(/Connected \d{1,2} \w+ 2026\./);
    expect(html).toContain("g1");
    expect(html).toContain("c1");
    expect(html).toContain(`href="${PICK_CHANNEL_HREF.replace("&", "&amp;")}"`);
    expect(html).toContain("Change channel");
    expect(html).not.toMatch(/webhooks?\//);
  });

  it("no channel yet: offers Pick the channel", () => {
    const html = renderToStaticMarkup(<VaultChannelCard vault={null} />);
    expect(html).toContain("Pick the channel");
    expect(html).toContain('href="/api/vault/connect?return=web"');
  });

  it("a webhook-only user never reads 'set up your first bot'", () => {
    expect(botServersEmptyText(true)).not.toMatch(/No servers connected|first bot/);
    expect(botServersEmptyText(false)).toMatch(/Pick the channel/);
    const page = readFileSync(fileURLToPath(new URL("../src/app/settings/page.tsx", import.meta.url)), "utf-8");
    expect(page).not.toContain("Set up your first bot");
    expect(page).toContain("<VaultChannelCard");
  });
});

describe("Setup page (W1)", () => {
  const render = () => renderToStaticMarkup(<SetupPage />);

  it("offers Pick the channel first; the bot steps are under Advanced, closed", () => {
    const html = render();
    const pick = html.indexOf("Pick the channel");
    const advanced = html.indexOf("Advanced: use your own bot");
    const botToken = html.indexOf("BOT_TOKEN");
    expect(pick).toBeGreaterThan(-1);
    expect(advanced).toBeGreaterThan(pick);
    expect(botToken).toBeGreaterThan(advanced);
    expect(html).toContain('href="/api/vault/connect?return=web"');
    expect(html).toMatch(/<details id="advanced" class="[^"]*">/); // no open attribute
  });

  it("opens Advanced when asked for, or when a friend's invite code filled in the ids", () => {
    query = new URLSearchParams({ advanced: "1" });
    expect(render()).toMatch(/<details id="advanced" open=""/);
    query = new URLSearchParams({ guildId: "g7", vaultChannelIds: "1,2", manifestChannelId: "3" });
    expect(render()).toMatch(/<details id="advanced" open=""/);
  });

  it("the panel's words follow the plan's first-run text", () => {
    const html = renderToStaticMarkup(<PickChannelPanel />);
    expect(html).toContain("DiscVault keeps your files in a channel of a Discord server you own.");
    expect(html).toContain("Open Discord");
    expect(html).toContain("Already have one? Skip this.");
  });
});
