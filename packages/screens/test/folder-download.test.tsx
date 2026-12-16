import * as web from "node:stream/web";
import { DriveError, FakeBackend, type FileStream, FIXTURE_NOW, fakeContent, type ItemRef } from "@discvault/drive";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DirHandle,
  type DownloadPlan,
  downloadTree,
  type FileHandle,
  freeName,
  planFolderDownload,
  refusedName,
  type TreeProgress,
  uniqueIn,
  windowsSafeName,
  withRoot,
} from "../src/lib/folder-download";
import { findList, renderDrive, V } from "./helpers";

// jsdom has no web streams of its own; Node's are the same API.
for (const k of ["ReadableStream", "WritableStream", "TransformStream"] as const) {
  const g = globalThis as Record<string, unknown>;
  if (typeof g[k] !== "function") g[k] = web[k];
}

/* ------------------------------------------------- an in-memory folder on disk */

class MemFile implements FileHandle {
  /** What's on disk: empty from the moment it's made, the bytes once a write is closed. */
  data: Uint8Array = new Uint8Array(0);
  writes = 0;
  /** Make createWritable fail (a locked or read-only file). */
  refuse?: string;
  constructor(data?: Uint8Array) {
    if (data) this.data = data;
  }
  async createWritable(): Promise<WritableStream<Uint8Array>> {
    if (this.refuse) throw new DOMException(this.refuse, "NoModificationAllowedError");
    const parts: Uint8Array[] = [];
    this.writes++;
    return new WritableStream<Uint8Array>({
      write: (c) => {
        parts.push(c);
      },
      close: () => {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const p of parts) {
          out.set(p, at);
          at += p.length;
        }
        this.data = out;
      },
    });
  }
}

class MemDir implements DirHandle {
  dirs = new Map<string, MemDir>();
  files = new Map<string, MemFile>();
  /** Folders this handle can't make (a name the disk refuses). */
  refuse = new Set<string>();
  /** Every file handle given out, to reach one before it's written. */
  made: MemFile[] = [];
  /** Make the next new file's createWritable fail with this. */
  failNextWritable?: string;
  constructor(readonly name = "Downloads") {}
  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<MemDir> {
    if (this.files.has(name)) throw new DOMException(`${name} is a file`, "TypeMismatchError");
    let d = this.dirs.get(name);
    if (!d) {
      if (this.refuse.has(name)) throw new DOMException(`Can't make ${name}`, "InvalidModificationError");
      if (!opts?.create) throw new DOMException(`${name} isn't there`, "NotFoundError");
      d = new MemDir(name);
      this.dirs.set(name, d);
    }
    return d;
  }
  async getFileHandle(name: string, opts?: { create?: boolean }): Promise<MemFile> {
    if (this.dirs.has(name)) throw new DOMException(`${name} is a folder`, "TypeMismatchError");
    let f = this.files.get(name);
    if (!f) {
      if (!opts?.create) throw new DOMException(`${name} isn't there`, "NotFoundError");
      f = new MemFile();
      if (this.failNextWritable) {
        f.refuse = this.failNextWritable;
        this.failNextWritable = undefined;
      }
      this.files.set(name, f);
      this.made.push(f);
    }
    return f;
  }
  /** Puts the person's own file there first (path below this folder). */
  seed(path: string, text = "mine"): MemFile {
    const segs = path.split("/");
    let d: MemDir = this;
    for (const s of segs.slice(0, -1)) {
      let n = d.dirs.get(s);
      if (!n) {
        n = new MemDir(s);
        d.dirs.set(s, n);
      }
      d = n;
    }
    const f = new MemFile(new TextEncoder().encode(text));
    d.files.set(segs[segs.length - 1] as string, f);
    return f;
  }
  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name) && !this.dirs.delete(name)) throw new DOMException(`${name} isn't there`, "NotFoundError");
  }
  /** Every path below, folders ending in "/". */
  paths(prefix = ""): string[] {
    const out: string[] = [];
    for (const [n, d] of this.dirs) out.push(`${prefix}${n}/`, ...d.paths(`${prefix}${n}/`));
    for (const n of this.files.keys()) out.push(`${prefix}${n}`);
    return out.sort();
  }
  at(path: string): MemFile | undefined {
    const segs = path.split("/");
    let d: MemDir | undefined = this;
    for (const s of segs.slice(0, -1)) d = d?.dirs.get(s);
    return d?.files.get(segs[segs.length - 1] as string);
  }
}

