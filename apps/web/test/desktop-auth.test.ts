import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import {
  challengeFor, cleanDeviceName, isValidAppState, isValidChallenge, isValidVerifier, parsePort,
} from "@/lib/desktop-auth";

// ── Pure helpers ──────────────────────────────────────────────────────────────

describe("port", () => {
  it("accepts 1024-65535 only", () => {
    expect(parsePort("1024")).toBe(1024);
    expect(parsePort("65535")).toBe(65535);
    expect(parsePort("1023")).toBeNull();
    expect(parsePort("65536")).toBeNull();
    expect(parsePort("80")).toBeNull();
    expect(parsePort("8080x")).toBeNull();
    expect(parsePort("-8080")).toBeNull();
    expect(parsePort(null)).toBeNull();
  });
});

describe("PKCE", () => {
  it("matches the RFC 7636 appendix B example", () => {
    expect(challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
  it("validates shapes", () => {
    const verifier = randomBytes(32).toString("base64url");
    expect(isValidVerifier(verifier)).toBe(true);
    expect(isValidVerifier("short")).toBe(false);
    expect(isValidChallenge(challengeFor(verifier))).toBe(true);
    expect(isValidChallenge("not a challenge")).toBe(false);
    expect(isValidAppState("abcdefghijklmnop")).toBe(true);
    expect(isValidAppState("short")).toBe(false);
    expect(isValidAppState("has spaces in it!!")).toBe(false);
  });
  it("cleans device names", () => {
    expect(cleanDeviceName("Rein's PC <script>")).toBe("Reins PC script");
    expect(cleanDeviceName(42)).toBeNull();
    expect(cleanDeviceName("x".repeat(100))?.length).toBe(64);
  });
});

// ── Routes, with the database and Discord replaced ───────────────────────────

const codes = new Map<string, { userId: string; challenge: string; expiresAt: number }>();
const sessions: Array<{ userId: string; source: string; device: string | null }> = [];
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

vi.mock("@/lib/db", () => ({
  upsertUser: vi.fn(async () => {}),
  getBotConfig: vi.fn(async () => null),
  getActiveWebhookVault: vi.fn(async () => null),
  createSession: vi.fn(async (_t: string, userId: string, source: string, device: string | null) => {
    sessions.push({ userId, source, device });
  }),
  createLoginCode: vi.fn(async (code: string, userId: string, challenge: string, ttl: number) => {
    codes.set(sha(code), { userId, challenge, expiresAt: Date.now() + ttl });
  }),
  consumeLoginCode: vi.fn(async (code: string) => {
    const row = codes.get(sha(code));
    codes.delete(sha(code));
    if (!row || row.expiresAt < Date.now()) return null;
    return { userId: row.userId, challenge: row.challenge };
  }),
}));
vi.mock("@/lib/discord-oauth", () => ({
  buildAuthUrl: (state: string) => `https://discord.com/oauth2/authorize?state=${state}`,
  exchangeCode: vi.fn(async () => "access"),
  getDiscordUser: vi.fn(async () => ({ id: "u1", username: "tester", global_name: null, avatar: null })),
}));

const { GET: start } = await import("@/app/api/auth/desktop/start/route");
const { GET: callback } = await import("@/app/api/auth/callback/route");
const { POST: token } = await import("@/app/api/auth/desktop/token/route");

const BASE = "https://discvault.example";
const verifier = randomBytes(32).toString("base64url");
const appState = "app-state-0123456789";

async function startSignIn(port = "53123") {
  const res = await start(new NextRequest(
    `${BASE}/api/auth/desktop/start?port=${port}&state=${appState}&challenge=${challengeFor(verifier)}&method=S256`,
  ));
  const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
  const cookie = res.cookies.get("dv_oauth_state")?.value;
  return { res, state, cookie };
}

function discordReturns(query: string, cookie?: string) {
  const req = new NextRequest(`${BASE}/api/auth/callback?${query}`);
  if (cookie) req.cookies.set("dv_oauth_state", cookie);
  return callback(req);
}

beforeEach(() => {
  codes.clear();
  sessions.length = 0;
});

describe("desktop sign-in", () => {
  it("start refuses bad input", async () => {
    for (const q of [
      `port=80&state=${appState}&challenge=${challengeFor(verifier)}&method=S256`,
      `port=53123&state=x&challenge=${challengeFor(verifier)}&method=S256`,
      `port=53123&state=${appState}&challenge=nope&method=S256`,
      `port=53123&state=${appState}&challenge=${challengeFor(verifier)}&method=plain`,
    ]) {
      const res = await start(new NextRequest(`${BASE}/api/auth/desktop/start?${q}`));
      expect(res.status).toBe(400);
    }
  });

  it("full round trip: code goes only to 127.0.0.1 and trades once for a desktop session", async () => {
    const { res, state, cookie } = await startSignIn();
    expect(res.status).toBe(307);
    expect(cookie).toBe(state);

    const back = await discordReturns(`code=discord-code&state=${state}`, cookie);
    const loc = new URL(back.headers.get("location")!);
    expect(loc.origin).toBe("http://127.0.0.1:53123");
    expect(loc.searchParams.get("state")).toBe(appState);
    const code = loc.searchParams.get("code")!;
    expect(code.length).toBeGreaterThan(30);

    const ok = await token(new NextRequest(`${BASE}/api/auth/desktop/token`, {
      method: "POST", body: JSON.stringify({ code, verifier, deviceName: "Test PC" }),
    }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).token).toMatch(/^[0-9a-f]{64}$/);
    expect(sessions).toEqual([{ userId: "u1", source: "desktop", device: "Test PC" }]);

    // the same code again is refused
    const again = await token(new NextRequest(`${BASE}/api/auth/desktop/token`, {
      method: "POST", body: JSON.stringify({ code, verifier }),
    }));
    expect(again.status).toBe(400);
  });

  it("a wrong verifier is refused and burns the code", async () => {
    const { state, cookie } = await startSignIn();
    const back = await discordReturns(`code=discord-code&state=${state}`, cookie);
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    const wrong = randomBytes(32).toString("base64url");
    const bad = await token(new NextRequest(`${BASE}/api/auth/desktop/token`, {
      method: "POST", body: JSON.stringify({ code, verifier: wrong }),
    }));
    expect(bad.status).toBe(400);
    const good = await token(new NextRequest(`${BASE}/api/auth/desktop/token`, {
      method: "POST", body: JSON.stringify({ code, verifier }),
    }));
    expect(good.status).toBe(400);
  });

  it("an expired code is refused", async () => {
    vi.useFakeTimers();
    try {
      const { state, cookie } = await startSignIn();
      const back = await discordReturns(`code=discord-code&state=${state}`, cookie);
      const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
      vi.advanceTimersByTime(2 * 60 * 1000 + 1);
      const res = await token(new NextRequest(`${BASE}/api/auth/desktop/token`, {
        method: "POST", body: JSON.stringify({ code, verifier }),
      }));
      expect(res.status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a desktop state without the matching cookie never reaches the loopback", async () => {
    const { state } = await startSignIn();
    const back = await discordReturns(`code=discord-code&state=${state}`); // no cookie
    expect(back.headers.get("location")).toContain("/login?error=invalid_state");
    expect(codes.size).toBe(0);
  });

  it("a cancelled sign-in tells the app", async () => {
    const { state, cookie } = await startSignIn();
    const back = await discordReturns(`error=access_denied&state=${state}`, cookie);
    const loc = new URL(back.headers.get("location")!);
    expect(loc.origin).toBe("http://127.0.0.1:53123");
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("code")).toBeNull();
  });
});
