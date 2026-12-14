import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { redact, postWebhookMessage, WebhookError } from "@/lib/webhook";

process.env.ENCRYPTION_KEY = "22".repeat(32);
process.env.DISCORD_CLIENT_ID = "123";
process.env.DISCORD_CLIENT_SECRET = "secret";
process.env.DISCORD_REDIRECT_URI = "https://discvault.example/api/auth/callback";
process.env.NEXT_PUBLIC_APP_URL = "https://discvault.example";

const SECRET = "WEBHOOK-SECRET-TOKEN_abc.123";
const saved: Array<{ userId: string; v: Record<string, string> }> = [];
const sessions: string[] = [];

vi.mock("@/lib/db", () => ({
  upsertUser: vi.fn(async () => {}),
  getBotConfig: vi.fn(async () => null),
  getActiveWebhookVault: vi.fn(async () => null),
  createLoginCode: vi.fn(async () => {}),
  createSession: vi.fn(async (_t: string, userId: string) => { sessions.push(userId); }),
  saveWebhookVault: vi.fn(async (userId: string, v: Record<string, string>) => { saved.push({ userId, v }); }),
}));

// Discord, replaced: token exchange, who signed in, and webhook calls
type Call = { url: string; method: string; body: string };
let calls: Call[] = [];
let tokenWebhook: Record<string, unknown> | undefined;
let discordUserId = "u1";
let webhookStatus = 200;
let tokenBusy: { header?: string; body?: unknown } | null = null;
let userBusy = false;

function fakeDiscord() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: String(init?.body ?? "") });
    if (url.endsWith("/oauth2/token")) {
      if (tokenBusy) {
        const headers = tokenBusy.header ? { "retry-after": tokenBusy.header } : undefined;
        return Response.json(tokenBusy.body ?? { message: "You are being rate limited." }, { status: 429, headers });
      }
      return Response.json({ access_token: "access", ...(tokenWebhook ? { webhook: tokenWebhook } : {}) });
    }
    if (url.endsWith("/users/@me") && userBusy) return Response.json({ retry_after: 61.5 }, { status: 429 });
    if (url.endsWith("/users/@me")) return Response.json({ id: discordUserId, username: "tester", avatar: null });
    if (url.includes("/webhooks/")) {
      if (webhookStatus !== 200) return Response.json({ code: 0, message: "boom" }, { status: webhookStatus });
      return Response.json({ id: "999" });
    }
    return new Response("not found", { status: 404 });
  });
}

const logs: string[] = [];
beforeEach(() => {
  calls = [];
  saved.length = 0;
  sessions.length = 0;
  logs.length = 0;
  discordUserId = "u1";
  webhookStatus = 200;
  tokenBusy = null;
  userBusy = false;
  tokenWebhook = { id: "555", token: SECRET, channel_id: "777", guild_id: "888", url: `https://discord.com/api/webhooks/555/${SECRET}` };
  vi.stubGlobal("fetch", fakeDiscord());
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const { GET: connectStart } = await import("@/app/api/vault/connect/route");
const { GET: callback } = await import("@/app/api/auth/callback/route");
const { busyMessage, connectMessage } = await import("@/lib/messages");

async function pickChannel(query: string, discordQuery = "code=discord-code") {
  const res = await connectStart(new NextRequest(`https://discvault.example/api/vault/connect?${query}`));
  expect(res.status).toBe(307);
  const authorize = new URL(res.headers.get("location")!);
  expect(authorize.searchParams.get("scope")).toBe("identify webhook.incoming");
  const state = authorize.searchParams.get("state")!;
  const req = new NextRequest(`https://discvault.example/api/auth/callback?${discordQuery}&state=${state}`);
  req.cookies.set("dv_oauth_state", res.cookies.get("dv_oauth_state")!.value);
  return callback(req);
}

const DESKTOP = "return=desktop&port=50111&state=app-state-0123456789&uid=111";

describe("redaction", () => {
  it("removes webhook tokens from any text", () => {
    const t = `POST https://discord.com/api/v10/webhooks/555/${SECRET}?wait=true failed`;
    expect(redact(t)).toBe("POST https://discord.com/api/v10/webhooks/555/[redacted]?wait=true failed");
    expect(redact(`token ${SECRET} leaked`, SECRET)).not.toContain(SECRET);
  });

  it.each([429, 500, 404])("a %i from Discord leaves no token in the error", async (status) => {
    webhookStatus = status;
    const err = await postWebhookMessage("555", SECRET, "hi").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebhookError);
    expect(String((err as Error).message)).not.toContain(SECRET);
    expect((err as WebhookError).isGone).toBe(status === 404);
  });

  it("posts silently: flags 4096 and no mentions", async () => {
    await postWebhookMessage("555", SECRET, "hi");
    const body = JSON.parse(calls[0]!.body);
    expect(body.flags).toBe(4096);
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });
});

describe("pick the channel", () => {
  it("desktop: stores the webhook encrypted, posts a silent note, tells the app", async () => {
    discordUserId = "111";
    const res = await pickChannel(DESKTOP);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin).toBe("http://127.0.0.1:50111");
    expect(loc.searchParams.get("connected")).toBe("1");
    expect(loc.searchParams.get("state")).toBe("app-state-0123456789");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.v).toMatchObject({ webhookId: "555", guildId: "888", channelId: "777" });
    expect(saved[0]!.v.encryptedToken).not.toContain(SECRET);
    const note = calls.find((c) => c.url.includes("/webhooks/555/"))!;
    expect(JSON.parse(note.body).flags).toBe(4096);
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(res.headers.get("location")).not.toContain(SECRET);
  });

  it("desktop: a different Discord account is refused and its webhook removed", async () => {
    discordUserId = "222";
    const res = await pickChannel(DESKTOP);
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("wrong_account");
    expect(saved).toHaveLength(0);
    expect(calls.some((c) => c.method === "DELETE" && c.url.includes("/webhooks/555/"))).toBe(true);
  });

  it("no channel granted", async () => {
    discordUserId = "111";
    tokenWebhook = undefined;
    const res = await pickChannel(DESKTOP);
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("no_channel");
    expect(saved).toHaveLength(0);
  });

  it("cancelled on Discord's screen", async () => {
    const res = await pickChannel(DESKTOP, "error=access_denied");
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  });

  it("web: also signs the user in and returns to the library", async () => {
    const res = await pickChannel("return=web");
    expect(res.status).toBe(200);
    expect(res.cookies.get("dv_session")?.value).toMatch(/^[0-9a-f]{64}$/);
    expect(await res.text()).toContain("/?connected=1");
    expect(sessions).toEqual(["u1"]);
    expect(saved).toHaveLength(1);
  });

  it("refuses a bad desktop link", async () => {
    const res = await connectStart(new NextRequest("https://discvault.example/api/vault/connect?return=desktop&port=22&state=app-state-0123456789"));
    expect(res.status).toBe(400);
  });
});