const backend = () => new FakeBackend({ now: FIXTURE_NOW });
const series = async (b: FakeBackend) => (await b.folders(V)).find((f) => f.id === "fo_series") as NonNullable<Awaited<ReturnType<FakeBackend["folders"]>>[number]>;

/** Every file in Sayan's vault by id. */
async function filesById(b: FakeBackend) {
  return new Map((await b.filesIn({ driveId: V, folderId: null })).map((f) => [f.id, f]));
}

/** Streams a fake file's bytes at once, in 1 KB chunks. */
function quick(b: FakeBackend) {
  const all = filesById(b);
  return async (ref: ItemRef): Promise<FileStream> => {
    const f = (await all).get(ref.id);
    if (!f) throw new DriveError("File not found", 404);
    const bytes = fakeContent(f);
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        for (let i = 0; i < bytes.length; i += 1024) c.enqueue(bytes.slice(i, i + 1024));
        c.close();
      },
    });
    return { stream, size: bytes.length };
  };
}

/* ------------------------------------------------------------------ names */

describe("windowsSafeName", () => {
  it.each([
    ["Act 1.mp4", "Act 1.mp4"],
    ["CON", "CON_"],
    ["con.txt", "con_.txt"],
    ["LPT9.log", "LPT9_.log"],
    ["aux.tar.gz", "aux_.tar.gz"],
    ["COM¹", "COM¹_"],
    ["lpt³.txt", "lpt³_.txt"],
    ["nul .txt", "nul_.txt"],
    ["CONSOLE.txt", "CONSOLE.txt"],
    ["COM10", "COM10"],
    ["name.", "name"],
    ["name  ", "name"],
    ["name. . ", "name"],
    ["a<b>c:d", "a_b_c_d"],
    ['say "hi"?', "say _hi__"],
    ["back\\slash/and|pipe*", "back_slash_and_pipe_"],
    ["\u0001x", "_x"],
    ["tab\there", "tab_here"],
    ["", "_"],
    ["...", "_"],
    ["   ", "_"],
    [".hidden", ".hidden"],
    ["clock$", "clock$_"],
    ["CONIN$.txt", "CONIN$_.txt"],
    ["conout$", "conout$_"],
  ])("%j → %j", (name, safe) => {
    expect(windowsSafeName(name)).toBe(safe);
  });

  it("cuts a long name to 255 characters and keeps its extension", () => {
    const long = `${"a".repeat(300)}.mp4`;
    const safe = windowsSafeName(long);
    expect(safe).toHaveLength(255);
    expect(safe.endsWith("a.mp4")).toBe(true);
    expect(windowsSafeName("b".repeat(300))).toBe("b".repeat(255));
    // Never half an emoji.
    const emoji = windowsSafeName(`${"c".repeat(250)}😀😀😀.mp4`);
    expect(emoji.length).toBeLessThanOrEqual(255);
    expect(emoji).toMatch(/c+(😀)*\.mp4$/u);
  });

  it("gives clashing names (ignoring case, after cleaning) a number", () => {
    const taken = new Set<string>();
    expect(uniqueIn(taken, "Act 1.mp4")).toBe("Act 1.mp4");
    expect(uniqueIn(taken, "act 1.MP4")).toBe("act 1 (2).MP4");
    expect(uniqueIn(taken, "ACT 1.mp4")).toBe("ACT 1 (3).mp4");
    expect(uniqueIn(taken, windowsSafeName("a:b"))).toBe("a_b");
    expect(uniqueIn(taken, windowsSafeName("a_b"))).toBe("a_b (2)");
    expect(uniqueIn(taken, windowsSafeName("Notes."))).toBe("Notes");
    expect(uniqueIn(taken, windowsSafeName("notes"))).toBe("notes (2)");
  });
});

