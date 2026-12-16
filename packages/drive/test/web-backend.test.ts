import { describe, expect, it } from "vitest";
import type { ApiFile } from "../src/api";
import { DRIVE_IDS, FIXTURE_NOW, seriesFixture } from "../src/fake/fixture";
import type { DriveEvent } from "../src/types";
import { WebBackend } from "../src/web/WebBackend";
import { createMockApi } from "./mock-api";

const V = DRIVE_IDS.vault;

function setup(cacheMs = 0) {
  const api = createMockApi(seriesFixture(), () => FIXTURE_NOW);
  const backend = new WebBackend({ fetch: api.fetch, filesCacheMs: cacheMs });
  const events: DriveEvent[] = [];
  backend.subscribe((e) => events.push(e));
  return { api, backend, events };
}

describe("WebBackend", () => {
  it("sends the cookie and asks for fresh answers", async () => {
    let init: RequestInit | undefined;
    const backend = new WebBackend({
      fetch: (async (_u: string, i?: RequestInit) => {
        init = i;
        return new Response(JSON.stringify({ servers: [], files: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await backend.drives();
    expect(init?.credentials).toBe("include");
    expect(init?.cache).toBe("no-store");
  });

  it("returns null for me() when signed out, and the server's words on other calls", async () => {
    const { api, backend } = setup();
    api.signOut();
    expect(await backend.me()).toBeNull();
    await expect(backend.drives()).rejects.toMatchObject({ status: 401, message: "Not signed in" });
    expect(backend.signInUrl()).toBe("/login");
  });

  it("reuses one GET /api/v2/files for a burst of lists, and fetches again after a change", async () => {
    const { api, backend } = setup(60_000);
    await Promise.all([
      backend.list({ view: "folder", driveId: V, folderId: "fo_b1s1" }),
      backend.list({ view: "folder", driveId: V, folderId: "fo_b1s2" }),
      backend.folders(V),
    ]);
    const filesCalls = () => api.calls.filter((c) => c.path === "/api/v2/files").length;
    expect(filesCalls()).toBe(1);
    await backend.rename({ kind: "file", id: "vv_b1s1a1" }, "Renamed.mp4");
    const l = await backend.list({ view: "folder", driveId: V, folderId: "fo_b1s1" });
    expect(filesCalls()).toBe(2);
    expect(l.files.map((f) => f.name)).toContain("Renamed.mp4");
  });

  it("says Connecting… when the server can't be reached, and Connected once it answers", async () => {
    const { api, backend, events } = setup();
    api.dropNext("/api/v2/", 2);
    await expect(backend.drives()).rejects.toMatchObject({ status: 0, message: "Can't reach DiscVault" });
    expect(backend.connection()).toBe("connecting");
    api.dropNext("/api/health");
    expect(await backend.ping(1000)).toBe(false);
    expect(await backend.ping(1000)).toBe(true);
    expect(backend.connection()).toBe("connected");
    api.failNext("/api/v2/servers/", 503, { error: "Waking up" });
    await expect(backend.members(V)).rejects.toMatchObject({ status: 503, message: "Waking up" });
    expect(backend.connection()).toBe("connecting");
    expect(await backend.members(V)).toHaveLength(4);
    expect(backend.connection()).toBe("connected");
    expect(events.filter((e) => e.type === "connection").map((e) => (e as { state: string }).state)).toEqual([
      "connecting",
      "connected",
      "connecting",
      "connected",
    ]);
  });

  it("maps the API's file and folder shapes to the screens' DTOs", async () => {
    const { backend } = setup();
    const l = await backend.list({ view: "folder", driveId: V, folderId: "fo_b1s1" });
    const act = l.files.find((f) => f.id === "vv_b1s1a1");
    expect(act).toMatchObject({
      kind: "file",
      driveId: V,
      name: "Act 1.mp4",
      originalFilename: "Act 1.mp4",
      mimeType: "video/mp4",
      folderId: "fo_b1s1",
      folderPath: "The Series/Book 1/Session 1",
      uploader: { name: "Sayan" },
      canEdit: true,
    });
    expect(act?.sha256).toMatch(/^[0-9a-f]{64}$/);
    const series = (await backend.folders(V)).find((f) => f.id === "fo_series");
    expect(series).toMatchObject({ kind: "folder", name: "The Series", path: "The Series", parentId: null, starred: true, createdBy: { name: "Sayan" } });
  });

  it("collects files in no listed server under an 'Other files' drive", async () => {
    const file: ApiFile = {
      manifest: {
        version: 1,
        fileId: "vv_old0001",
        title: "Old.zip",
        originalFilename: "Old.zip",
        size: 10,
        mimeType: "application/zip",
        chunkSize: 9437184,
        totalChunks: 1,
        fileSha256: "0".repeat(64),
        createdAt: "2025-01-01T00:00:00Z",
        chunks: [],
      },
      postedBy: "bot",
      canDelete: true,
      addedAt: "2025-01-01T00:00:00Z",
      serverId: null,
      folder: "Misc",
      folderId: null,
      uploader: { id: "1", name: "Sayan" },
      webhookId: null,
      canEdit: true,
      starred: false,
    };
    const backend = new WebBackend({
      fetch: (async (u: string) =>
        new Response(JSON.stringify(u.includes("/servers") ? { servers: [] } : { files: [file] }), { status: 200 })) as unknown as typeof fetch,
    });
    const drives = await backend.drives();
    expect(drives).toEqual([expect.objectContaining({ id: "other", name: "Other files", fileCount: 1, canUpload: false })]);
    const l = await backend.list({ view: "folder", driveId: "other", folderId: null });
    expect(l.files.map((f) => f.name)).toEqual(["Old.zip"]);
  });

  it("downloads files through the server (asking first), never folders", async () => {
    const { api, backend } = setup();
    await backend.download([{ kind: "file", id: "vv_b1s1a3" }]);
    expect(api.calls.some((c) => c.path === "/api/download/vv_b1s1a3" && c.query.has("check"))).toBe(true);
    expect((await backend.list({ view: "recent" })).files[0]?.id).toBe("vv_b1s1a3");
    await expect(backend.download([{ kind: "folder", id: "fo_b1" }])).rejects.toMatchObject({ status: 400 });
  });

  it("sends bulk actions in batches of 500 (the server's cap) and adds up the results", async () => {
    const { api, backend } = setup();
    const live = api.store.files.filter((f) => !f.trashedAt).map((f) => ({ kind: "file" as const, id: f.id }));
    const missing = Array.from({ length: 620 - live.length }, (_, i) => ({ kind: "file" as const, id: `vv_nope${i}` }));
    const r = await backend.star([...live, ...missing], true);
    const posts = api.calls.filter((c) => c.path === "/api/v2/stars" && c.method === "POST");
    expect(posts.map((c) => ((c.body as { files: string[] }).files ?? []).length)).toEqual([500, 120]);
    expect(r.done).toBe(live.length);
    expect(r.refused).toHaveLength(missing.length);

    // Sayan owns his vault: every file there is his to delete.
    const vault = api.store.files.filter((f) => !f.trashedAt && f.driveId === V).map((f) => ({ kind: "file" as const, id: f.id }));
    const t = await backend.trash([...vault, ...missing.slice(0, 501 - vault.length)]);
    expect(t.done).toBe(vault.length);
    expect(t.done + t.refused.length).toBe(501);
    expect(api.calls.filter((c) => c.path === "/api/v2/trash" && c.method === "POST")).toHaveLength(2);
    expect((await backend.restore(vault)).done).toBe(vault.length);
  });

  it("emits 'changed' after a change, so screens refetch", async () => {
    const { backend, events } = setup();
    await backend.createFolder({ driveId: V, folderId: null }, "Fresh");
    expect(events).toContainEqual({ type: "changed", driveId: V });
  });
});
