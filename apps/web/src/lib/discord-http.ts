// All of the server's own Discord calls (not the bot's) go through here, so they
// can be sent through the Cloudflare relay when Render's shared IP is blocked.
// Set DISCORD_RELAY_URL and DISCORD_RELAY_KEY to use it.

/** `path` starts with /api/v10/… */
export function discordFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const relay = process.env.DISCORD_RELAY_URL?.replace(/\/+$/, "");
  const key = process.env.DISCORD_RELAY_KEY;
  if (relay && key) {
    const headers = new Headers(init.headers);
    headers.set("x-relay-key", key);
    return fetch(`${relay}${path}`, { ...init, headers });
  }
  return fetch(`https://discord.com${path}`, init);
}

/**
 * Discord answered 429: it is turning away this server's address for a while
 * (Render's shared IPs get blocked when other apps on them flood Discord).
 * Nothing is wrong with the user's account; they only need to wait.
 */
export class DiscordBusyError extends Error {
  constructor(public readonly retryAfterSec: number | null) {
    super(`Discord is not taking requests from this server for now${retryAfterSec ? ` (retry in ${retryAfterSec}s)` : ""}`);
    this.name = "DiscordBusyError";
  }

  /** Whole minutes to tell the user, at least 1; null when Discord didn't say. */
  get waitMinutes(): number | null {
    return this.retryAfterSec === null ? null : Math.max(1, Math.ceil(this.retryAfterSec / 60));
  }
}

/**
 * The bot client (@discordjs/rest) gave up on a request because Discord asked it
 * to wait longer than a web request may (its RateLimitError, `retryAfter` in
 * ms). Null for any other error.
 */
export function busyFromRateLimit(err: unknown): DiscordBusyError | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { retryAfter?: unknown; scope?: unknown; name?: unknown };
  const rateLimited =
    typeof e.retryAfter === "number" && (typeof e.scope === "string" || String(e.name).startsWith("RateLimitError"));
  return rateLimited ? new DiscordBusyError(Math.ceil((e.retryAfter as number) / 1000)) : null;
}

/** Throws DiscordBusyError for a 429, reading the wait from the header or the JSON body. */
export async function throwIfBusy(res: Response): Promise<void> {
  if (res.status !== 429) return;
  const header = Number(res.headers.get("retry-after"));
  let wait: number | null = Number.isFinite(header) && header > 0 ? header : null;
  if (wait === null) {
    const body = (await res.clone().json().catch(() => null)) as { retry_after?: unknown } | null;
    if (typeof body?.retry_after === "number" && body.retry_after > 0) wait = body.retry_after;
  }
  throw new DiscordBusyError(wait === null ? null : Math.ceil(wait));
}
