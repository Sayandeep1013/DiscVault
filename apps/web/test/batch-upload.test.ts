import { describe, expect, it } from "vitest";
import { MAX_BATCH_FILES, MAX_BATCH_FOLDERS, parseBatch } from "@/lib/batch-upload";

describe("folder upload bodies (F2)", () => {
  it("splits each path into its folder and name, and lists every folder once", () => {
    const r = parseBatch({
      serverId: "sp_1",
      files: [
        { path: " The Series / Book 1 /Act 1.mp4", size: 10 },
        { path: "The Series\\Book 1\\Act 2.mp4", size: 0 },
        { path: "top.txt", size: 3 },
      ],
      folders: ["Empty//Deeper/", "The Series"],
    });
    expect(r).toEqual({
      ok: true,
      batch: {
        serverId: "sp_1",
        parentId: null,
        files: [
          { given: " The Series / Book 1 /Act 1.mp4", dir: "The Series/Book 1", name: "Act 1.mp4", size: 10 },
          { given: "The Series\\Book 1\\Act 2.mp4", dir: "The Series/Book 1", name: "Act 2.mp4", size: 0 },
          { given: "top.txt", dir: "", name: "top.txt", size: 3 },
        ],
        dirs: ["The Series/Book 1", "Empty/Deeper", "The Series"],
      },
    });
    expect(parseBatch({ serverId: "sp_1", parentId: "fo_1", folders: ["Only/Empty"], files: [] })).toMatchObject({ ok: true });
  });

  it("refuses bodies it can't use", () => {
    const one = [{ path: "a/b", size: 1 }];
    const bad: unknown[] = [
      null, "x", {}, { serverId: "" , files: one }, { serverId: "s", files: "a" }, { serverId: "s", files: [] },
      { serverId: "s", parentId: 3, files: one }, { serverId: "s", files: one, folders: "a" }, { serverId: "s", files: one, folders: [3] },
      { serverId: "s", files: [{ path: "a", size: 1.5 }] }, { serverId: "s", files: [{ path: "a", size: "1" }] },
      { serverId: "s", files: [{ size: 1 }] }, { serverId: "s", files: [{ path: "a/ ", size: 1 }] },
      { serverId: "s", files: [{ path: "./a", size: 1 }] }, { serverId: "s", files: [{ path: "a/b", size: 1 }, { path: "A/B", size: 1 }] },
      { serverId: "s", files: [{ path: "a\u0001/b", size: 1 }] }, { serverId: "s", files: [{ path: `${"x".repeat(65)}/b`, size: 1 }] },
      { serverId: "s", files: Array.from({ length: MAX_BATCH_FILES + 1 }, (_, i) => ({ path: `f${i}`, size: 1 })) },
      { serverId: "s", files: [], folders: Array.from({ length: MAX_BATCH_FOLDERS + 1 }, (_, i) => `d${i}`) },
    ];
    for (const b of bad) expect(parseBatch(b).ok, JSON.stringify(b)?.slice(0, 80)).toBe(false);
  });

  it("counts the folders on the way towards the limit", () => {
    const deep = Array.from({ length: 1000 }, (_, i) => `r${i}/s`); // 2000 folders
    expect(parseBatch({ serverId: "s", files: [], folders: deep }).ok).toBe(true);
    expect(parseBatch({ serverId: "s", files: [], folders: [...deep, "extra"] }).ok).toBe(false);
  });
});
