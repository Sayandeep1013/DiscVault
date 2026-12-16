import { describe, expect, it } from "vitest";
import { containsPattern, fileTypeCondition, foldersCanMatch, parseSearch, SEARCH_TYPES } from "@/lib/search";

const parse = (q: string) => parseSearch(new URLSearchParams(q));

describe("search queries (F5)", () => {
  it("reads the text and every filter", () => {
    expect(parse("q=%20Holiday%20&type=image&serverId=sp_1&uploader=u1&after=2026-12-01&before=2026-12-02T12:00:00Z&minSize=10&maxSize=20&limit=5")).toEqual({
      ok: true,
      query: {
        q: "Holiday", type: "image", serverId: "sp_1", uploader: "u1", after: "2026-12-01T00:00:00.000Z",
        before: "2026-12-02T12:00:00.000Z", minSize: 10, maxSize: 20, limit: 5,
      },
    });
    expect(parse("q=x")).toEqual({
      ok: true,
      query: { q: "x", type: null, serverId: null, uploader: null, after: null, before: null, minSize: null, maxSize: null, limit: 50 },
    });
    expect(parse("type=folder").ok).toBe(true); // a filter alone is a search
  });

  it("refuses what it can't read", () => {
    for (const q of ["", "q=%20", "type=movie", "limit=0", "q=x&limit=201", "q=x&limit=2.5", "q=x&after=nope", "q=x&minSize=-1",
      "q=x&maxSize=1e400", `q=${"é".repeat(201)}`]) {
      expect(parse(q).ok, q).toBe(false);
    }
    expect(parse(`q=${"é".repeat(200)}`).ok).toBe(true); // counted in characters
  });

  it("escapes LIKE's own characters", () => {
    expect(containsPattern("100%_a\\b")).toBe("%100\\%\\_a\\\\b%");
  });

  it("has a fixed condition for each type, and folders match only without type or size filters", () => {
    for (const t of SEARCH_TYPES) {
      const c = fileTypeCondition(t);
      if (c !== null) expect(c).not.toMatch(/\$\d/);
    }
    expect(fileTypeCondition(null)).toBeNull();
    expect(fileTypeCondition("file")).toBeNull();
    expect(fileTypeCondition("folder")).toBe("false");
    expect(fileTypeCondition("video")).toBe("f.mime_type LIKE 'video/%'");
    const base = { q: "", type: null, serverId: null, uploader: null, after: null, before: null, minSize: null, maxSize: null, limit: 50 };
    expect(foldersCanMatch(base)).toBe(true);
    expect(foldersCanMatch({ ...base, type: "folder" })).toBe(true);
    expect(foldersCanMatch({ ...base, type: "video" })).toBe(false);
    expect(foldersCanMatch({ ...base, minSize: 1 })).toBe(false);
  });
});