/* ------------------------------------------------------------------ plan */

describe("names Chromium refuses", () => {
  it.each([
    ["desktop.ini", true],
    ["Thumbs.db", true],
    ["Movie.lnk", true],
    ["site.URL", true],
    ["explorer.scf", true],
    ["Control.{21EC2020-3AEA-1069-A2DD-08002B30309D}", true],
    ["desktop.ini.txt", false],
    ["lnk", false],
    ["Act 1.mp4", false],
  ])("%s → refused: %s", (name, refused) => {
    expect(refusedName(name) !== null).toBe(refused);
  });

  it("numbers a clash and still fits 255 characters", () => {
    const long = `${"a".repeat(251)}.mp4`;
    const taken = new Set([long.toLowerCase()]);
    const next = uniqueIn(taken, long);
    expect(next).toHaveLength(255);
    expect(next.endsWith("a (2).mp4")).toBe(true);
  });
});

describe("planFolderDownload", () => {
  it("leaves out files the browser won't save, and says why", async () => {
    const b = backend();
    await b.rename({ kind: "file", id: "vv_b1s1a1" }, "desktop.ini");
    await b.rename({ kind: "file", id: "vv_b1s1a2" }, "Trailer.lnk");
    const plan = await planFolderDownload(b, await series(b));
    expect(plan.files).toHaveLength(318);
    expect(plan.skipped.map((x) => x.from).sort()).toEqual(["Book 1/Session 1/Trailer.lnk", "Book 1/Session 1/desktop.ini"]);
    expect(plan.skipped.find((x) => x.from.endsWith(".lnk"))?.reason).toMatch(/shortcut/);
  });

  it("walks The Series into folders and files, parents first", async () => {
    const b = backend();
    const plan = await planFolderDownload(b, await series(b));
    expect(plan.root).toBe("The Series");
    expect(plan.folders).toBe(45);
    expect(plan.dirs[0]).toEqual(["The Series"]);
    expect(plan.dirs).toContainEqual(["The Series", "Book 5", "Session 8"]);
    expect(plan.files).toHaveLength(320);
    expect(plan.files[0]).toMatchObject({ name: "Act 1.mp4", dir: ["The Series", "Book 1", "Session 1"], from: "Book 1/Session 1/Act 1.mp4" });
    expect(plan.bytes).toBe(plan.files.reduce((n, f) => n + f.size, 0));
    expect(plan.renamed).toBe(0);
  });

  it("makes names safe and unique, and still works without filesIn", async () => {
    const b = backend();
    await b.rename({ kind: "folder", id: "fo_b1" }, "Book 1: Pilot");
    await b.rename({ kind: "file", id: "vv_b2s1a1" }, "CON.mp4");
    await b.rename({ kind: "file", id: "vv_b2s1a2" }, "con.MP4");
    const bare = Object.assign(Object.create(b) as FakeBackend, { filesIn: undefined });
    const plan = await planFolderDownload(bare, await series(b));
    expect(plan.dirs).toContainEqual(["The Series", "Book 1_ Pilot", "Session 3"]);
    const names = plan.files.filter((f) => f.dir.join("/") === "The Series/Book 2/Session 1").map((f) => f.name);
    // Which of the two comes first depends on sorting; one keeps the name, the other gets " (2)".
    expect(names.map((n) => n.toLowerCase())).toEqual(expect.arrayContaining(["con_.mp4", "con_ (2).mp4"]));
    expect(plan.renamed).toBe(3);
    expect(plan.files).toHaveLength(320);
  });

  it("says why when the folder isn't there any more", async () => {
    const b = backend();
    const gone = { ...(await series(b)), id: "fo_gone" };
    await expect(planFolderDownload(b, gone)).rejects.toBeInstanceOf(DriveError);
  });
});

/* ------------------------------------------------------------------ writing */

