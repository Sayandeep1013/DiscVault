// A file's pieces as one byte stream, fetched only as fast as the client reads (backpressure):
// at most one piece waits in the queue and one is on its way, whatever the file's size, so a slow
// connection never makes the server hold the whole file in memory.
import { hashBuffer } from "@discvault/core";
import type { ChunkMeta } from "@discvault/core";
import { redact } from "@/lib/webhook";

export interface PieceStreamOptions {
  chunks: readonly ChunkMeta[];
  /** The first piece's link, already reached (the route checks it before answering). */
  firstUrl: string | null;
  /** A fresh link for a piece, right before use (links expire). */
  urlOf: (chunk: ChunkMeta) => Promise<string>;
  /** Fetches one piece; default: the global fetch. */
  fetchPiece?: (url: string, signal: AbortSignal) => Promise<Response>;
  /** Pieces fetched before the client asks for them (the queue's high-water mark). Default 1. */
  ahead?: number;
  /** Called once when a piece fails, with the (redacted) reason; the stream then errors with it. */
  onStop?: (message: string) => void;
}

export function pieceStream(opts: PieceStreamOptions): ReadableStream<Uint8Array> {
  const { chunks, firstUrl, urlOf } = opts;
  const fetchPiece = opts.fetchPiece ?? ((url: string, signal: AbortSignal) => fetch(url, { signal }));
  const abort = new AbortController();
  let next = 0;
  let cancelled = false;

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (cancelled) return;
        const i = next;
        const chunk = chunks[i];
        if (!chunk) {
          controller.close();
          return;
        }
        try {
          const url = i === 0 && firstUrl ? firstUrl : await urlOf(chunk);
          if (cancelled) return;
          const res = await fetchPiece(url, abort.signal);
          if (!res.ok) throw new Error(`HTTP ${res.status} fetching chunk ${chunk.index}`);
          const data = Buffer.from(await res.arrayBuffer());
          if (cancelled) return;
          // Verify chunk integrity
          if (chunk.chunkSha256) {
            const actual = hashBuffer(data);
            if (actual !== chunk.chunkSha256) throw new Error(`SHA-256 mismatch on chunk ${chunk.index}`);
          }
          next = i + 1;
          controller.enqueue(data);
        } catch (err) {
          if (cancelled) return;
          const message = redact(err instanceof Error ? err.message : String(err));
          opts.onStop?.(message);
          controller.error(new Error(message));
        }
      },
      cancel() {
        // The client went away: no more pieces, and the one on its way stops.
        cancelled = true;
        abort.abort();
      },
    },
    new CountQueuingStrategy({ highWaterMark: Math.max(0, opts.ahead ?? 1) })
  );
}
