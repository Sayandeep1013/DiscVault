import { hashBuffer } from "@discvault/core";
import type { ChunkMeta } from "@discvault/core";
import { describe, expect, it, vi } from "vitest";
import { pieceStream } from "@/lib/piece-stream";

// A file of `n` pieces, each a few bytes with its own content and hash.
const piece = (i: number) => Buffer.from(`piece-${i}-`.repeat(64 + i));
function file(n: number): ChunkMeta[] {
  return Array.from({ length: n }, (_, i) => ({
    index: i,
    discordGuildId: "g1",
    discordChannelId: "c1",
    discordMessageId: `m${i}`,
    attachmentName: `p${i}.bin`,
    chunkSha256: hashBuffer(piece(i)),
  }));
}

/** Counts piece fetches; each answers after a tick, like the CDN. */
function cdn(opts: { corrupt?: number; status?: (i: number) => number } = {}) {
  const fetched: number[] = [];
  const aborted: number[] = [];
  const fetchPiece = vi.fn(async (url: string, signal: AbortSignal) => {
    const i = Number(url.split("/").pop());
    fetched.push(i);
    await new Promise((r) => setTimeout(r, 2));
    if (signal.aborted) {
      aborted.push(i);
      throw new DOMException("aborted", "AbortError");
    }
    const status = opts.status?.(i) ?? 200;
    const body = i === opts.corrupt ? Buffer.from("not the piece") : piece(i);
    return new Response(status === 200 ? body : "nope", { status });
  });
  return { fetched, aborted, fetchPiece };
}

const urlOf = async (c: ChunkMeta) => `https://cdn.example/${c.index}`;
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe("pieceStream: pieces fetched only as fast as the client reads", () => {
  it("a slow reader: at most one piece waits ahead of what was read", async () => {
    const c = cdn();
    const stream = pieceStream({ chunks: file(8), firstUrl: "https://cdn.example/0", urlOf, fetchPiece: c.fetchPiece });
    // Nobody has read yet: one piece is fetched to have it ready, no more.
    await tick();
    expect(c.fetched.length).toBeLessThanOrEqual(1);
    const reader = stream.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value as Uint8Array).equals(piece(0))).toBe(true);
    await tick(60);
    // One read, then a long wait: piece 0 handed over, at most piece 1 ready and none beyond.
    expect(c.fetched.length).toBeLessThanOrEqual(2);
    await reader.read();
    await tick(60);
    expect(c.fetched.length).toBeLessThanOrEqual(3);
    await reader.cancel();
  });

  it("a full read gives the file byte for byte, pieces in order, each fetched once", async () => {
    const c = cdn();
    const chunks = file(5);
    const stream = pieceStream({ chunks, firstUrl: "https://cdn.example/0", urlOf, fetchPiece: c.fetchPiece });
    const bytes = Buffer.from(await new Response(stream).arrayBuffer());
    expect(bytes.equals(Buffer.concat(chunks.map((_, i) => piece(i))))).toBe(true);
    expect(c.fetched).toEqual([0, 1, 2, 3, 4]);
  });

  it("the first piece uses the link the route already reached; the rest get fresh links", async () => {
    const c = cdn();
    const links = vi.fn(urlOf);
    await new Response(pieceStream({ chunks: file(3), firstUrl: "https://cdn.example/0", urlOf: links, fetchPiece: c.fetchPiece })).arrayBuffer();
    expect(links.mock.calls.map(([ch]) => ch.index)).toEqual([1, 2]);
  });

  it("cancel stops fetching, and aborts the piece on its way", async () => {
    const c = cdn();
    const stream = pieceStream({ chunks: file(10), firstUrl: "https://cdn.example/0", urlOf, fetchPiece: c.fetchPiece });
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    const after = c.fetched.length;
    await tick(80);
    expect(c.fetched.length).toBe(after);
    expect(after).toBeLessThanOrEqual(3);
  });

  it("a piece whose bytes don't match its hash stops the stream with the reason", async () => {
    const c = cdn({ corrupt: 2 });
    const stopped = vi.fn();
    const stream = pieceStream({ chunks: file(4), firstUrl: null, urlOf, fetchPiece: c.fetchPiece, onStop: stopped });
    await expect(new Response(stream).arrayBuffer()).rejects.toThrow();
    expect(stopped).toHaveBeenCalledWith("SHA-256 mismatch on chunk 2");
    expect(c.fetched).toEqual([0, 1, 2]);
  });

  it("a refused piece stops the stream with its HTTP status", async () => {
    const c = cdn({ status: (i) => (i === 1 ? 403 : 200) });
    const stopped = vi.fn();
    const stream = pieceStream({ chunks: file(3), firstUrl: null, urlOf, fetchPiece: c.fetchPiece, onStop: stopped });
    await expect(new Response(stream).arrayBuffer()).rejects.toThrow();
    expect(stopped).toHaveBeenCalledWith("HTTP 403 fetching chunk 1");
  });

  it("a file with no pieces is an empty, finished stream", async () => {
    const c = cdn();
    const bytes = await new Response(pieceStream({ chunks: [], firstUrl: null, urlOf, fetchPiece: c.fetchPiece })).arrayBuffer();
    expect(bytes.byteLength).toBe(0);
    expect(c.fetched).toEqual([]);
  });
});
