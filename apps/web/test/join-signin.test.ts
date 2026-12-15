import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// W3: an invite page survives the Discord sign-in round trip. /api/auth/login
// keeps the page in a cookie (never in the state Discord sees), and the
// callback sends the person back there, vault or not.

process.env.NEXT_PUBLIC_APP_URL = "https://discvault.example";
let spaces: string[] = [];
vi.mock("@/lib/db", () => ({
  upsertUser: vi.fn(async () => {}),
  createSession: vi.fn(async () => {}),
  createLoginCode: vi.fn(async () => {}),
  getBotConfig: vi.fn(async () => null),
  getActiveWebhookVault: vi.fn(async () => null),
  memberSpaceIds: vi.fn(async () => spaces),
}));
vi.mock("@/lib/discord-oauth", () => ({
  buildAuthUrl: (state: string) => `https://discord.com/oauth2/authorize?state=${state}`,
  exchangeCode: vi.fn(async () => "access"),
  getDiscordUser: vi.fn(async () => ({ id: "u1", username: "tester", global_name: null, avatar: null })),
}));

const login = await import("@/app/api/auth/login/route");
const { GET: callback } = await import("@/app/api/auth/callback/route");

const CODE = "AbCd1234efgh";

async function signIn(next: string | null): Promise<{ landing: string; authorize: string; cookie: string | undefined }> {
  const res = await login.GET(new NextRequest(`https://discvault.example/api/auth/login${next === null ? "" : `?next=${encodeURIComponent(next)}`}`));
  const authorize = res.headers.get("location")!;
  const state = new URL(authorize).searchParams.get("state")!;
  const cookie = res.cookies.get("dv_return")?.value;
  const req = new NextRequest(`https://discvault.example/api/auth/callback?code=c&state=${state}`);
  req.cookies.set("dv_oauth_state", res.cookies.get("dv_oauth_state")!.value);
  if (cookie) req.cookies.set("dv_return", cookie);
  const done = await callback(req);
  const landing = (await done.text()).match(/location\.replace\("([^"]+)"\)/)![1]!;
  return { landing, authorize, cookie };
}

beforeEach(() => {
  spaces = [];
});

describe("sign-in from an invite page", () => {
  it("comes back to the invite page, even with no vault and no server yet", async () => {
    const { landing, authorize, cookie } = await signIn(`/join/${CODE}`);
    expect(landing).toBe(`https://discvault.example/join/${CODE}`);
    expect(cookie).toBe(`/join/${CODE}`);
    // the code never goes to Discord
    expect(decodeURIComponent(authorize)).not.toContain(CODE);
    expect(Buffer.from(new URL(authorize).searchParams.get("state")!, "base64url").toString()).not.toContain(CODE);
  });

  it("anywhere else is ignored: the usual landing", async () => {
    for (const next of ["https://evil.example", "//evil.example", "/settings", "/join/short", `/join/${CODE}/x`]) {
      const { landing, cookie } = await signIn(next);
      expect(cookie ?? "", next).toBe(""); // none set (an empty one clears an old value)
      expect(new URL(landing).pathname, next).toBe("/setup");
    }
  });

  it("a member of a server with no vault lands on the library", async () => {
    spaces = ["sp_1"];
    expect(new URL((await signIn(null)).landing).pathname).toBe("/");
  });
});
