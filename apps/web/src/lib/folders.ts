// Folders are a path on the file row (D8): '' is the top level, "Movies/2024" a
// folder inside another. No server imports here: the website uses it too.

export const MAX_FOLDER_SEGMENT = 64;
export const MAX_FOLDER_PATH = 255;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export type FolderResult = { ok: true; folder: string } | { ok: false; error: string };

/**
 * Cleans a folder path the way the server stores it: trimmed, split on "/",
 * empty segments dropped. Each segment is 1-64 characters, has no control
 * characters and isn't "." or ".."; the whole path is at most 255 characters.
 */
export function normalizeFolder(input: unknown): FolderResult {
  if (input === null || input === undefined) return { ok: true, folder: "" };
  if (typeof input !== "string") return { ok: false, error: "A folder must be text" };
  const segments = input
    .trim()
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const s of segments) {
    if (CONTROL.test(s)) return { ok: false, error: "A folder name can't contain control characters" };
    if (s === "." || s === "..") return { ok: false, error: 'A folder can\'t be called "." or ".."' };
    if (Array.from(s).length > MAX_FOLDER_SEGMENT) {
      return { ok: false, error: `A folder name is at most ${MAX_FOLDER_SEGMENT} characters` };
    }
  }
  const folder = segments.join("/");
  if (Array.from(folder).length > MAX_FOLDER_PATH) {
    return { ok: false, error: `A folder path is at most ${MAX_FOLDER_PATH} characters` };
  }
  return { ok: true, folder };
}

/**
 * One folder's name (a folder row, not a path): the rules of one path segment,
 * so no "/" in it.
 */
export function normalizeFolderName(input: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof input !== "string") return { ok: false, error: "A folder name must be text" };
  if (input.includes("/")) return { ok: false, error: 'A folder name can\'t contain "/"' };
  const f = normalizeFolder(input);
  if (!f.ok) return f;
  if (f.folder === "") return { ok: false, error: "A folder name can't be empty" };
  return { ok: true, name: f.folder };
}

/** The folder a path is in: "A/B" for "A/B/C", "" for "A". */
export function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** The last segment of a path: "C" for "A/B/C". */
export function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** "A", "A/B", "A/B/C" for "A/B/C"; nothing for the top level. */
export function pathPrefixes(path: string): string[] {
  if (path === "") return [];
  const segs = path.split("/");
  return segs.map((_, i) => segs.slice(0, i + 1).join("/"));
}

/** Characters as Postgres counts them (code points), for the 255 limit. */
export function pathLength(path: string): number {
  return Array.from(path).length;
}

/** A file's new title: trimmed, 1-300 characters, no control characters. */
export function normalizeTitle(input: unknown): { ok: true; title: string } | { ok: false; error: string } {
  if (typeof input !== "string") return { ok: false, error: "A title must be text" };
  const title = input.trim();
  if (title.length === 0 || title.length > 300) return { ok: false, error: "A title is 1 to 300 characters" };
  if (CONTROL.test(title)) return { ok: false, error: "A title can't contain control characters" };
  return { ok: true, title };
}

/** A server's name: trimmed, 1-60 characters, no control characters. */
export function normalizeServerName(input: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof input !== "string") return { ok: false, error: "A server name is 1 to 60 characters" };
  const name = input.trim();
  if (name.length === 0 || Array.from(name).length > 60 || CONTROL.test(name)) {
    return { ok: false, error: "A server name is 1 to 60 characters" };
  }
  return { ok: true, name };
}
