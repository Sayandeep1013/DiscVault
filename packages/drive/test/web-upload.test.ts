import { describe, expect, it, vi } from "vitest";
import { DRIVE_IDS, FIXTURE_NOW, seriesFixture } from "../src/fake/fixture";
import type { DriveEvent, Transfer, UploadItem } from "../src/types";
import { WebBackend } from "../src/web/WebBackend";
import { createMockApi } from "./mock-api";

const MiB = 1024 * 1024;
const V = DRIVE_IDS.vault;

function setup(wrap?: (f: typeof fetch) => typeof fetch) {
  const api = createMockApi(seriesFixture(), () => FIXTURE_NOW);
  const backend = new WebBackend({ fetch: wrap ? wrap(api.fetch) : api.fetch, filesCacheMs: 0, retryDelayMs: () => 1 });
  const events: DriveEvent[] = [];
  backend.subscribe((e) => events.push(e));
  const transfers = () => events.filter((e): e is { type: "transfer"; transfer: Transfer } => e.type === "transfer").map((e) => e.transfer);
  const last = (id: string) => transfers().filter((t) => t.id === id).at(-1);
  return { api, backend, events, transfers, last };
}

const item = (name: string, bytes: number, folder = "", size = bytes): UploadItem => ({
  name,
  size,
  folder,
  source: { kind: "file", file: new Blob([new Uint8Array(bytes)]) },
});

