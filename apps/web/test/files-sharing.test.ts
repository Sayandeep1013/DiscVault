import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { file, reset, server, state, user, vault } from "./fake-servers-db";

// Sharing S5: files in servers. GET /files carries serverId, folder, uploader,
// webhookId and canEdit; POST takes guildId and folder; PATCH renames and moves;
// the server's owner may delete anyone's file (through the uploader's webhook).

const pending: Array<Promise<unknown>> = [];
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<unknown>) => { pending.push(fn()); },
}));
vi.mock("@/lib/db", async () => (await import("./fake-servers-db")).fakeDb);

const filesRoute = await import("@/app/api/v2/files/route");
const fileRoute = await import("@/app/api/v2/files/[fileId]/route");
const webDeleteRoute = await import("@/app/api/files/[fileId]/route");

const G = "1506970008591532052"; // the fixture's guild and channel
const C = "1582013701974794354";
const fixture = () =>
  JSON.parse(readFileSync(fileURLToPath(new URL("../../../packages/core/fixtures/manifests/with-attachment-ids.json", import.meta.url)), "utf-8"));

const BASE = "https://discvault.example";
const req = (path: string, token: string, init?: { method?: string; body?: unknown }) =>
  new NextRequest(`${BASE}${path}`, {
    method: init?.method ?? "GET",
    headers: { authorization: `Bearer ${token}` },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
const p = (fileId: string) => ({ params: Promise.resolve({ fileId }) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });
const webCalls: Array<{ method: string; url: string }> = [];
const logs: string[] = [];

beforeEach(() => {
  reset();
  pending.length = 0;
  webCalls.length = 0;
  logs.length = 0;
  for (const u of ["owner", "friend", "outsider", "kicked"]) user(u);
  server("sp_1", G, "owner", ["friend", "kicked"]);
  state.members.find((m) => m.userId === "kicked")!.status = "removed";
  server("sp_2", "222", "friend", ["owner"]);
  vault("owner", G, "555", "2026-12-03T00:00:00.000Z");
  state.vaults[0]!.channelId = C;
  vault("owner", "222", "666", "2026-12-04T00:00:00.000Z");
  vault("friend", G, "888");
  file("f_owner", "owner", G, "555", "Movies");
  file("f_friend", "friend", G, "888", "Movies/2024");
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    webCalls.push({ method, url });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (!url.includes("/messages/")) return Response.json({ id: "x", name: "DiscVault", channel_id: C });
    return Response.json({ attachments: [{ url: "https://cdn.example/x", filename: "x" }] });
  }));
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/v2/files", () => {
  it("adds serverId, folder, uploader, webhookId and canEdit; this-vault means any active vault of yours", async () => {
    file("f_222", "owner", "222", "666");
    const { body } = await json(await filesRoute.GET(req("/api/v2/files", "owner")));
    const byId = Object.fromEntries((body.files as any[]).map((f) => [f.manifest.fileId, f]));
    expect(byId.f_owner).toMatchObject({
      serverId: "sp_1", folder: "Movies", uploader: { id: "owner", name: "owner" }, webhookId: "555",
      postedBy: "this-vault", canEdit: true, canDelete: true,
    });
    expect(byId.f_222).toMatchObject({ serverId: "sp_2", postedBy: "this-vault", canEdit: true });
    // the server's owner may change a member's file; it was posted by someone else's webhook
    expect(byId.f_friend).toMatchObject({ folder: "Movies/2024", uploader: { id: "friend", name: "friend" }, postedBy: "old-vault", canEdit: true, canDelete: true });
  });

  it("a member may change only their own files", async () => {
    const { body } = await json(await filesRoute.GET(req("/api/v2/files", "friend")));
    const byId = Object.fromEntries((body.files as any[]).map((f) => [f.manifest.fileId, f]));
    expect([byId.f_owner.canEdit, byId.f_owner.canDelete]).toEqual([false, false]);
    expect([byId.f_friend.canEdit, byId.f_friend.postedBy]).toEqual([true, "this-vault"]);
  });
});

