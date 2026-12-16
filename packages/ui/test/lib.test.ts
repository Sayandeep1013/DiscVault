import { describe, expect, it } from "vitest";
import { kindOf, sortItems, summarize } from "../src/lib/files";
import { formatDate, formatSize, initials, piecesOf } from "../src/lib/format";
import { ariaKeys, matchKeys, splitKeys } from "../src/lib/keys";
import { placePanel } from "../src/lib/position";
import { MB } from "./fixtures";

const key = (k: string, mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({
  key: k,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe("format", () => {
  it("sizes read like the mockup", () => {
    expect(formatSize(381 * MB)).toBe("381 MB");
    expect(formatSize(4.24 * 1024 * MB)).toBe("4.24 GB");
    expect(formatSize(512)).toBe("512 bytes");
    expect(formatSize(1.5 * MB)).toBe("1.5 MB");
  });
  it("files are cut into 9 MB pieces", () => {
    expect(piecesOf(1)).toBe(1);
    expect(piecesOf(9 * MB)).toBe(1);
    expect(piecesOf(9 * MB + 1)).toBe(2);
    expect(piecesOf(616 * MB)).toBe(69);
  });
  it("dates", () => {
    const now = new Date(2026, 11, 16, 15, 0);
    expect(formatDate(new Date(2026, 11, 16, 13, 30), now)).toBe("Today, 13:30");
    expect(formatDate(new Date(2026, 11, 15, 9, 5), now)).toBe("Yesterday, 09:05");
    expect(formatDate(new Date(2026, 11, 9), now)).toBe("9 Dec");
    expect(formatDate(new Date(2025, 0, 2), now)).toBe("2 Jan 2025");
  });
  it("initials", () => {
    expect(initials("Sayan's vault")).toBe("SV");
    expect(initials("rohit")).toBe("R");
  });
});

describe("keys", () => {
  it("splits and names shortcuts", () => {
    expect(splitKeys("Ctrl+Shift+U")).toEqual(["Ctrl", "Shift", "U"]);
    expect(splitKeys("Ctrl++")).toEqual(["Ctrl", "+"]);
    expect(ariaKeys("Ctrl+K")).toBe("Control+K");
    expect(ariaKeys("Del")).toBe("Delete");
  });
  it("matches events exactly", () => {
    expect(matchKeys(key("k", { ctrlKey: true }), "Ctrl+K")).toBe(true);
    expect(matchKeys(key("k", { metaKey: true }), "Ctrl+K")).toBe(true);
    expect(matchKeys(key("k"), "Ctrl+K")).toBe(false);
    expect(matchKeys(key("K", { ctrlKey: true, shiftKey: true }), "Ctrl+K")).toBe(false);
    expect(matchKeys(key("d", { altKey: true }), "Alt+D")).toBe(true);
    expect(matchKeys(key("Delete"), "Del")).toBe(true);
    expect(matchKeys(key("?", { shiftKey: true }), "?")).toBe(true);
  });
});

describe("files", () => {
  it("kinds from extensions", () => {
    expect(kindOf("Act 1.mp4")).toBe("video");
    expect(kindOf("photo.HEIC")).toBe("image");
    expect(kindOf("notes")).toBe("file");
  });
  it("sorts folders first, then naturally", () => {
    const items = [
      { id: "1", name: "Act 10.mp4", kind: "video" as const, size: 5 },
      { id: "2", name: "Act 2.mp4", kind: "video" as const, size: 50 },
      { id: "3", name: "Book 1", kind: "folder" as const },
    ];
    expect(sortItems(items, { key: "name", dir: "asc" }).map((i) => i.id)).toEqual(["3", "2", "1"]);
    expect(sortItems(items, { key: "size", dir: "desc" }).map((i) => i.id)).toEqual(["3", "2", "1"]);
    expect(sortItems(items, { key: "name", dir: "desc" }).map((i) => i.id)).toEqual(["3", "1", "2"]);
  });
  it("summarizes a selection", () => {
    const items = [
      { id: "a", name: "a.mp4", kind: "video" as const, size: 616 * MB },
      { id: "b", name: "b.mp4", kind: "video" as const, size: 542 * MB },
    ];
    expect(summarize(items, new Set(["a", "b"]))).toEqual({ count: 2, size: 1158 * MB, pieces: 69 + 61 });
  });
});

describe("placePanel", () => {
  const vp = { width: 1000, height: 600 };
  it("opens below and flips above near the bottom", () => {
    expect(placePanel({ top: 100, left: 50, width: 80, height: 30 }, { width: 200, height: 150 }, "bottom-start", vp).placement).toBe("bottom-start");
    const p = placePanel({ top: 520, left: 50, width: 80, height: 30 }, { width: 200, height: 150 }, "bottom-start", vp);
    expect(p.placement).toBe("top-start");
    expect(p.top + 150).toBeLessThanOrEqual(520);
  });
  it("stays inside the viewport horizontally", () => {
    const p = placePanel({ top: 100, left: 950, width: 40, height: 30 }, { width: 240, height: 100 }, "bottom-start", vp);
    expect(p.left + 240).toBeLessThanOrEqual(1000 - 8);
  });
});