describe("Discord turning the server away (429)", () => {
  it("desktop sign-in is told to wait, with the minutes Discord gave", async () => {
    tokenBusy = { header: "2008" };
    const start = await import("@/app/api/auth/desktop/start/route");
    const res = await start.GET(new NextRequest(
      "https://discvault.example/api/auth/desktop/start?port=50111&state=app-state-0123456789&challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&method=S256",
    ));
    const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
    const req = new NextRequest(`https://discvault.example/api/auth/callback?code=c&state=${state}`);
    req.cookies.set("dv_oauth_state", res.cookies.get("dv_oauth_state")!.value);
    const loc = new URL((await callback(req)).headers.get("location")!);
    expect(loc.origin).toBe("http://127.0.0.1:50111");
    expect(loc.searchParams.get("error")).toBe("discord_busy");
    expect(loc.searchParams.get("wait")).toBe("34");
  });

  it("web sign-in lands on the login page with the wait", async () => {
    userBusy = true; // the code exchange works, "who signed in" is refused
    const login = await import("@/app/api/auth/login/route");
    const res = await login.GET(new NextRequest("https://discvault.example/api/auth/login"));
    const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
    const req = new NextRequest(`https://discvault.example/api/auth/callback?code=c&state=${state}`);
    req.cookies.set("dv_oauth_state", res.cookies.get("dv_oauth_state")!.value);
    const loc = new URL((await callback(req)).headers.get("location")!);
    expect(loc.pathname).toBe("/login");
    expect(loc.searchParams.get("error")).toBe("discord_busy");
    expect(loc.searchParams.get("wait")).toBe("2");
  });

  it("Pick the channel tells the desktop app, and removes the webhook it couldn't save", async () => {
    userBusy = true;
    const res = await pickChannel(DESKTOP);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("discord_busy");
    expect(saved).toHaveLength(0);
    expect(calls.some((c) => c.method === "DELETE" && c.url.includes("/webhooks/555/"))).toBe(true);
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  it("no wait given: still a clear message", async () => {
    tokenBusy = { body: { message: "blocked" } };
    const loc = new URL((await pickChannel("return=web")).headers.get("location")!);
    expect(loc.searchParams.get("connect_error")).toBe("discord_busy");
    expect(loc.searchParams.has("wait")).toBe(false);
    expect(connectMessage("discord_busy", null)).toContain("in a few minutes");
  });

  it("the words", () => {
    expect(busyMessage("34")).toBe(
      "Discord is turning away DiscVault's server for a short while. Your account is fine. Try again in about 34 minutes.",
    );
    expect(busyMessage("1")).toContain("about 1 minute.");
    expect(busyMessage("x")).toContain("in a few minutes");
    expect(connectMessage("wrong_account", null)).toContain("different Discord account");
    expect(connectMessage("anything-else", null)).toBe("Connecting the channel didn't work. Try again.");
  });
});