describe("downloadTree never touches what's already there", () => {
  const session1 = async (b: FakeBackend) => planFolderDownload(b, (await b.folders(V)).find((f) => f.id === "fo_b1s1") as never);

  it("a top folder that's already there: the download goes into “Session 1 (2)”", async () => {
    const b = backend();
    const disk = new MemDir();
    const theirs = disk.seed("Session 1/Act 1.mp4");
    const plan = await session1(b);
    const root = await freeName(disk, plan.root);
    expect(root).toBe("Session 1 (2)");
    const r = await downloadTree(disk, withRoot(plan, root), { openFile: quick(b) });
    expect(r.done).toHaveLength(8);
    expect(new TextDecoder().decode(theirs.data)).toBe("mine");
    expect(disk.paths().filter((p) => p.startsWith("Session 1/"))).toEqual(["Session 1/", "Session 1/Act 1.mp4"]);
    expect(disk.paths().filter((p) => p.startsWith("Session 1 (2)/") && p.endsWith(".mp4"))).toHaveLength(8);
  });

  it("a file that's already there stays; the new one is saved beside it", async () => {
    const b = backend();
    const disk = new MemDir();
    const theirs = disk.seed("Session 1/Act 2.mp4");
    disk.seed("Session 1/Act 2 (2).mp4", "also mine");
    const r = await downloadTree(disk, await session1(b), { openFile: quick(b) });
    expect(r.failed).toEqual([]);
    expect(new TextDecoder().decode(theirs.data)).toBe("mine");
    expect(new TextDecoder().decode(disk.at("Session 1/Act 2 (2).mp4")?.data)).toBe("also mine");
    expect(disk.at("Session 1/Act 2 (3).mp4")?.data.length).toBeGreaterThan(0);
    expect(r.done.find((f) => f.ref.id === "vv_b1s1a2")?.name).toBe("Act 2 (3).mp4");
  });

  it("cancel and failure remove only the file this run made, never the person's own", async () => {
    const b = backend();
    const disk = new MemDir();
    const theirs3 = disk.seed("Session 1/Act 3.mp4");
    const theirs4 = disk.seed("Session 1/Act 4.mp4");
    const plan = await session1(b);
    const r = await downloadTree(disk, plan, {
      openFile: async (ref) => {
        if (ref.id === "vv_b1s1a3") {
          return { stream: new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(10)), c.error(new Error("The connection dropped"))) }), size: 100 };
        }
        return quick(b)(ref);
      },
    });
    expect(r.failed.map((x) => x.file.name)).toEqual(["Act 3.mp4"]);
    expect(new TextDecoder().decode(theirs3.data)).toBe("mine");
    expect(disk.at("Session 1/Act 3 (2).mp4")).toBeUndefined();

    const ctl = new AbortController();
    const disk2 = new MemDir();
    disk2.seed("Session 1/Act 4.mp4");
    const r2 = await downloadTree(disk2, plan, {
      signal: ctl.signal,
      openFile: async (ref, signal) => {
        if (ref.id !== "vv_b1s1a4") return quick(b)(ref);
        return {
          stream: new ReadableStream<Uint8Array>({
            start: (c) => c.enqueue(new Uint8Array(64)),
            pull: () => new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve())),
          }),
          size: 4096,
        };
      },
      onProgress: (p) => {
        if (p.current?.ref.id === "vv_b1s1a4" && p.bytesDone > 0 && p.filesDone === 3) ctl.abort();
      },
    });
    expect(r2.cancelled).toBe(true);
    expect(new TextDecoder().decode(disk2.at("Session 1/Act 4.mp4")?.data)).toBe("mine");
    expect(disk2.at("Session 1/Act 4 (2).mp4")).toBeUndefined();
    expect(new TextDecoder().decode(theirs4.data)).toBe("mine");
  });

  it("stops the download stream when the file can't be opened for writing", async () => {
    const b = backend();
    const disk = new MemDir();
    disk.dirs.set("Session 1", new MemDir("Session 1"));
    (disk.dirs.get("Session 1") as MemDir).failNextWritable = "The file is locked";
    const cancelled = vi.fn();
    const plan = await session1(b);
    const r = await downloadTree(disk, plan, {
      openFile: async (ref) => {
        if (ref.id !== "vv_b1s1a1") return quick(b)(ref);
        return { stream: new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}), cancel: cancelled }), size: 10 };
      },
    });
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(r.failed.map((x) => [x.file.name, x.error])).toEqual([["Act 1.mp4", "The file is locked"]]);
    expect(disk.at("Session 1/Act 1.mp4")).toBeUndefined();
    expect(r.done).toHaveLength(7);
  });

  it("a file shorter than it should be isn't kept", async () => {
    const b = backend();
    const disk = new MemDir();
    const r = await downloadTree(disk, await session1(b), {
      openFile: async (ref) => {
        if (ref.id !== "vv_b1s1a5") return quick(b)(ref);
        return { stream: new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(100)), c.close()) }), size: 1000 };
      },
    });
    expect(r.failed.map((x) => [x.file.name, x.error])).toEqual([["Act 5.mp4", "Only 100 of 1000 bytes arrived"]]);
    expect(disk.at("Session 1/Act 5.mp4")).toBeUndefined();
    expect(r.done).toHaveLength(7);
  });

  it("a folder that can't be made fails only the files inside it", async () => {
    const b = backend();
    const plan = await planFolderDownload(b, (await b.folders(V)).find((f) => f.id === "fo_b1") as never);
    const disk = new MemDir();
    const book = await disk.getDirectoryHandle("Book 1", { create: true });
    book.refuse.add("Session 2");
    const r = await downloadTree(disk, plan, { openFile: quick(b) });
    expect(r.done).toHaveLength(56);
    expect(r.failed).toHaveLength(8);
    expect(new Set(r.failed.map((x) => x.file.dir.join("/")))).toEqual(new Set(["Book 1/Session 2"]));
    expect(disk.at("Book 1/Session 3/Act 1.mp4")?.data.length).toBeGreaterThan(0);
  });
});

