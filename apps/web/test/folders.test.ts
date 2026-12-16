import { describe, expect, it } from "vitest";
import {
  lastSegment, normalizeFolder, normalizeFolderName, normalizeServerName, normalizeTitle, parentPath, pathLength, pathPrefixes,
} from "@/lib/folders";
import { parseInviteOptions } from "@/lib/server-invites";
import { safeReturnPath } from "@/lib/return-path";

// The folder rule (PLAN section 3, lib/folders.ts) and the other small checks
// the sharing routes rely on.

describe("normalizeFolder", () => {
  it.each([
    ["", ""],
    ["   ", ""],
    ["/", ""],
    ["Movies", "Movies"],
    ["  Movies/2024  ", "Movies/2024"],
    ["/Movies//2024/", "Movies/2024"],
    ["Movies / 2024", "Movies/2024"],
    ["a.b/..c/.d", "a.b/..c/.d"],
    ["Фильмы/日本", "Фильмы/日本"],
  ])("%j is %j", (input, out) => {
    expect(normalizeFolder(input)).toEqual({ ok: true, folder: out });
  });

  it("null or missing is the top level", () => {
    expect(normalizeFolder(undefined)).toEqual({ ok: true, folder: "" });
    expect(normalizeFolder(null)).toEqual({ ok: true, folder: "" });
  });

  it.each([
    ["a/../b", /"\." or "\.\."/],
    ["./a", /"\." or "\.\."/],
    ["..", /"\." or "\.\."/],
    ["tab\there", /control/],
    ["new\nline", /control/],
    ["x".repeat(65), /at most 64/],
  ])("refuses %j", (input, error) => {
    const r = normalizeFolder(input);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(error);
  });

  it("a segment may be 64 characters (counted as characters, not bytes); the whole path at most 255", () => {
    expect(normalizeFolder("x".repeat(64)).ok).toBe(true);
    expect(normalizeFolder("😀".repeat(64)).ok).toBe(true);
    const long = Array.from({ length: 4 }, () => "x".repeat(63)).join("/"); // 4*63 + 3 = 255
    expect(normalizeFolder(long)).toEqual({ ok: true, folder: long });
    expect(normalizeFolder(`${long}/y`).ok).toBe(false);
  });

  it("refuses what isn't text", () => {
    expect(normalizeFolder(5).ok).toBe(false);
    expect(normalizeFolder(["a"]).ok).toBe(false);
  });
});

describe("folder names and paths (F1)", () => {
  it("a folder name is one trimmed segment", () => {
    expect(normalizeFolderName("  Book 1 ")).toEqual({ ok: true, name: "Book 1" });
    expect(normalizeFolderName("x".repeat(64))).toEqual({ ok: true, name: "x".repeat(64) });
  });

  it.each([
    ["A/B", /"\/"/],
    ["", /empty/],
    ["   ", /empty/],
    ["..", /"\." or "\.\."/],
    ["x".repeat(65), /at most 64/],
    ["a\tb", /control/],
  ])("refuses the name %j", (input, error) => {
    const r = normalizeFolderName(input);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(error);
  });

  it("refuses a name that isn't text", () => {
    expect(normalizeFolderName(null).ok).toBe(false);
    expect(normalizeFolderName(3).ok).toBe(false);
  });

  it("splits paths", () => {
    expect(parentPath("A/B/C")).toBe("A/B");
    expect(parentPath("A")).toBe("");
    expect(lastSegment("A/B/C")).toBe("C");
    expect(lastSegment("A")).toBe("A");
    expect(pathPrefixes("The Series/Book 1/Session 1")).toEqual(["The Series", "The Series/Book 1", "The Series/Book 1/Session 1"]);
    expect(pathPrefixes("")).toEqual([]);
    expect(pathLength("😀/日本")).toBe(4);
  });
});

describe("titles and server names", () => {
  it("titles: trimmed, 1-300 characters", () => {
    expect(normalizeTitle("  Holiday.mp4 ")).toEqual({ ok: true, title: "Holiday.mp4" });
    expect(normalizeTitle("").ok).toBe(false);
    expect(normalizeTitle("x".repeat(301)).ok).toBe(false);
    expect(normalizeTitle("a\u0000b").ok).toBe(false);
  });

  it("server names: trimmed, 1-60 characters", () => {
    expect(normalizeServerName(" Film club ")).toEqual({ ok: true, name: "Film club" });
    expect(normalizeServerName("x".repeat(60)).ok).toBe(true);
    expect(normalizeServerName("x".repeat(61)).ok).toBe(false);
    expect(normalizeServerName("  ").ok).toBe(false);
    expect(normalizeServerName(null).ok).toBe(false);
  });
});

describe("invite options", () => {
  it("defaults to 7 days and unlimited uses", () => {
    expect(parseInviteOptions({})).toEqual({ ok: true, expiresInDays: 7, maxUses: null });
    expect(parseInviteOptions(null)).toEqual({ ok: true, expiresInDays: 7, maxUses: null });
    expect(parseInviteOptions({ expiresInDays: null, maxUses: 100 })).toEqual({ ok: true, expiresInDays: null, maxUses: 100 });
  });
});

describe("the sign-in return path", () => {
  // The full rule and its open-redirect tests: test/return-path-codes.test.tsx and join-signin.test.ts.
  it("an invite page, or another page of this site; nowhere else", () => {
    expect(safeReturnPath("/join/AbCd-_123456")).toBe("/join/AbCd-_123456");
    expect(safeReturnPath("/settings")).toBe("/settings");
    for (const bad of ["//evil.example/join/AbCd-_123456", "https://evil.example", "/join/short",
      "/join/AbCd-_123456/x", "/join/AbCd-_123456?x=1", null, 5]) {
      expect(safeReturnPath(bad), String(bad)).toBeNull();
    }
  });
});