describe("WebBackend.upload", () => {
  it("cuts a file into 9 MB pieces, sends each with its headers, then finalizes into the folder", async () => {
    const { api, backend, transfers, last, events } = setup();
    const batch = await backend.upload({ driveId: V, folderId: null }, [item("Act 9.mp4", 20 * MiB, "The Series/Extras")]);
    const id = `${batch}-1`;
    await vi.waitFor(() => expect(last(id)?.status).toBe("done"));

    const fin = api.finalized[0] as { fileId: string; folder: string; guildId: string; size: number; chunks: Array<{ index: number; chunkSha256: string }> };
    expect(fin).toMatchObject({ folder: "The Series/Extras", guildId: "200000000000000001", size: 20 * MiB, filename: "Act 9.mp4", title: "Act 9.mp4" });
    expect(fin.fileId).toMatch(/^vv_[A-Za-z0-9]{7}$/);
    expect(fin.chunks.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(fin.chunks[0]?.chunkSha256).toMatch(/^[0-9a-f]{64}$/);

    const pieces = api.chunks.get(fin.fileId) ?? [];
    expect(pieces).toHaveLength(Math.ceil((20 * MiB) / (9 * MiB)));
    expect(pieces.map((p) => p.size).sort((a, b) => b - a)).toEqual([9 * MiB, 9 * MiB, 2 * MiB]);
    for (const p of pieces) {
      expect(p.headers).toMatchObject({ "x-guild-id": "200000000000000001", "x-file-id": fin.fileId, "x-file-size": String(20 * MiB), "x-filename": "Act%209.mp4" });
    }

    const seen = transfers().filter((t) => t.id === id);
    expect(seen[0]?.status).toBe("queued");
    expect(seen.map((t) => t.piecesDone)).toEqual(expect.arrayContaining([1, 2, 3]));
    expect(last(id)).toMatchObject({ status: "done", fileId: fin.fileId, pieces: 3, piecesDone: 3, bytesDone: 20 * MiB, folder: "The Series/Extras" });
    expect(events.some((e) => e.type === "changed" && e.driveId === V)).toBe(true);

    const extras = (await backend.folders(V)).find((f) => f.path === "The Series/Extras");
    const listed = await backend.list({ view: "folder", driveId: V, folderId: extras?.id ?? "?" });
    expect(listed.files.map((f) => f.name)).toEqual(["Act 9.mp4"]);
  });

  it("refuses a file over the drive's web limit without sending anything", async () => {
    const { api, backend, last } = setup();
    const batch = await backend.upload({ driveId: DRIVE_IDS.family, folderId: null }, [item("Big.mov", 0, "", 150 * MiB)]);
    await vi.waitFor(() => expect(last(`${batch}-1`)?.status).toBe("failed"));
    expect(last(`${batch}-1`)?.error).toMatch(/100 MB/);
    expect(api.calls.some((c) => c.path.startsWith("/api/upload"))).toBe(false);
  });

  it("fails a queued file whose drive is gone, and never uploads without a guild", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held = false;
    const { api, backend, last } = setup((f) =>
      (async (u: string | URL | Request, i?: RequestInit) => {
        if (!held && String(u).includes("/api/upload")) {
          held = true;
          await gate;
        }
        return f(u, i);
      }) as typeof fetch
    );
    const P = DRIVE_IDS.family;
    const batch = await backend.upload({ driveId: P, folderId: null }, [item("One.jpg", 10), item("Two.jpg", 10)]);
    await vi.waitFor(() => expect(last(`${batch}-1`)?.status).toBe("running"));
    // You leave the drive while the first file is going up; the screens refresh the drives list.
    await backend.removeMember(P, "100000000000000001");
    await backend.drives();
    release();
    await vi.waitFor(() => expect(last(`${batch}-2`)?.status).toBe("failed"));
    expect(last(`${batch}-2`)?.error).toMatch(/not in this drive/);
    const uploads = api.calls.filter((c) => c.path.startsWith("/api/upload"));
    expect(uploads.every((c) => c.headers["x-guild-id"] || (c.body as { guildId?: string } | null)?.guildId)).toBe(true);
    expect(api.finalized.some((x) => x.filename === "Two.jpg")).toBe(false);
  });

  it("refuses a drive it can't upload into", async () => {
    const { backend, last } = setup();
    const batch = await backend.upload({ driveId: DRIVE_IDS.film, folderId: null }, [item("x.bin", 10)]);
    await vi.waitFor(() => expect(last(`${batch}-1`)?.status).toBe("failed"));
  });

  it("sends a piece again after a 503, but not after a 400; Retry starts a failed one again", async () => {
    const { api, backend, last } = setup();
    api.failNext("/api/upload/chunk", 503, { error: "Discord is busy" });
    const b1 = await backend.upload({ driveId: V, folderId: null }, [item("a.bin", MiB)]);
    await vi.waitFor(() => expect(last(`${b1}-1`)?.status).toBe("done"));
    expect(api.calls.filter((c) => c.path === "/api/upload/chunk")).toHaveLength(2);

    api.failNext("/api/upload/chunk", 400, { error: "That piece is wrong" });
    const b2 = await backend.upload({ driveId: V, folderId: null }, [item("b.bin", MiB)]);
    await vi.waitFor(() => expect(last(`${b2}-1`)?.status).toBe("failed"));
    expect(last(`${b2}-1`)?.error).toBe("That piece is wrong");
    await backend.retry(`${b2}-1`);
    await vi.waitFor(() => expect(last(`${b2}-1`)?.status).toBe("done"));
  });

  it("retries after the network drops", async () => {
    const { api, backend, last } = setup();
    api.dropNext("/api/upload/chunk", 2);
    const b = await backend.upload({ driveId: V, folderId: null }, [item("c.bin", MiB)]);
    await vi.waitFor(() => expect(last(`${b}-1`)?.status).toBe("done"));
  });

  it("cancels a queued file and a running one", async () => {
    const held: Array<() => void> = [];
    const { backend, last } = setup((f) => (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/upload/chunk")) return f(input, init);
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        held.push(() => resolve(f(input, init)));
      });
    });
    const b = await backend.upload({ driveId: V, folderId: null }, [item("one.bin", MiB), item("two.bin", MiB)]);
    await vi.waitFor(() => expect(last(`${b}-1`)?.status).toBe("running"));
    await backend.cancel(`${b}-2`);
    expect(last(`${b}-2`)?.status).toBe("cancelled");
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    await backend.cancel(`${b}-1`);
    await vi.waitFor(() => expect(last(`${b}-1`)?.status).toBe("cancelled"));
  });

  it("can't upload a path on disk from the browser", async () => {
    const { backend, last } = setup();
    const b = await backend.upload({ driveId: V, folderId: null }, [{ name: "x", size: 1, folder: "", source: { kind: "path", path: "C:/x" } }]);
    await vi.waitFor(() => expect(last(`${b}-1`)?.status).toBe("failed"));
    expect(last(`${b}-1`)?.error).toMatch(/desktop app/);
  });
});