describe("downloadTree", () => {
  it("recreates The Series on disk, file by file", async () => {
    const b = backend();
    const plan = await planFolderDownload(b, await series(b));
    const disk = new MemDir();
    const seen: TreeProgress[] = [];
    const r = await downloadTree(disk, plan, { openFile: quick(b), onProgress: (p) => seen.push(p) });
    expect(r).toMatchObject({ cancelled: false, failed: [] });
    expect(r.done).toHaveLength(320);
    const paths = disk.paths();
    expect(paths).toContain("The Series/");
    expect(paths).toContain("The Series/Book 3/Session 4/");
    expect(paths.filter((p) => p.endsWith(".mp4"))).toHaveLength(320);
    const act = (await filesById(b)).get("vv_b3s4a5");
    expect(act).toBeDefined();
    expect([...(disk.at("The Series/Book 3/Session 4/Act 5.mp4")?.data ?? [])]).toEqual([...fakeContent(act as NonNullable<typeof act>)]);
    const last = seen[seen.length - 1] as TreeProgress;
    expect(last).toMatchObject({ filesDone: 320, filesTotal: 320, current: null });
    expect(last.bytesDone).toBe(plan.bytes);
  });

  it("makes empty folders too, and uses the safe names", async () => {
    const disk = new MemDir();
    const plan: Pick<DownloadPlan, "dirs" | "files"> = {
      dirs: [["Root"], ["Root", "CON_"], ["Root", "empty"]],
      files: [{ ref: { kind: "file", id: "vv_b1s1a1" }, name: "a_b.mp4", dir: ["Root", "CON_"], size: 10, from: "CON/a:b.mp4" }],
    };
    const r = await downloadTree(disk, plan, { openFile: quick(backend()) });
    expect(r.done).toHaveLength(1);
    expect(disk.paths()).toEqual(["Root/", "Root/CON_/", "Root/CON_/a_b.mp4", "Root/empty/"]);
  });

  it("cancel stops the file being written, removes it, and keeps the finished ones", async () => {
    const b = backend();
    const plan = await planFolderDownload(b, (await b.folders(V)).find((f) => f.id === "fo_b1s1") as never);
    const disk = new MemDir();
    const ctl = new AbortController();
    const third = plan.files[2]?.ref.id;
    const openFile = async (ref: ItemRef, signal?: AbortSignal): Promise<FileStream> => {
      if (ref.id !== third) return quick(b)(ref);
      // The third file sends one chunk and then hangs, as a slow download does.
      return {
        stream: new ReadableStream<Uint8Array>({
          start: (c) => c.enqueue(new Uint8Array(512)),
          pull: () => new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve())),
        }),
        size: 4096,
      };
    };
    const r = await downloadTree(disk, plan, {
      openFile,
      signal: ctl.signal,
      onProgress: (p) => {
        if (p.current?.ref.id === third && p.bytesDone > (plan.files[0]?.size ?? 0) + (plan.files[1]?.size ?? 0)) ctl.abort();
      },
    });
    expect(r.cancelled).toBe(true);
    expect(r.done.map((f) => f.name)).toEqual(["Act 1.mp4", "Act 2.mp4"]);
    expect(r.failed).toEqual([]);
    expect(disk.paths()).toEqual(["Session 1/", "Session 1/Act 1.mp4", "Session 1/Act 2.mp4"]);
    expect(disk.at("Session 1/Act 1.mp4")?.data.length).toBeGreaterThan(0);
  });

  it("reports a file that fails and carries on with the rest", async () => {
    const b = backend();
    const plan = await planFolderDownload(b, (await b.folders(V)).find((f) => f.id === "fo_b1s1") as never);
    const bad = plan.files[3]?.ref.id;
    const badMidway = plan.files[5]?.ref.id;
    const openFile = async (ref: ItemRef): Promise<FileStream> => {
      if (ref.id === bad) throw new DriveError("File not found", 404);
      if (ref.id === badMidway)
        return {
          stream: new ReadableStream<Uint8Array>({
            start: (c) => {
              c.enqueue(new Uint8Array(100));
              c.error(new Error("The connection dropped"));
            },
          }),
          size: 1000,
        };
      return quick(b)(ref);
    };
    const disk = new MemDir();
    const r = await downloadTree(disk, plan, { openFile });
    expect(r.cancelled).toBe(false);
    expect(r.done).toHaveLength(6);
    expect(r.failed.map((x) => [x.file.name, x.error])).toEqual([
      ["Act 4.mp4", "File not found"],
      ["Act 6.mp4", "The connection dropped"],
    ]);
    // Nothing half-written is left behind.
    expect(disk.at("Session 1/Act 6.mp4")).toBeUndefined();
    expect(disk.at("Session 1/Act 4.mp4")).toBeUndefined();
    expect(disk.at("Session 1/Act 8.mp4")?.data.length).toBeGreaterThan(0);
  });

  it("with FakeBackend.openFile end to end, and an abort before the start writes nothing", async () => {
    const b = backend();
    const plan = await planFolderDownload(b, (await b.folders(V)).find((f) => f.id === "fo_b1s1") as never);
    const disk = new MemDir();
    const r = await downloadTree(disk, plan, { openFile: (ref, s) => b.openFile(ref, s) });
    expect(r.done).toHaveLength(8);
    const ctl = new AbortController();
    ctl.abort();
    const none = new MemDir();
    const r2 = await downloadTree(none, plan, { openFile: (ref, s) => b.openFile(ref, s), signal: ctl.signal });
    expect(r2.cancelled).toBe(true);
    expect(none.paths().filter((p) => !p.endsWith("/"))).toEqual([]);
  });
});

