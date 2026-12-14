import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parseManifest, chunkAttachmentName } from "../manifest.js";

// Shared with the desktop app's Rust tests: both sides must read these the same way.
const dir = fileURLToPath(new URL("../../fixtures/manifests/", import.meta.url));
const load = (name: string) => parseManifest(JSON.parse(readFileSync(join(dir, name), "utf-8")));

describe("manifest fixtures", () => {
  it("every fixture parses and names its pieces consistently", () => {
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      const m = load(f);
      expect(m.chunks).toHaveLength(m.totalChunks);
      m.chunks.forEach((c, i) => {
        expect(c.index).toBe(i);
        expect(c.attachmentName).toBe(chunkAttachmentName(m.fileId, i));
      });
    }
  });

  it("older manifests have no attachment ids", () => {
    expect(load("cli-made.json").chunks.every((c) => c.attachmentId === undefined)).toBe(true);
  });

  it("web uploads carry an empty whole-file hash", () => {
    expect(load("web-made.json").fileSha256).toBe("");
  });

  it("new manifests keep attachment ids", () => {
    expect(load("with-attachment-ids.json").chunks.map((c) => c.attachmentId)).toEqual([
      "1582014009400000001",
      "1582014091900000002",
    ]);
  });
});
