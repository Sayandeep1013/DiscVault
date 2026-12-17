import { describe, expect, it, vi } from "vitest";
import { FakeBackend } from "../src/fake/FakeBackend";
import { DRIVE_IDS, FIXTURE_NOW, seriesFixture } from "../src/fake/fixture";
import { DriveError, type DriveEvent, type Transfer } from "../src/types";

const MiB = 1024 * 1024;
const V = DRIVE_IDS.vault;
const blob = { kind: "file" as const, file: new Blob([]) };

function watch(b: FakeBackend) {
  const events: DriveEvent[] = [];
  b.subscribe((e) => events.push(e));
  const transfers = () => events.filter((e): e is { type: "transfer"; transfer: Transfer } => e.type === "transfer").map((e) => e.transfer);
  return { events, transfers };
}

describe("FakeBackend", () => {
  it("is seeded with the series: 320 acts in 40 sessions", () => {
    const fx = seriesFixture();
    expect(fx.files.filter((f) => f.id.startsWith("vv_b"))).toHaveLength(320);
    expect(fx.folders.filter((f) => /^fo_b\ds\d$/.test(f.id))).toHaveLength(40);
    for (const f of fx.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    const film = fx.files.find((f) => f.id === "vv_wedding0");
    expect(film?.size).toBeGreaterThan(40 * 1024 * MiB);
    expect(film?.pieces).toBe(Math.ceil((film?.size ?? 0) / (9 * MiB)));
  });

  it("uploads: queued, running, done; the file appears in its folder (made if missing)", async () => {
    const b = new FakeBackend();
    const { events, transfers } = watch(b);
    const batch = await b.upload({ driveId: V, folderId: null }, [
      { name: "Clip.mp4", size: 30 * MiB, folder: "New/Deep", source: blob },
      { name: "Note.txt", size: 10, folder: "", source: blob },
    ]);
    await b.whenIdle();
    const one = transfers().filter((t) => t.id === `${batch}-1`);
    expect(one.map((t) => t.status).filter((s, i, all) => s !== all[i - 1])).toEqual(["queued", "running", "done"]);
    expect(one.at(-1)).toMatchObject({ pieces: 4, piecesDone: 4, bytesDone: 30 * MiB });
    expect(events.some((e) => e.type === "changed" && e.driveId === V)).toBe(true);
    const deep = (await b.folders(V)).find((f) => f.path === "New/Deep");
    expect(deep).toBeTruthy();
    const l = await b.list({ view: "folder", driveId: V, folderId: deep?.id ?? null });
    expect(l.files.map((f) => f.name)).toEqual(["Clip.mp4"]);
    expect(b.snapshot().transfers).toHaveLength(2);
  });

  it("refuses a file over the drive's limit, and a drive you can't upload into", async () => {
    const b = new FakeBackend();
    const { transfers } = watch(b);
    await b.upload({ driveId: DRIVE_IDS.family, folderId: null }, [{ name: "Big.mov", size: 150 * MiB, folder: "", source: blob }]);
    await b.upload({ driveId: DRIVE_IDS.film, folderId: null }, [{ name: "x", size: 1, folder: "", source: blob }]);
    await b.whenIdle();
    const failed = transfers().filter((t) => t.status === "failed");
    expect(failed).toHaveLength(2);
    expect(failed[0]?.error).toMatch(/100 MB/);
  });

  it("cancels a running upload, and Retry finishes it", async () => {
    const b = new FakeBackend({ uploadMsPerPiece: 5 });
    const { transfers } = watch(b);
    const batch = await b.upload({ driveId: V, folderId: null }, [{ name: "Long.mp4", size: 90 * MiB, folder: "", source: blob }]);
    const id = `${batch}-1`;
    await vi.waitFor(() => expect(transfers().some((t) => t.id === id && t.piecesDone >= 1)).toBe(true));
    await b.cancel(id);
    await b.whenIdle();
    expect(transfers().filter((t) => t.id === id).at(-1)?.status).toBe("cancelled");
    await b.retry(id);
    await vi.waitFor(() => expect(transfers().filter((t) => t.id === id).at(-1)?.status).toBe("done"), { timeout: 3000 });
  });

  it("an interrupted upload waits for Resume, then carries on from the pieces it had sent", async () => {
    const b = new FakeBackend();
    const { transfers } = watch(b);
    const t = b.interrupted({ driveId: V, folderId: null }, { name: "Film.mkv", size: 90 * MiB, folder: "", source: blob }, 4);
    expect(t).toMatchObject({ status: "paused", pieces: 10, piecesDone: 4 });
    await b.whenIdle();
    expect(transfers().filter((x) => x.id === t.id).at(-1)?.status).toBe("paused");
    await b.resume(t.id);
    await b.whenIdle();
    const seen = transfers().filter((x) => x.id === t.id);
    expect(seen.at(-1)).toMatchObject({ status: "done", piecesDone: 10 });
    // never back to nothing sent
    expect(seen.every((x) => x.piecesDone >= 4)).toBe(true);
    expect((await b.list({ view: "folder", driveId: V, folderId: null })).files.some((f) => f.name === "Film.mkv")).toBe(true);
  });

  it("downloads: Recent notes it, and a done transfer is reported", async () => {
    const b = new FakeBackend();
    const { transfers } = watch(b);
    await b.download([{ kind: "file", id: "vv_b2s1a1" }]);
    expect((await b.list({ view: "recent" })).files[0]?.id).toBe("vv_b2s1a1");
    expect(transfers().at(-1)).toMatchObject({ direction: "down", status: "done" });
  });

  it("wakes up: Connecting… until the server answers, and calls wait for it", async () => {
    const b = new FakeBackend({ wakeAfterMs: 60 });
    const { events } = watch(b);
    expect(b.connection()).toBe("connecting");
    expect(await b.ping(5)).toBe(false);
    const drives = b.drives();
    expect(await b.ping(2000)).toBe(true);
    expect(b.connection()).toBe("connected");
    expect((await drives).length).toBe(3);
    expect(events).toContainEqual({ type: "connection", state: "connected" });
  });

  it("goes offline on request, and fails a call once with failNext", async () => {
    const b = new FakeBackend();
    b.failNext("drives", new DriveError("Discord is busy", 503));
    await expect(b.drives()).rejects.toMatchObject({ message: "Discord is busy", status: 503 });
    expect(await b.drives()).toHaveLength(3);
    b.setConnection("offline");
    await expect(b.drives()).rejects.toMatchObject({ status: 0 });
    expect(await b.ping(10)).toBe(false);
  });

  it("starts empty for the first run", async () => {
    const b = new FakeBackend({ fixture: "empty" });
    expect(await b.drives()).toEqual([]);
    expect(await b.me()).toMatchObject({ hasVault: false, hasDrives: false });
  });

  it("adds latency to every call when asked", async () => {
    const b = new FakeBackend({ latencyMs: 30 });
    const t = Date.now();
    await b.drives();
    expect(Date.now() - t).toBeGreaterThanOrEqual(25);
  });

  it("restores a folder under a new name when the old one was taken meanwhile", async () => {
    const b = new FakeBackend();
    await b.createFolder({ driveId: V, folderId: null }, "temp");
    await b.restore([{ kind: "folder", id: "fo_temp" }]);
    const top = await b.list({ view: "folder", driveId: V, folderId: null });
    expect(top.folders.map((f) => f.name)).toEqual(expect.arrayContaining(["temp", "Temp (2)"]));
    const temp = top.folders.find((f) => f.id === "fo_temp");
    expect(temp?.stats?.files).toBe(1);
  });
});

describe("FakeBackend.openFile", () => {
  it("stops when its signal is aborted", async () => {
    const b = new FakeBackend({ now: FIXTURE_NOW });
    const ctl = new AbortController();
    const { stream } = await b.openFile({ kind: "file", id: "vv_b1s1a1" }, ctl.signal);
    const reader = stream.getReader();
    expect((await reader.read()).done).toBe(false);
    ctl.abort();
    await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("refuses a folder", async () => {
    const b = new FakeBackend({ now: FIXTURE_NOW });
    await expect(b.openFile({ kind: "folder", id: "fo_b1" })).rejects.toMatchObject({ status: 404 });
  });
});