/* ------------------------------------------------------------------ the dialog */

type W = Window & { showDirectoryPicker?: unknown };

describe("Download a folder on the website", () => {
  afterEach(() => {
    delete (window as W).showDirectoryPicker;
  });

  const book1 = { view: "drive" as const, driveId: V, path: ["The Series", "Book 1"] };

  async function openFromMenu(user: ReturnType<typeof userEvent.setup>) {
    const grid = await findList("Files in Book 1");
    await user.pointer({ keys: "[MouseRight]", target: within(grid).getByText("Session 1") });
    const menu = await screen.findByRole("menu");
    const item = within(menu).getByRole("menuitem", { name: /^Download/ });
    expect(item).not.toHaveAttribute("aria-disabled", "true");
    await user.click(item);
    return screen.findByRole("dialog", { name: "Download “Session 1”" });
  }

  it("counts one file and one folder in the singular", async () => {
    const user = userEvent.setup();
    const backend = new FakeBackend({ now: FIXTURE_NOW, capabilities: { folderDownload: false } });
    await backend.trash([2, 3, 4, 5, 6, 7, 8].map((a) => ({ kind: "file" as const, id: `vv_b1s1a${a}` })));
    await backend.move([{ kind: "folder", id: "fo_b2s1" }], { driveId: V, folderId: "fo_b1s1" });
    await backend.trash([1, 2, 3, 4, 5, 6, 7, 8].map((a) => ({ kind: "file" as const, id: `vv_b2s1a${a}` })));
    (window as W).showDirectoryPicker = vi.fn();
    renderDrive({ route: book1, backend });
    const dlg = await openFromMenu(user);
    expect(await within(dlg).findByText(/with the folder inside/)).toBeInTheDocument();
    expect(within(dlg).getByText("file")).toBeInTheDocument();
    expect(within(dlg).getByText("folder inside")).toBeInTheDocument();
    expect(within(dlg).queryByText("files")).toBeNull();
    expect(within(dlg).queryByText(/all 1 folder/)).toBeNull();
  });

  it("asks for a folder, then saves the tree there file by file", async () => {
    const user = userEvent.setup();
    const disk = new MemDir();
    const picker = vi.fn(async () => disk);
    (window as W).showDirectoryPicker = picker;
    renderDrive({ route: book1, backend: { capabilities: { folderDownload: false } } });
    const dlg = await openFromMenu(user);
    expect(await within(dlg).findByText(/asks for a folder on your computer/)).toBeInTheDocument();
    expect(within(dlg).getByText("8")).toBeInTheDocument();
    await user.click(within(dlg).getByRole("button", { name: "Choose a folder" }));
    expect(picker).toHaveBeenCalledWith(expect.objectContaining({ mode: "readwrite" }));
    expect(await within(dlg).findByText(/All 8 files saved in “Session 1”/, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(disk.paths()).toContain("Session 1/Act 8.mp4");
    expect(disk.paths().filter((p) => p.endsWith(".mp4"))).toHaveLength(8);
    await user.click(within(dlg).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("never writes into a folder that's there, and Try again reuses the one it made", async () => {
    const user = userEvent.setup();
    const disk = new MemDir();
    disk.seed("Session 1/Act 1.mp4");
    (window as W).showDirectoryPicker = vi.fn(async () => disk);
    const b = new FakeBackend({ now: FIXTURE_NOW, capabilities: { folderDownload: false } });
    const open = b.openFile.bind(b);
    let failOnce = true;
    vi.spyOn(b, "openFile").mockImplementation((ref, signal) => {
      if (ref.id === "vv_b1s1a6" && failOnce) {
        failOnce = false;
        return Promise.reject(new DriveError("Discord is busy", 502));
      }
      return open(ref, signal);
    });
    renderDrive({ route: book1, backend: b });
    const dlg = await openFromMenu(user);
    await user.click(await within(dlg).findByRole("button", { name: "Choose a folder" }));
    expect(await within(dlg).findByText(/7 files saved, 1 file didn't come/, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(within(dlg).getByText("Discord is busy")).toBeInTheDocument();
    await user.click(within(dlg).getByRole("button", { name: "Try again" }));
    expect(await within(dlg).findByText(/All 1 file saved in “Session 1 \(2\)”/, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(disk.paths().filter((p) => p.startsWith("Session 1 (2)/") && p.endsWith(".mp4"))).toHaveLength(8);
    expect(disk.paths().filter((p) => p.startsWith("Session 1/"))).toEqual(["Session 1/", "Session 1/Act 1.mp4"]);
    expect(disk.paths().some((p) => p.startsWith("Session 1 (3)"))).toBe(false);
  });

  it("on the desktop without folder saving, it doesn't send you to the desktop app", async () => {
    const user = userEvent.setup();
    renderDrive({ route: book1, backend: { capabilities: { folderDownload: false, localPaths: true } } });
    const dlg = await openFromMenu(user);
    expect(await within(dlg).findByText("This app can't save a whole folder here yet.")).toBeInTheDocument();
    expect(within(dlg).queryByText(/desktop app/)).toBeNull();
  });

  it("goes back to the start when the picker is dismissed", async () => {
    const user = userEvent.setup();
    (window as W).showDirectoryPicker = vi.fn(async () => {
      throw new DOMException("The user aborted a request.", "AbortError");
    });
    renderDrive({ route: book1, backend: { capabilities: { folderDownload: false } } });
    const dlg = await openFromMenu(user);
    await user.click(await within(dlg).findByRole("button", { name: "Choose a folder" }));
    expect(await within(dlg).findByRole("button", { name: "Choose a folder" })).toBeInTheDocument();
    expect(within(dlg).queryByRole("alert")).toBeNull();
  });

  it("without the API: explains, and offers the files one by one or the folder", async () => {
    const user = userEvent.setup();
    const b = new FakeBackend({ now: FIXTURE_NOW, capabilities: { folderDownload: false } });
    const dl = vi.spyOn(b, "download");
    const { nav } = renderDrive({ route: book1, backend: b });
    const dlg = await openFromMenu(user);
    expect(await within(dlg).findByText(/This browser can't save a folder\. Chrome or Edge can, or use the desktop app/)).toBeInTheDocument();
    expect(within(dlg).getByRole("button", { name: "Open the folder" })).toBeInTheDocument();
    await user.click(within(dlg).getByRole("button", { name: "Download the 8 files one by one" }));
    await waitFor(() => expect(dl).toHaveBeenCalledTimes(1));
    expect(dl.mock.calls[0]?.[0]).toHaveLength(8);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(nav().route).toEqual(book1);
  });

  it("a folder with too many files for one by one offers opening it, which goes there", async () => {
    const user = userEvent.setup();
    const b = new FakeBackend({ now: FIXTURE_NOW, capabilities: { folderDownload: false } });
    const dl = vi.spyOn(b, "download");
    const { nav } = renderDrive({ route: { view: "drive", driveId: V, path: ["The Series"] }, backend: b });
    const grid = await findList("Files in The Series");
    await user.pointer({ keys: "[MouseRight]", target: within(grid).getByText("Book 2") });
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /^Download/ }));
    const dlg = await screen.findByRole("dialog", { name: "Download “Book 2”" });
    // 64 files: over the cap, so only opening the folder is offered.
    expect(await within(dlg).findByText(/too many to download one by one/)).toBeInTheDocument();
    expect(within(dlg).getByRole("button", { name: /one by one/ })).toHaveAttribute("aria-disabled", "true");
    await user.click(within(dlg).getByRole("button", { name: "Open the folder" }));
    await waitFor(() => expect(nav().route).toEqual({ view: "drive", driveId: V, path: ["The Series", "Book 2"] }));
    expect(dl).not.toHaveBeenCalled();
  });

  it("a plan that fails to load says so, with Try again", async () => {
    const user = userEvent.setup();
    const b = new FakeBackend({ now: FIXTURE_NOW, capabilities: { folderDownload: false } });
    renderDrive({ route: book1, backend: b });
    await findList("Files in Book 1");
    const spy = vi.spyOn(b, "folders").mockRejectedValue(new DriveError("Can't reach DiscVault", 0));
    const dlg = await openFromMenu(user);
    expect(await within(dlg).findByText(/didn't load/)).toBeInTheDocument();
    spy.mockRestore();
    await user.click(within(dlg).getByRole("button", { name: "Try again" }));
    expect(await within(dlg).findByText(/This browser can't save a folder/)).toBeInTheDocument();
  });

  it("the desktop keeps its own folder download", async () => {
    const user = userEvent.setup();
    const b = new FakeBackend({ now: FIXTURE_NOW });
    const dl = vi.spyOn(b, "download");
    renderDrive({ route: book1, backend: b });
    const grid = await findList("Files in Book 1");
    await user.pointer({ keys: "[MouseRight]", target: within(grid).getByText("Session 1") });
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /^Download/ }));
    await waitFor(() => expect(dl).toHaveBeenCalledWith([{ kind: "folder", id: "fo_b1s1" }]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
