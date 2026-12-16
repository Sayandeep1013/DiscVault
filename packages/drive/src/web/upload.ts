import { DriveError } from "../types";

/** Same piece size as the desktop app and the CLI (under Discord's 10 MiB limit). */
export const PIECE_SIZE = 9 * 1024 * 1024;
const PARALLEL_PIECES = 3;
const ATTEMPTS = 3;

export interface UploadBlobOptions {
  fetch: typeof fetch;
  baseUrl: string;
  /**
   * The Discord server to upload into (x-guild-id). Always sent: without it the server falls back to
   * your own vault, and a file meant for a friend's drive would land in yours.
   */
  guildId: string;
  /** The folder path in the drive ("" for the top). */
  folder: string;
  name: string;
  file: Blob;
  signal: AbortSignal;
  onProgress: (piecesDone: number, bytesDone: number, pieces: number) => void;
  /** Wait before retry n (0-based): default 1 s, 2 s, 4 s. */
  retryDelayMs?: (attempt: number) => number;
}

interface UploadedPiece {
  index: number;
  messageId: string;
  channelId: string;
  guildId: string;
  chunkSha256: string;
  attachmentId?: string;
}

const hex = (buf: ArrayBuffer) =>
  Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** "vv_" + 7 random letters and digits, as the website has always made them. */
export function newFileId(): string {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return `vv_${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(7)))
    .map((b) => abc[b % 62])
    .join("")}`;
}

/** Retry on 429 and 5xx (and network errors); any other 4xx is the server refusing the piece itself. */
const retryable = (status: number) => status === 429 || status >= 500;

async function errorOf(res: Response, fallback: string): Promise<DriveError> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return new DriveError(body?.error ?? fallback, res.status);
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });

/**
 * The website's upload of one file (the flow of the old UploadModal): 9 MB pieces read with
 * Blob.slice (never the whole file in memory), a SHA-256 per piece, three pieces in flight, each
 * POSTed to /api/upload/chunk; then /api/upload/finalize with the folder. Returns the file id.
 */
export async function uploadBlob(o: UploadBlobOptions): Promise<string> {
  const size = o.file.size;
  const total = Math.max(1, Math.ceil(size / PIECE_SIZE));
  const fileId = newFileId();
  const delay = o.retryDelayMs ?? ((n: number) => 1000 * 2 ** n);
  const pieces: UploadedPiece[] = [];
  let bytesDone = 0;
  const cancelled = () => new DriveError("Cancelled", 0);

  const sendPiece = async (i: number) => {
    const start = i * PIECE_SIZE;
    const end = Math.min(start + PIECE_SIZE, size);
    const buf = await o.file.slice(start, end).arrayBuffer();
    const chunkSha256 = hex(await globalThis.crypto.subtle.digest("SHA-256", buf));
    let last: DriveError | null = null;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (o.signal.aborted) throw cancelled();
      let res: Response;
      try {
        res = await o.fetch(`${o.baseUrl}/api/upload/chunk`, {
          method: "POST",
          credentials: "include",
          signal: o.signal,
          headers: {
            "Content-Type": "application/octet-stream",
            "x-guild-id": o.guildId,
            "x-file-id": fileId,
            "x-chunk-index": String(i),
            "x-file-size": String(size),
            "x-filename": encodeURIComponent(o.name),
          },
          body: buf,
        });
      } catch {
        if (o.signal.aborted) throw cancelled();
        last = new DriveError("Can't reach DiscVault", 0);
        await wait(delay(attempt), o.signal);
        continue;
      }
      if (res.ok) {
        const data = (await res.json()) as { messageId: string; channelId: string; guildId: string; attachmentId?: string };
        pieces.push({ index: i, ...data, chunkSha256 });
        bytesDone += end - start;
        o.onProgress(pieces.length, bytesDone, total);
        return;
      }
      last = await errorOf(res, `Piece ${i + 1} didn't upload (HTTP ${res.status})`);
      if (!retryable(res.status)) throw last;
      await wait(delay(attempt), o.signal);
    }
    throw last ?? new DriveError(`Piece ${i + 1} didn't upload`, 0);
  };

  let next = 0;
  const worker = async () => {
    while (next < total) {
      const i = next++;
      await sendPiece(i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_PIECES, total) }, worker));
  if (o.signal.aborted) throw cancelled();
  pieces.sort((a, b) => a.index - b.index);

  let res: Response;
  try {
    res = await o.fetch(`${o.baseUrl}/api/upload/finalize`, {
      method: "POST",
      credentials: "include",
      signal: o.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guildId: o.guildId,
        folder: o.folder,
        fileId,
        filename: o.name,
        title: o.name,
        size,
        chunks: pieces,
      }),
    });
  } catch {
    throw o.signal.aborted ? cancelled() : new DriveError("Can't reach DiscVault", 0);
  }
  if (!res.ok) throw await errorOf(res, "Couldn't save the file. Try again.");
  return fileId;
}
