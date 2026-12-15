import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { reset, server, state, user } from "./fake-servers-db";

// Sharing S4: invites. Create, list, revoke (owner only), preview (no sign-in),
// accept (expiry, max uses, revoked, removed member, already a member). The
// code is shown once, stored only as its SHA-256 and a 4-character hint, and
// never logged.

vi.mock("@/lib/db", async () => (await import("./fake-servers-db")).fakeDb);
process.env.NEXT_PUBLIC_APP_URL = "https://discvault.example";

const invitesRoute = await import("@/app/api/v2/servers/[id]/invites/route");
const inviteRoute = await import("@/app/api/v2/servers/[id]/invites/[hint]/route");
const previewRoute = await import("@/app/api/v2/invites/[code]/route");
const acceptRoute = await import("@/app/api/v2/invites/[code]/accept/route");

const BASE = "https://discvault.example";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const req = (path: string, token: string | null, init?: { method?: string; body?: unknown }) =>
  new NextRequest(`${BASE}${path}`, {
    method: init?.method ?? "GET",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
const p = <T extends Record<string, string>>(v: T) => ({ params: Promise.resolve(v) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });

const logs: string[] = [];
async function create(body: unknown = {}, token = "owner") {
  return json(await invitesRoute.POST(req("/api/v2/servers/sp_1/invites", token, { method: "POST", body }), p({ id: "sp_1" })));
}
const accept = (code: string, token: string | null) =>
  acceptRoute.POST(req(`/api/v2/invites/${code}/accept`, token, { method: "POST" }), p({ code }));
const preview = (code: string) => previewRoute.GET(req(`/api/v2/invites/${code}`, null), p({ code }));

beforeEach(() => {
  reset();
  logs.length = 0;
  for (const u of ["owner", "friend", "newcomer", "kicked"]) user(u);
  server("sp_1", "111", "owner", ["friend", "kicked"]);
  state.members.find((m) => m.userId === "kicked")!.status = "removed";
  for (const level of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
});
afterEach(() => vi.restoreAllMocks());

describe("POST /api/v2/servers/:id/invites", () => {
  it("makes a 12-character code, shown once with its link; only its hash and hint are stored", async () => {
    const { status, body } = await create();
    expect(status).toBe(200);
    const { code, url, hint, uses, maxUses, expiresAt } = body.invite;
    expect(code).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(url).toBe(`https://discvault.example/join/${code}`);
    expect(hint).toBe(code.slice(0, 4));
    expect([uses, maxUses]).toEqual([0, null]);
    // default: 7 days
    expect(Math.round((Date.parse(expiresAt) - Date.now()) / 86_400_000)).toBe(7);
    const stored = state.invites[0]!;
    expect(stored.codeHash).toBe(sha(code));
    expect(JSON.stringify(state.invites)).not.toContain(code);
    expect(logs.join("\n")).not.toContain(code);
  });

  it("takes 1, 7 or 30 days or never, and 1 to 100 uses", async () => {
    expect((await create({ expiresInDays: null, maxUses: 5 })).body.invite).toMatchObject({ expiresAt: null, maxUses: 5 });
    expect((await create({ expiresInDays: 30 })).status).toBe(200);
    for (const bad of [{ expiresInDays: 2 }, { expiresInDays: "7" }, { maxUses: 0 }, { maxUses: 101 }, { maxUses: 1.5 }]) {
      expect((await create(bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("members can't make invites (403), nor can removed members", async () => {
    expect(await create({}, "friend")).toEqual({ status: 403, body: { error: "Only the server's owner can do that" } });
    expect((await create({}, "kicked")).status).toBe(403);
    expect(state.invites).toHaveLength(0);
  });
});

describe("listing and revoking", () => {
  it("lists live invites by hint, never the code; revoking one by hint takes it off", async () => {
    const a = (await create()).body.invite;
    const b = (await create({ expiresInDays: null })).body.invite;
    const list = await json(await invitesRoute.GET(req("/api/v2/servers/sp_1/invites", "owner"), p({ id: "sp_1" })));
    expect(list.body.invites.map((i: any) => i.hint).sort()).toEqual([a.hint, b.hint].sort());
    expect(JSON.stringify(list.body)).not.toContain(a.code);
    expect(Object.keys(list.body.invites[0]).sort()).toEqual(["createdAt", "expiresAt", "hint", "maxUses", "uses"]);

    const del = await inviteRoute.DELETE(req(`/api/v2/servers/sp_1/invites/${a.hint}`, "owner", { method: "DELETE" }), p({ id: "sp_1", hint: a.hint }));
    expect(await json(del)).toEqual({ status: 200, body: { ok: true } });
    expect((await preview(a.code)).status).toBe(404);
    expect((await preview(b.code)).status).toBe(200);
  });

  it("members can't list or revoke", async () => {
    const a = (await create()).body.invite;
    expect((await invitesRoute.GET(req("/api/v2/servers/sp_1/invites", "friend"), p({ id: "sp_1" }))).status).toBe(403);
    const del = await inviteRoute.DELETE(req(`/api/v2/servers/sp_1/invites/${a.hint}`, "friend", { method: "DELETE" }), p({ id: "sp_1", hint: a.hint }));
    expect(del.status).toBe(403);
    expect((await preview(a.code)).status).toBe(200);
  });

  it("an unknown hint is a 404", async () => {
    const del = await inviteRoute.DELETE(req("/api/v2/servers/sp_1/invites/zzzz", "owner", { method: "DELETE" }), p({ id: "sp_1", hint: "zzzz" }));
    expect(del.status).toBe(404);
  });

  it("expired and used-up invites are not listed", async () => {
    await create();
    await create();
    state.invites[0]!.expiresAt = "2020-01-01T00:00:00.000Z";
    state.invites[1]!.maxUses = 1;
    state.invites[1]!.uses = 1;
    const list = await json(await invitesRoute.GET(req("/api/v2/servers/sp_1/invites", "owner"), p({ id: "sp_1" })));
    expect(list.body.invites).toEqual([]);
  });
});

describe("GET /api/v2/invites/:code (preview, no sign-in)", () => {
  it("shows the server's name, owner and counts", async () => {
    const { code } = (await create()).body.invite;
    expect(await json(await preview(code))).toEqual({
      status: 200,
      body: { server: { name: "owner's server", ownerName: "owner", memberCount: 2, fileCount: 0 } },
    });
  });

  it("a wrong, malformed, expired or revoked code is the same 404", async () => {
    const { code } = (await create()).body.invite;
    const invalid = { status: 404, body: { error: "This invite is invalid or has expired" } };
    expect(await json(await preview("AAAAAAAAAAAA"))).toEqual(invalid);
    expect(await json(await preview("short"))).toEqual(invalid);
    expect(await json(await preview("../../etc/pw"))).toEqual(invalid);
    state.invites[0]!.expiresAt = "2020-01-01T00:00:00.000Z";
    expect(await json(await preview(code))).toEqual(invalid);
    state.invites[0]!.expiresAt = null;
    state.invites[0]!.revokedAt = "2026-12-01T00:00:00.000Z";
    expect(await json(await preview(code))).toEqual(invalid);
  });
});

describe("POST /api/v2/invites/:code/accept", () => {
  it("joins the server, counts one use, and answers with the server", async () => {
    const { code } = (await create()).body.invite;
    const { status, body } = await json(await accept(code, "newcomer"));
    expect(status).toBe(200);
    expect(body.server).toMatchObject({ id: "sp_1", role: "member", canUpload: false, memberCount: 3 });
    expect(state.invites[0]!.uses).toBe(1);
    expect(state.members.find((m) => m.userId === "newcomer")).toMatchObject({ role: "member", status: "active" });
    expect(logs.join("\n")).not.toContain(code);
  });

  it("already a member: 200, and the use is not counted", async () => {
    const { code } = (await create({ maxUses: 1 })).body.invite;
    expect((await accept(code, "friend")).status).toBe(200);
    expect(state.invites[0]!.uses).toBe(0);
    expect((await accept(code, "owner")).status).toBe(200);
    expect(state.invites[0]!.uses).toBe(0);
  });

  it("a double click (two accepts at once) joins once and counts one use", async () => {
    const { code } = (await create({ maxUses: 1 })).body.invite;
    const both = await Promise.all([accept(code, "newcomer"), accept(code, "newcomer")]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(state.invites[0]!.uses).toBe(1);
    expect(state.members.filter((m) => m.userId === "newcomer")).toHaveLength(1);
  });

  it("the join and the use are one step: a use is counted only when the membership changed", async () => {
    const { code } = (await create({ maxUses: 2 })).body.invite;
    expect((await accept(code, "kicked")).status).toBe(403);
    expect((await accept(code, "friend")).status).toBe(200);
    expect(state.invites[0]!.uses).toBe(0); // neither spent one
    expect((await accept(code, "newcomer")).status).toBe(200);
    expect(state.invites[0]!.uses).toBe(1);
  });

  it("a removed member is refused with 403 and not let back in", async () => {
    const { code } = (await create()).body.invite;
    expect(await json(await accept(code, "kicked"))).toEqual({ status: 403, body: { error: "You were removed from this server" } });
    expect(state.members.find((m) => m.userId === "kicked")!.status).toBe("removed");
    expect(state.invites[0]!.uses).toBe(0);
  });

  it("someone who left may come back", async () => {
    state.members.find((m) => m.userId === "friend")!.status = "left";
    const { code } = (await create()).body.invite;
    expect((await accept(code, "friend")).status).toBe(200);
    expect(state.members.find((m) => m.userId === "friend")!.status).toBe("active");
  });

  it("max uses: the second newcomer is turned away", async () => {
    user("second");
    const { code } = (await create({ maxUses: 1 })).body.invite;
    expect((await accept(code, "newcomer")).status).toBe(200);
    expect(await json(await accept(code, "second"))).toEqual({ status: 404, body: { error: "This invite is invalid or has expired" } });
    expect(state.members.find((m) => m.userId === "second")).toBeUndefined();
  });

  it("expired or revoked: 404", async () => {
    const { code } = (await create()).body.invite;
    state.invites[0]!.expiresAt = "2020-01-01T00:00:00.000Z";
    expect((await accept(code, "newcomer")).status).toBe(404);
    state.invites[0]!.expiresAt = null;
    state.invites[0]!.revokedAt = "2026-12-01T00:00:00.000Z";
    expect((await accept(code, "newcomer")).status).toBe(404);
    expect(state.members.find((m) => m.userId === "newcomer")).toBeUndefined();
  });

  it("needs a session", async () => {
    const { code } = (await create()).body.invite;
    expect((await accept(code, null)).status).toBe(401);
  });
});
