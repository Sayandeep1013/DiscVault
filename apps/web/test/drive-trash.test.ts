import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Manifest } from "@discvault/core";

// Trash (F3): deleting for good and the 30-day purge, with the database and
// Discord replaced. The SQL itself runs against Postgres in
// test/integration/drive.pg.test.ts.

const pending: Array<Promise<unknown>> = [];
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<unknown>) => { pending.push(fn()); },
}));

type Row = {
  id: string; ownerId: string | null; guildId: string; webhookId: string | null; manifestChannelId: string | null;
  manifestMessageId: string | null; deleted: boolean; trashed: boolean; trashedAt: string | null; manifest: Manifest;
  spaceOwnerId: string | null;
};
const rows = new Map<string, Row>();
const deleted: string[] = [];
const restoredMeanwhile = new Set<string>(); // restored (or trashed again) after the row was read
let expired: string[] = [];
let vault: { webhookId: string } | null = null;
vi.mock("@/lib/db", () => ({
  getActiveWebhookVault: vi.fn(async () => vault),
  getFileRow: vi.fn(async (id: string) => rows.get(id) ?? null),
  markTrashedFileDeleted: vi.fn(async (id: string) => {
    if (restoredMeanwhile.has(id)) return false;
    deleted.push(id);
    return true;
  }),
}));
vi.mock("@/lib/drive-db", () => ({
  TRASH_DAYS: 30,
  expiredTrashFileIds: vi.fn(async (_cutoff: string, limit: number) => expired.slice(0, limit)),
  forgetExpiredFolders: vi.fn(async () => 1),
  notePurgeFailure: vi.fn(async () => 1),
}));

const reaches: string[] = [];
const removed: string[] = [];
let reachFails: Record<string, { status: number; message: string }> = {};
vi.mock("@/lib/file-pieces", async () => {
  class PieceError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  }
  return {
    PieceError,
    messagesOf: (row: Row) => row.manifest.chunks.map((c) => ({ channelId: c.discordChannelId, messageId: c.discordMessageId })),
    reach: vi.fn(async (row: Row, userId: string) => {
      reaches.push(`${userId}:${row.webhookId ?? `bot-${row.guildId}`}`);
      const fail = reachFails[row.webhookId ?? row.guildId];
      if (fail) throw new PieceError(fail.message, fail.status);
      return { del: async () => {} };
    }),
    deletePieces: vi.fn(async (row: Row) => { removed.push(row.id); return { removed: 1, total: 1, webhookGone: false }; }),
  };
});

const trash = await import("@/lib/trash");
const { parseItems } = await import("@/lib/drive-items");

function row(id: string, ownerId: string | null, webhookId: string | null, guildId = "g1"): Row {
  return {
    id, ownerId, guildId, webhookId, manifestChannelId: "c1", manifestMessageId: null, deleted: false, trashed: true,
    trashedAt: "2026-12-01T00:00:00.000Z", spaceOwnerId: "owner",
    manifest: {
      version: 1, fileId: id, title: id, originalFilename: id, size: 1, mimeType: "x", chunkSize: 1, totalChunks: 1,
      fileSha256: "", createdAt: "2026-12-01T00:00:00.000Z",
      chunks: [{ index: 0, discordGuildId: guildId, discordChannelId: "c1", discordMessageId: `m_${id}`, attachmentName: "a", chunkSha256: "" }],
    },
  };
}

