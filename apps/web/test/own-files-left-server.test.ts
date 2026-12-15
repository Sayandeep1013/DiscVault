import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { file, reset, server, state, user, vault } from "./fake-servers-db";
import type { CatalogueFile, RailServer } from "@/lib/catalogue";

// Your own files in a server you left or were removed from: /api/v2/servers no
// longer lists that server, but the library still has the files (you uploaded
// them). The website shows them under "Other files", and download and delete
// still work there, through your own webhook token the server keeps.

const pending: Array<Promise<unknown>> = [];
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<unknown>) => { pending.push(fn()); },
}));
vi.mock("@/lib/db", async () => (await import("./fake-servers-db")).fakeDb);
vi.mock("@/lib/vault-sync", () => ({ syncServer: vi.fn(async () => ({})) }));

const serversRoute = await import("@/app/api/v2/servers/route");
const libraryRoute = await import("@/app/api/files/route");
const downloadRoute = await import("@/app/api/download/[fileId]/route");
const webDeleteRoute = await import("@/app/api/files/[fileId]/route");
const fileRoute = await import("@/app/api/v2/files/[fileId]/route");
const cat = await import("@/lib/catalogue");

const BASE = "https://discvault.example";
const req = (path: string, token: string, method = "GET") =>
  new NextRequest(`${BASE}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
const p = (fileId: string) => ({ params: Promise.resolve({ fileId }) });
const webCalls: Array<{ method: string; url: string }> = [];

/** What the website's library page loads: its rail servers and its files. */
async function library(token: string) {
  const servers = ((await (await serversRoute.GET(req("/api/v2/servers", token))).json()) as { servers: RailServer[] }).servers;
  const files = ((await (await libraryRoute.GET(req("/api/files", token))).json()) as { files: CatalogueFile[] }).files;
  return { servers, files };
}

beforeEach(() => {
  reset();
  pending.length = 0;
  webCalls.length = 0;
  for (const u of ["owner", "kicked", "leaver"]) user(u);
  server("sp_1", "111", "owner", ["kicked", "leaver"]);
  state.members.find((m) => m.userId === "kicked")!.status = "removed";
  state.members.find((m) => m.userId === "leaver")!.status = "left";
  vault("owner", "111", "555");
  vault("kicked", "111", "777");
  vault("leaver", "111", "888");
  state.vaults.find((v) => v.webhookId === "888")!.active = false; // leaving turned it off
  file("f_owner", "owner", "111", "555");
  file("f_kicked", "kicked", "111", "777", "Movies");
  file("f_left", "leaver", "111", "888");
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    webCalls.push({ method, url });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (!url.includes("/messages/")) return Response.json({ id: "x", name: "DiscVault", channel_id: "c111" });
    return Response.json({ attachments: [{ url: "https://cdn.example/x", filename: "x" }] });
  }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("your files in a server you left or were removed from", () => {
  it.each([["kicked", "f_kicked"], ["leaver", "f_left"]])("%s: the server is off the rail; their file is under Other files", async (who, fileId) => {
    const { servers, files } = await library(who);
    expect(servers).toEqual([]);
    expect(files.map((f) => [f.fileId, f._serverId])).toEqual([[fileId, "sp_1"]]); // still in that server
    const rail = cat.railServers(servers, files);
    expect(rail).toEqual([{ id: cat.OTHER_FILES, name: "Other files", role: "member", fileCount: 1 }]);
    expect(cat.filesOfServer(files, cat.OTHER_FILES, servers).map((f) => f.fileId)).toEqual([fileId]);
  });

  it("the server's owner still sees them in the server, not under Other files", async () => {
    const { servers, files } = await library("owner");
    expect(cat.railServers(servers, files).map((s) => s.id)).toEqual(["sp_1"]);
    expect(cat.filesOfServer(files, "sp_1", servers).map((f) => f.fileId).sort()).toEqual(["f_kicked", "f_left", "f_owner"]);
    expect(cat.filesOfServer(files, cat.OTHER_FILES, servers)).toEqual([]);
  });

  it("download works there, through the uploader's own webhook", async () => {
    for (const [who, fileId, hook] of [["kicked", "f_kicked", "777"], ["leaver", "f_left", "888"]] as const) {
      const res = await downloadRoute.GET(req(`/api/download/${fileId}?check=1`, who), p(fileId));
      expect(res.status, who).toBe(200);
      expect(webCalls.at(-1)!.url).toContain(`/webhooks/${hook}/SECRET-${hook}/`);
    }
  });

  it("delete works there too, on the website and from the app", async () => {
    const web = await webDeleteRoute.DELETE(req("/api/files/f_kicked", "kicked", "DELETE"), p("f_kicked"));
    expect(web.status).toBe(200);
    const app = await fileRoute.DELETE(req("/api/v2/files/f_left", "leaver:desktop", "DELETE"), p("f_left"));
    expect(await app.json()).toEqual({ ok: true, removedBy: "server" }); // its vault is off, so the server removes the pieces
    await Promise.all(pending);
    expect(state.files.filter((f) => f.deleted).map((f) => f.id).sort()).toEqual(["f_kicked", "f_left"]);
    const deletes = webCalls.filter((c) => c.method === "DELETE").map((c) => c.url);
    expect(deletes.some((u) => u.includes("/webhooks/777/SECRET-777/"))).toBe(true);
    expect(deletes.some((u) => u.includes("/webhooks/888/SECRET-888/"))).toBe(true);
  });

  it("still only your own: the owner's file stays out of reach", async () => {
    expect((await downloadRoute.GET(req("/api/download/f_owner?check=1", "kicked"), p("f_owner"))).status).toBe(404);
    expect((await webDeleteRoute.DELETE(req("/api/files/f_owner", "leaver", "DELETE"), p("f_owner"))).status).toBe(403);
  });
});
