import { describe, expect, it } from "vitest";
import { seriesFixture } from "../src/fake/fixture";
import { ancestry, baseName, descendants, folderAt, indexFolders, joinPath, parentOf, sameName, splitPath } from "../src/paths";
import { driveStats, withStats } from "../src/stats";

describe("paths", () => {
  it("splits and joins folder paths", () => {
    expect(splitPath("The Series/Book 1/")).toEqual(["The Series", "Book 1"]);
    expect(splitPath("")).toEqual([]);
    expect(joinPath("A/B", "", null, "C")).toBe("A/B/C");
    expect(parentOf("A/B/C")).toBe("A/B");
    expect(parentOf("A")).toBe("");
    expect(baseName("A/B/C.mp4")).toBe("C.mp4");
    expect(sameName("Book 1", "BOOK 1")).toBe(true);
    expect(sameName("Book 1", "Book 2")).toBe(false);
  });

  it("indexes a drive's folders: children in natural order, ancestry, lookup by path", () => {
    const idx = indexFolders(seriesFixture().folders.filter((f) => f.driveId === "sp_sayanvault01"));
    expect((idx.children.get("") ?? []).map((f) => f.name)).toEqual(["Backups", "Photos", "The Series"]);
    expect((idx.children.get("fo_b1") ?? []).map((f) => f.name).slice(0, 3)).toEqual(["Session 1", "Session 2", "Session 3"]);
    expect(ancestry(idx, "fo_b2s3").map((f) => f.name)).toEqual(["The Series", "Book 2", "Session 3"]);
    expect(ancestry(idx, null)).toEqual([]);
    expect(folderAt(idx, ["the series", "BOOK 2"])?.id).toBe("fo_b2");
    expect(folderAt(idx, [])).toBeNull();
    expect(folderAt(idx, ["Nope"])).toBeUndefined();
    expect(descendants(idx, "fo_series")).toHaveLength(5 + 40);
  });

  it("totals files inside folders at every depth", () => {
    const fx = seriesFixture();
    const vault = fx.files.filter((f) => f.driveId === "sp_sayanvault01");
    const withTotals = withStats(fx.folders, vault);
    const by = (id: string) => withTotals.find((f) => f.id === id);
    const [series, b1s1, old] = [by("fo_series"), by("fo_b1s1"), by("fo_oldphone")];
    expect(old?.stats).toEqual({ files: 0, bytes: 0, pieces: 0 });
    expect(series?.stats?.files).toBe(320);
    expect(b1s1?.stats?.files).toBe(8);
    const all = driveStats(vault.filter((f) => f.folderPath.startsWith("The Series/Book 1/Session 1")));
    expect(all).toEqual(b1s1?.stats);
  });
});
