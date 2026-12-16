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
const { loginHref, signInHrefFor } = await import("@/site/links");
const { GET: callback } = await import("@/app/api/auth/callback/route");

const CODE = "AbCd1234efgh";

async function signIn(next: string | null, loginUrl?: string): Promise<{ landing: string; authorize: string; cookie: string | undefined }> {
  const res = await login.GET(
    new NextRequest(loginUrl ?? `https://discvault.example/api/auth/login${next === null ? "" : `?next=${encodeURIComponent(next)}`}`)
  );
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

  it("comes back to the page sign-in started from: a folder, a file, Settings, the old codes page", async () => {
    for (const next of ["/drive/sp_x/The%20Series/Book%201", "/drive/sp_x?file=vv_abc", "/drive", "/settings", "/codes", "/help"]) {
      const { landing, cookie, authorize } = await signIn(next);
      expect(cookie, next).toBe(next);
      expect(landing, next).toBe(`https://discvault.example${next}`);
      // the page never goes to Discord
      expect(Buffer.from(new URL(authorize).searchParams.get("state")!, "base64url").toString(), next).not.toContain(next);
    }
  });

  it("a folder link opened signed out: the drive's Sign in link, and /login, both come back to it", async () => {
    // What the drive's Welcome button links to (DriveClient: signInFor = signInHrefFor(nav.href(route))).
    const folder = "/drive/sp_x/The%20Series/Book%201?file=vv_b1s1a1";
    const href = signInHrefFor(folder);
    expect(href).toBe(`/api/auth/login?next=${encodeURIComponent(folder)}`);
    expect((await signIn(null, `https://discvault.example${href}`)).landing).toBe(`https://discvault.example${folder}`);
    // Settings and sign-out send you to /login?next=…; its button links on with the same page.
    const loginPage = new URL(loginHref(folder), "https://discvault.example");
    expect(loginPage.pathname).toBe("/login");
    expect(signInHrefFor(loginPage.searchParams.get("next"))).toBe(href);
  });

  it("/ is no particular page: a first sign-in still goes to setup", async () => {
    const { landing } = await signIn("/");
    expect(new URL(landing).pathname).toBe("/setup");
  });

  it("anywhere else, and every open-redirect trick, is ignored: the usual landing", async () => {
    const attempts = [
      "https://evil.example",
      "//evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "/%2F%2Fevil.example",
      "/%2f%2fevil.example",
      "/%5Cevil.example",
      "/drive/%2F%2Fevil.example",
      "/drive/%252F%252Fevil.example",
      "/drive/%2e%2e/api/auth/logout",
      "/drive/../../api/auth/logout",
      "/drive/./x",
      "javascript:alert(1)",
      "/api/auth/logout",
      "/login",
      "/auth/cli-success",
      "/ drive",
      "/drive\n",
      "/drive\t",
      "http:/evil",
      "/drive?next=//evil",
      "/drive?file=//evil",
      "/settings?x=1",
      "/settings#x",
      "/drive@evil.example",
      "/drive//x",
      `/drive/${"a".repeat(600)}`,
      "/join/short",
      `/join/${CODE}/x`,
      "",
    ];
    for (const next of attempts) {
      const { landing, cookie } = await signIn(next);
      expect(cookie ?? "", next).toBe(""); // none set (an empty one clears an old value)
      expect(landing.startsWith("https://discvault.example/"), next).toBe(true);
      expect(new URL(landing).pathname, next).toBe("/setup");
    }
  });

  it("a member of a server with no vault lands on the library", async () => {
    spaces = ["sp_1"];
    expect(new URL((await signIn(null)).landing).pathname).toBe("/");
  });
});