beforeEach(() => {
  rows.clear();
  restoredMeanwhile.clear();
  vi.clearAllMocks();
  for (const a of [deleted, reaches, removed, pending]) a.length = 0;
  expired = [];
  vault = null;
  reachFails = {};
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("deleting for good", () => {
  it("a file restored after it was read keeps its pieces", async () => {
    restoredMeanwhile.add("f2");
    const stale = { ...row("f3", "u1", "555"), trashedAt: null }; // read when it wasn't in Trash
    const r = await trash.deleteFilesForever([row("f1", "u1", "555"), row("f2", "u1", "555"), stale], { userId: "u1", source: "web" });
    expect(r.deleted).toEqual(["f1"]);
    expect(r.failed).toEqual([
      { id: "f2", status: 409, error: trash.NO_LONGER_IN_TRASH },
      { id: "f3", status: 409, error: trash.NO_LONGER_IN_TRASH },
    ]);
    await Promise.all(pending);
    expect(removed).toEqual(["f1"]);
  });

  it("checks each webhook once, hides every file, and removes the pieces after answering", async () => {
    const files = ["f1", "f2", "f3"].map((id) => row(id, "u1", "555"));
    const r = await trash.deleteFilesForever(files, { userId: "u1", source: "web" });
    expect(r).toEqual({ deleted: ["f1", "f2", "f3"], handOff: [], failed: [] });
    expect(reaches).toEqual(["u1:555"]); // one check for the three
    await Promise.all(pending);
    expect(removed).toEqual(["f1", "f2", "f3"]);
  });

  it("a desktop session removes its current webhook's pieces itself (removedBy app); others go to the server", async () => {
    vault = { webhookId: "555" };
    const r = await trash.deleteFilesForever([row("mine", "u1", "555"), row("old", "u1", "444")], { userId: "u1", source: "desktop" });
    expect(r.handOff).toEqual([{ fileId: "mine", webhookId: "555", messageIds: ["m_mine"] }]);
    expect(r.deleted).toEqual(["mine", "old"]);
    await Promise.all(pending);
    expect(removed).toEqual(["old"]);
  });

  it("a file whose pieces can't be reached stays in Trash", async () => {
    reachFails = { "444": { status: 409, message: "This file's vault channel is no longer connected." } };
    const r = await trash.deleteFilesForever([row("gone", "u1", "444"), row("ok", "u1", "555")], { userId: "u1", source: "web" });
    expect(r.deleted).toEqual(["ok"]);
    expect(r.failed).toEqual([{ id: "gone", status: 409, error: "This file's vault channel is no longer connected." }]);
    expect(deleted).toEqual(["ok"]);
  });
});

describe("the 30-day purge", () => {
  it("deletes what expired through the uploader's webhook; forgets what can never be reached; keeps what Discord couldn't answer", async () => {
    rows.set("a", row("a", "u1", "555"));
    rows.set("b", row("b", "u2", "444"));
    rows.set("c", row("c", null, null, "g9"));
    expired = ["a", "b", "c"];
    reachFails = { "444": { status: 502, message: "Discord answered 500" }, g9: { status: 409, message: "That file's server is no longer connected." } };
    expect(await trash.purgeExpiredTrash(Date.parse("2027-02-01T00:00:00.000Z"))).toEqual({ purged: 2, kept: 1, folders: 1 });
    expect(deleted).toEqual(["a", "c"]);
    expect(removed).toEqual(["a"]); // c's pieces can't be removed by anyone; b waits for the next run
    expect(reaches).toEqual(["u1:555", "u2:444", "owner:bot-g9"]); // as the uploader, or the server's owner
    const { expiredTrashFileIds } = await import("@/lib/drive-db");
    expect(vi.mocked(expiredTrashFileIds).mock.calls[0]).toEqual(["2027-01-02T00:00:00.000Z", trash.PURGE_BATCH, "2027-02-01T00:00:00.000Z"]);
    // b waits, longer each time, so it can't keep the 50 oldest slots for ever
    const { notePurgeFailure } = await import("@/lib/drive-db");
    expect(vi.mocked(notePurgeFailure).mock.calls).toEqual([["b", "2026-12-01T00:00:00.000Z", "2027-02-01T00:00:00.000Z"]]);
  });

  it("leaves a file that was restored, or trashed again, since it was picked", async () => {
    rows.set("again", { ...row("again", "u1", "555"), trashedAt: "2027-01-20T00:00:00.000Z" }); // a new 30 days
    rows.set("back", row("back", "u1", "555"));
    restoredMeanwhile.add("back");
    expired = ["again", "back"];
    expect(await trash.purgeExpiredTrash(Date.parse("2027-02-01T00:00:00.000Z"))).toEqual({ purged: 0, kept: 0, folders: 1 });
    expect(deleted).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("runs at most once an hour, the first time 10 minutes after start-up", async () => {
    const start = Date.now();
    expect(trash.schedulePurge(start)).toBe(false);
    expect(trash.schedulePurge(start + trash.FIRST_PURGE_AFTER_MS + 1)).toBe(true);
    expect(trash.schedulePurge(start + trash.FIRST_PURGE_AFTER_MS + 2)).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(trash.schedulePurge(start + trash.FIRST_PURGE_AFTER_MS + trash.PURGE_EVERY_MS)).toBe(false);
    expect(trash.schedulePurge(start + trash.FIRST_PURGE_AFTER_MS + trash.PURGE_EVERY_MS + 1)).toBe(true);
  });
});

describe("batch bodies", () => {
  it("reads files and folders, drops duplicates, refuses junk and empty or huge lists", () => {
    expect(parseItems({ files: ["a", "a", "b"] })).toEqual({ ok: true, items: { files: ["a", "b"], folders: [] } });
    expect(parseItems({ folders: ["x"], files: null })).toEqual({ ok: true, items: { files: [], folders: ["x"] } });
    expect(parseItems({}).ok).toBe(false);
    expect(parseItems(null).ok).toBe(false);
    expect(parseItems({ files: "a" }).ok).toBe(false);
    expect(parseItems({ files: [1] }).ok).toBe(false);
    expect(parseItems({ files: [""] }).ok).toBe(false);
    expect(parseItems({ files: Array.from({ length: 501 }, (_, i) => `f${i}`) }).ok).toBe(false);
  });
});