describe("POST /api/v2/files", () => {
  const post = (body: Record<string, unknown>, token = "owner") =>
    filesRoute.POST(req("/api/v2/files", token, { method: "POST", body: { manifest: fixture(), ...body } }));

  it("uses the vault in the named guild and stores the folder, cleaned", async () => {
    const res = await post({ guildId: G, folder: "  Movies//2024/ " });
    expect(res.status).toBe(200);
    expect(state.saved[0]!.meta).toEqual({
      ownerId: "owner", guildId: G, channelId: C, webhookId: "555", manifestMessageId: null, folder: "Movies/2024",
    });
  });

  it("without a guildId, the newest vault is used (here another guild, so the pieces don't match)", async () => {
    expect((await post({})).status).toBe(400);
    state.vaults.find((v) => v.webhookId === "666")!.active = false;
    expect((await post({})).status).toBe(200);
    expect(state.saved[0]!.meta.folder).toBe("");
  });

  it("refuses a bad folder or guildId", async () => {
    for (const body of [{ folder: "a/../b" }, { folder: "x".repeat(65) }, { folder: 7 }, { guildId: "abc" }, { guildId: 5 }]) {
      expect((await post({ guildId: G, ...body })).status, JSON.stringify(body)).toBe(400);
    }
    expect(state.saved).toHaveLength(0);
  });

  it("no vault in the named guild: 409", async () => {
    expect(await json(await post({ guildId: "999" }))).toEqual({ status: 409, body: { error: "No vault channel connected in that server" } });
  });

  it("removed from that server: 403, even with a vault there", async () => {
    vault("kicked", G, "777");
    state.vaults.at(-1)!.channelId = C;
    expect(await json(await post({ guildId: G }, "kicked"))).toEqual({ status: 403, body: { error: "You were removed from this server" } });
    expect(state.saved).toHaveLength(0);
  });
});

describe("PATCH /api/v2/files/:id", () => {
  const patch = (fileId: string, body: unknown, token: string) =>
    fileRoute.PATCH(req(`/api/v2/files/${fileId}`, token, { method: "PATCH", body }), p(fileId));

  it("the uploader renames and moves their file", async () => {
    expect(await json(await patch("f_friend", { title: "  Holiday  ", folder: "/Trips/2026/" }, "friend"))).toEqual({ status: 200, body: { ok: true } });
    expect(state.files.find((f) => f.id === "f_friend")).toMatchObject({ title: "Holiday", folder: "Trips/2026" });
  });

  it("the server's owner moves a member's file; back to the top level with ''", async () => {
    expect((await patch("f_friend", { folder: "" }, "owner")).status).toBe(200);
    expect(state.files.find((f) => f.id === "f_friend")!.folder).toBe("");
  });

  it("another member gets 403, an outsider 404, and nothing changes", async () => {
    expect(await json(await patch("f_owner", { title: "Mine" }, "friend"))).toEqual({
      status: 403, body: { error: "Only the person who uploaded this file or the server's owner can do that." },
    });
    expect((await patch("f_owner", { title: "Mine" }, "outsider")).status).toBe(404);
    expect((await patch("f_owner", { title: "Mine" }, "kicked")).status).toBe(404);
    expect(state.files.find((f) => f.id === "f_owner")!.title).toBe("f_owner");
  });

  it("checks what it's given", async () => {
    for (const body of [{}, { title: "" }, { title: "x".repeat(301) }, { folder: ".." }, { folder: null }, { title: 3 }]) {
      expect((await patch("f_owner", body, "owner")).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("a deleted or unknown file is 404", async () => {
    state.files.find((f) => f.id === "f_owner")!.deleted = true;
    expect((await patch("f_owner", { title: "x" }, "owner")).status).toBe(404);
    expect((await patch("nope", { title: "x" }, "owner")).status).toBe(404);
  });
});

describe("DELETE: the server's owner may delete anyone's file", () => {
  it("v2: through the uploader's webhook, by the server", async () => {
    const res = await fileRoute.DELETE(req("/api/v2/files/f_friend", "owner", { method: "DELETE" }), p("f_friend"));
    expect(await res.json()).toEqual({ ok: true, removedBy: "server" });
    await Promise.all(pending);
    expect(state.files.find((f) => f.id === "f_friend")!.deleted).toBe(true);
    expect(webCalls.length).toBeGreaterThan(1);
    for (const c of webCalls) expect(c.url).toContain("/webhooks/888/SECRET-888");
    expect(logs.join("\n")).not.toContain("SECRET-888");
  });

  it("website: the same", async () => {
    const res = await webDeleteRoute.DELETE(req("/api/files/f_friend", "owner", { method: "DELETE" }), p("f_friend"));
    expect(res.status).toBe(200);
    await Promise.all(pending);
    expect(state.files.find((f) => f.id === "f_friend")!.deleted).toBe(true);
  });

  it("a member can't delete the owner's file", async () => {
    const res = await fileRoute.DELETE(req("/api/v2/files/f_owner", "friend", { method: "DELETE" }), p("f_owner"));
    expect(await json(res)).toEqual({ status: 403, body: { error: "Only the person who uploaded this file or the server's owner can do that." } });
    expect(state.files.find((f) => f.id === "f_owner")!.deleted).toBe(false);
  });

  it("the uploader deleting a file of their own current vault: the app removes the pieces, as before", async () => {
    state.vaults.find((v) => v.webhookId === "666")!.active = false;
    const res = await fileRoute.DELETE(req("/api/v2/files/f_owner", "owner", { method: "DELETE" }), p("f_owner"));
    expect(await res.json()).toMatchObject({ ok: true, removedBy: "app" });
  });
});
