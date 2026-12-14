// Upload sizes shared by the browser and the server. No server imports here:
// the upload window uses this file too.

/** Same piece size as the desktop app and CLI (under Discord's 10 MiB limit). */
export const PIECE_SIZE = 9 * 1024 * 1024;

/**
 * Website uploads into a webhook vault are relayed by our server, so they are
 * capped per file. Bigger files go straight from the PC with the desktop app.
 * MB here means 1024 * 1024 bytes, as the website shows sizes.
 */
export const WEBHOOK_UPLOAD_LIMIT = 100 * 1024 * 1024;
export const TOO_BIG_MESSAGE = "Use the desktop app for files over 100 MB";

/** Most pieces a file under the limit can have. */
export const WEBHOOK_MAX_PIECES = Math.ceil(WEBHOOK_UPLOAD_LIMIT / PIECE_SIZE);

/** The error for a file the website won't take, or null when it is fine. */
export function uploadSizeError(size: number, limit: number | null): string | null {
  return limit !== null && size > limit ? TOO_BIG_MESSAGE : null;
}

/**
 * Whether the upload window should send a piece again after this HTTP answer:
 * only for 429 and 5xx (network errors are retried too). Any other 4xx is the
 * server refusing the piece itself, so trying again can't help.
 */
export function shouldRetryStatus(status: number): boolean {
  return status === 429 || status >= 500;
}
