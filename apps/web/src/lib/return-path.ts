import { INVITE_CODE } from "./invite-code";

// No server imports: the sign-in page runs this in the browser too.

/** Longest return path kept (a deep folder path fits; anything longer is dropped). */
export const RETURN_PATH_MAX = 512;

/** Settings sections a sign-in may come back to (the ids in packages/screens settings/registry.ts). */
const SETTINGS_SECTIONS = new Set(["accounts", "drives", "appearance", "transfers", "startup", "updates", "keys", "about"]);

/** Pages a sign-in may come back to, by their first segment, and how many segments follow it. */
const PAGES = new Map<string, (rest: string[]) => boolean>([
  ["drive", () => true],
  ["join", (rest) => rest.length === 1 && INVITE_CODE.test(rest[0] ?? "")],
  ["settings", (rest) => rest.length === 0 || (rest.length === 1 && SETTINGS_SECTIONS.has(rest[0] ?? ""))],
  ["setup", (rest) => rest.length === 0],
  ["help", (rest) => rest.length === 0],
  ["codes", (rest) => rest.length === 0],
]);

/** RFC 3986 path characters, less "@" (and so no "\", whitespace, controls, "#" or "?"). */
const PATH_CHARS = /^[A-Za-z0-9\-._~%!$&'()*+,;=:/]+$/;
/** A file id in `?file=`, as the drive writes it. */
const FILE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** What a segment must not turn into once decoded (once or twice). */
const BAD_DECODED = /[/\\\u0000-\u001f\u007f-\u009f]/;

function decodeOnce(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

function segmentOk(seg: string): boolean {
  if (!seg || seg === "." || seg === "..") return false;
  const once = decodeOnce(seg);
  if (once === null || BAD_DECODED.test(once) || once === "." || once === "..") return false;
  // Something that decodes again into a slash or a dot segment ("%252F", "%252e%252e") is refused too.
  if (once.includes("%")) {
    const twice = decodeOnce(once);
    if (twice !== null && (BAD_DECODED.test(twice) || twice === "." || twice === "..")) return false;
  }
  return true;
}

/**
 * Where a web sign-in may send someone back to: a page of this site, as a relative path, or null.
 *
 * Kept: "/", "/drive/<anything>" (with "?file=<id>" at most), "/join/<invite code>", "/settings" (or "/settings/<section>"),
 * "/setup", "/help" and "/codes". Refused: anything over RETURN_PATH_MAX characters; anything not
 * starting with exactly one "/"; "\", "@", whitespace, control characters, "#"; empty, "." and ".."
 * segments (also when percent-encoded, once or twice); any other query; and every other page
 * (/api, /login, /auth...). The value is returned unchanged when kept.
 */
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > RETURN_PATH_MAX) return null;
  if (value === "/") return value;
  const q = value.indexOf("?");
  const path = q < 0 ? value : value.slice(0, q);
  const query = q < 0 ? null : value.slice(q + 1);
  if (!path.startsWith("/") || path.startsWith("//") || !PATH_CHARS.test(path)) return null;
  const segs = path.slice(1).split("/");
  if (!segs.every(segmentOk)) return null;
  const [first, ...rest] = segs;
  const page = first ? PAGES.get(first) : undefined;
  if (!page || !page(rest)) return null;
  if (query !== null) {
    const m = /^file=([^&=]*)$/.exec(query);
    if (first !== "drive" || !m || !FILE_ID.test(m[1] ?? "")) return null;
  }
  // Last guard: it must stay on this site, at this very path.
  try {
    const u = new URL(value, "https://discvault.invalid");
    if (u.origin !== "https://discvault.invalid" || u.pathname !== path) return null;
  } catch {
    return null;
  }
  return value;
}

/** The cookie that keeps the return path through Discord's sign-in screen. */
export const RETURN_COOKIE = "dv_return";
