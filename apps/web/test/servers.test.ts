import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { file, reset, server, state, user, vault } from "./fake-servers-db";

// Sharing S1, S3, S6: servers, members, leave and remove, the access rule on
// links and downloads, and the vault list. The database is the in-memory fake
// in fake-servers-db.ts; the SQL behind it is checked in servers-sql.test.ts.

vi.mock("@/lib/db", async () => (await import("./fake-servers-db")).fakeDb);

const serversRoute = await import("@/app/api/v2/servers/route");
const serverRoute = await import("@/app/api/v2/servers/[id]/route");
const membersRoute = await import("@/app/api/v2/servers/[id]/members/route");
const memberRoute = await import("@/app/api/v2/servers/[id]/members/[userId]/route");
const filesRoute = await import("@/app/api/v2/files/route");
const linksRoute = await import("@/app/api/v2/files/[fileId]/links/route");
const downloadRoute = await import("@/app/api/download/[fileId]/route");
const vaultRoute = await import("@/app/api/v2/vault/route");

const BASE = "https://discvault.example";
const req = (path: string, token: string, init?: { method?: string; body?: unknown }) =>
  new NextRequest(`${BASE}${path}`, {
    method: init?.method ?? "GET",
    headers: { authorization: `Bearer ${token}` },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
const p = <T extends Record<string, string>>(v: T) => ({ params: Promise.resolve(v) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });

beforeEach(() => {
  reset();
  for (const u of ["owner", "friend", "outsider", "kicked"]) user(u);
  server("sp_1", "111", "owner", ["friend", "kicked"]);
  state.members.find((m) => m.userId === "kicked")!.status = "removed";
  vault("owner", "111", "555");
  file("f_owner", "owner", "111", "555", "Movies");
  file("f_kicked", "kicked", "111", "777");
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const mid = url.split("/").pop();
    return Response.json({ attachments: [{ url: `https://cdn.example/${mid}`, filename: "x" }] });
  }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/v2/servers", () => {
  it("lists the caller's servers with their role, counts and whether they can upload", async () => {
    const { body } = await json(await serversRoute.GET(req("/api/v2/servers", "owner")));
    expect(body.servers).toEqual([
      { id: "sp_1", guildId: "111", name: "owner's server", role: "owner", canUpload: true, canUploadFromWeb: true, memberCount: 2, fileCount: 2, totalBytes: 2000 },
    ]);
    const friend = await json(await serversRoute.GET(req("/api/v2/servers", "friend")));
    expect(friend.body.servers[0]).toMatchObject({ role: "member", canUpload: false });
  });

  it("a removed member no longer has the server", async () => {
    expect((await json(await serversRoute.GET(req("/api/v2/servers", "kicked")))).body.servers).toEqual([]);
  });

  it("needs a session", async () => {
    expect((await serversRoute.GET(req("/api/v2/servers", "nobody"))).status).toBe(401);
  });
});

describe("PATCH /api/v2/servers/:id (rename)", () => {
  const rename = (token: string, name: unknown, id = "sp_1") =>
    serverRoute.PATCH(req(`/api/v2/servers/${id}`, token, { method: "PATCH", body: { name } }), p({ id }));

  it("the owner renames it; the name is trimmed", async () => {
    const { status, body } = await json(await rename("owner", "  Film club  "));
    expect(status).toBe(200);
    expect(body.server).toMatchObject({ id: "sp_1", name: "Film club", role: "owner" });
  });

  it("members get 403, removed members and outsiders too; an unknown server is 404", async () => {
    expect(await json(await rename("friend", "Mine now"))).toEqual({ status: 403, body: { error: "Only the server's owner can do that" } });
    expect(await json(await rename("kicked", "x"))).toEqual({ status: 403, body: { error: "You were removed from this server" } });
    expect(await json(await rename("outsider", "x"))).toEqual({ status: 403, body: { error: "You are not a member of this server" } });
    expect((await rename("owner", "x", "sp_nope")).status).toBe(404);
    expect(state.spaces[0]!.name).toBe("owner's server");
  });

  it("refuses an empty or too long name", async () => {
    for (const name of ["", "   ", "x".repeat(61), 42, "bad\u0007name"]) {
      expect((await rename("owner", name)).status, String(name)).toBe(400);
    }
    expect((await rename("owner", "x".repeat(60))).status).toBe(200);
  });
});

describe("members", () => {
  const list = (token: string) => membersRoute.GET(req("/api/v2/servers/sp_1/members", token), p({ id: "sp_1" }));
  const remove = (token: string, userId: string) =>
    memberRoute.DELETE(req(`/api/v2/servers/sp_1/members/${userId}`, token, { method: "DELETE" }), p({ id: "sp_1", userId }));

  it("any member sees the active members, owner first", async () => {
    const { status, body } = await json(await list("friend"));
    expect(status).toBe(200);
    expect(body.members.map((m: any) => [m.userId, m.role, m.canUpload])).toEqual([["owner", "owner", true], ["friend", "member", false]]);
    expect(Object.keys(body.members[0]).sort()).toEqual(["avatarUrl", "canUpload", "joinedAt", "name", "role", "userId"]);
  });

  it("outsiders and removed members can't look", async () => {
    expect((await list("outsider")).status).toBe(403);
    expect((await list("kicked")).status).toBe(403);
  });

  it("the owner removes a member: they lose the server and its files, but keep their own", async () => {
    file("f_friend", "friend", "111", "888");
    expect(await json(await remove("owner", "friend"))).toEqual({ status: 200, body: { ok: true } });
    expect(state.members.find((m) => m.userId === "friend")!.status).toBe("removed");
    expect((await json(await serversRoute.GET(req("/api/v2/servers", "friend")))).body.servers).toEqual([]);
    const files = (await json(await filesRoute.GET(req("/api/v2/files", "friend")))).body.files as any[];
    expect(files.map((f) => f.manifest.fileId)).toEqual(["f_friend"]);
    expect((await list("friend")).status).toBe(403);
  });

  it("members can't remove anyone (403)", async () => {
    expect((await remove("friend", "owner")).status).toBe(403);
    user("other");
    state.members.push({ spaceId: "sp_1", userId: "other", role: "member", status: "active", joinedAt: "x" });
    expect(await json(await remove("friend", "other"))).toEqual({ status: 403, body: { error: "Only the server's owner can do that" } });
    expect(state.members.find((m) => m.userId === "other")!.status).toBe("active");
  });

  it("the owner can't leave", async () => {
    expect(await json(await remove("owner", "owner"))).toEqual({ status: 403, body: { error: "The owner can't leave their own server" } });
  });

  it("a member leaves; their upload channel there is turned off, their files stay", async () => {
    vault("friend", "111", "888");
    file("f_friend", "friend", "111", "888");
    expect((await remove("friend", "friend")).status).toBe(200);
    expect(state.members.find((m) => m.userId === "friend")!.status).toBe("left");
    expect(state.vaults.find((v) => v.webhookId === "888")!.active).toBe(false);
    expect(state.files.find((f) => f.id === "f_friend")!.deleted).toBe(false);
  });

  it("removing someone who isn't a member is a 404", async () => {
    expect((await remove("owner", "outsider")).status).toBe(404);
    expect((await remove("owner", "kicked")).status).toBe(404);
  });
});

describe("the access rule (S1): links and downloads follow membership", () => {
  it("a member fetches links for another member's file", async () => {
    const res = await linksRoute.GET(req("/api/v2/files/f_owner/links", "friend"), p({ fileId: "f_owner" }));
    expect(res.status).toBe(200);
  });

  it("a removed member gets nothing for others' files, but still reaches their own", async () => {
    expect((await linksRoute.GET(req("/api/v2/files/f_owner/links", "kicked"), p({ fileId: "f_owner" }))).status).toBe(404);
    expect((await downloadRoute.GET(req("/api/download/f_owner?check=1", "kicked"), p({ fileId: "f_owner" }))).status).toBe(404);
    vault("kicked", "111", "777");
    expect((await linksRoute.GET(req("/api/v2/files/f_kicked/links", "kicked"), p({ fileId: "f_kicked" }))).status).toBe(200);
  });

  it("an outsider gets nothing", async () => {
    expect((await linksRoute.GET(req("/api/v2/files/f_owner/links", "outsider"), p({ fileId: "f_owner" }))).status).toBe(404);
  });

  it("a removed member's files stay listed for the others", async () => {
    const files = (await json(await filesRoute.GET(req("/api/v2/files", "friend")))).body.files as any[];
    expect(files.map((f) => f.manifest.fileId).sort()).toEqual(["f_kicked", "f_owner"]);
  });
});

describe("GET /api/v2/vault (S6)", () => {
  beforeEach(() => {
    server("sp_2", "222", "friend", ["owner"]);
    vault("owner", "222", "666", "2026-12-04T00:00:00.000Z");
  });

  it("one vault per guild, newest first, with its server; webhook links for the desktop app only", async () => {
    const { body } = await json(await vaultRoute.GET(req("/api/v2/vault", "owner:desktop")));
    expect(body.vault).toMatchObject({ guildId: "222", webhookId: "666", webhookUrl: "https://discord.com/api/webhooks/666/SECRET-666" });
    expect(body.vaults).toEqual([
      { guildId: "222", channelId: "c222", webhookId: "666", connectedAt: "2026-12-04T00:00:00.000Z", serverId: "sp_2",
        webhookUrl: "https://discord.com/api/webhooks/666/SECRET-666" },
      { guildId: "111", channelId: "c111", webhookId: "555", connectedAt: "2026-12-03T00:00:00.000Z", serverId: "sp_1",
        webhookUrl: "https://discord.com/api/webhooks/555/SECRET-555" },
    ]);
  });

  it("a browser session never gets a webhook link", async () => {
    for (const token of ["owner", "owner:web", "owner:cli"]) {
      const text = await (await vaultRoute.GET(req("/api/v2/vault", token))).text();
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain("webhookUrl");
      expect((JSON.parse(text) as { vaults: unknown[] }).vaults).toHaveLength(2);
    }
  });

  it("no vault: vault is null and vaults is empty", async () => {
    const { body } = await json(await vaultRoute.GET(req("/api/v2/vault", "outsider:desktop")));
    expect(body).toMatchObject({ vault: null, vaults: [] });
  });

  it("a guild the user was removed from is not offered", async () => {
    vault("kicked", "111", "777");
    const { body } = await json(await vaultRoute.GET(req("/api/v2/vault", "kicked:desktop")));
    expect(body).toMatchObject({ vault: null, vaults: [] });
  });
});
