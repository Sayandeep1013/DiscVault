// The body of POST /api/v2/uploads/batch (F2): a folder upload announced
// before its files go up. Pure: no server imports.

import { normalizeFolder, normalizeTitle } from "./folders";

export const MAX_BATCH_FILES = 5000;
export const NO_UPLOAD_PATH_MESSAGE =
  "You can't upload into this server yet: connect a vault channel (or a bot of yours) in it first.";
export const MAX_BATCH_FOLDERS = 2000;

export interface BatchFile {
  /** The path as sent */
  given: string;
  /** Its folder, relative to where the upload goes ("" for none) */
  dir: string;
  /** The file's name: its title once uploaded */
  name: string;
  size: number;
}

export interface Batch {
  serverId: string;
  parentId: string | null;
  files: BatchFile[];
  /** Every folder to make, relative (the files' folders and the empty ones sent) */
  dirs: string[];
}

/**
 * Reads { serverId, parentId?, files: [{ path, size }], folders?: [path] }.
 * Paths are relative to the folder parentId (the top of the server when
 * absent), "/"-separated; "\" is read as "/" too (Windows). A file's last
 * segment is its name. A path given twice (in any case) is refused.
 */
export function parseBatch(body: unknown): { ok: true; batch: Batch } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "Send { serverId, files: [{ path, size }] }" };
  const b = body as { serverId?: unknown; parentId?: unknown; files?: unknown; folders?: unknown };
  if (typeof b.serverId !== "string" || !b.serverId) return { ok: false, error: "serverId is required" };
  if (b.parentId !== undefined && b.parentId !== null && (typeof b.parentId !== "string" || !b.parentId)) {
    return { ok: false, error: "parentId is a folder's id, or null for the top" };
  }
  if (!Array.isArray(b.files)) return { ok: false, error: "files is a list of { path, size }" };
  if (b.folders !== undefined && !Array.isArray(b.folders)) return { ok: false, error: "folders is a list of paths" };
  const extra = (b.folders ?? []) as unknown[];
  if (b.files.length === 0 && extra.length === 0) return { ok: false, error: "Nothing to upload" };
  if (b.files.length > MAX_BATCH_FILES) return { ok: false, error: `At most ${MAX_BATCH_FILES} files in one upload` };

  const files: BatchFile[] = [];
  const dirs = new Set<string>();
  const seen = new Set<string>();
  for (const [i, raw] of (b.files as unknown[]).entries()) {
    const f = raw as { path?: unknown; size?: unknown } | null;
    if (!f || typeof f.path !== "string") return { ok: false, error: `File ${i + 1}: path is required` };
    if (typeof f.size !== "number" || !Number.isSafeInteger(f.size) || f.size < 0) {
      return { ok: false, error: `${f.path}: size is a number of bytes` };
    }
    const parts = f.path.replace(/\\/g, "/").split("/");
    const name = normalizeTitle(parts.pop() ?? "");
    if (!name.ok) return { ok: false, error: `${f.path}: ${name.error}` };
    const dir = normalizeFolder(parts.join("/"));
    if (!dir.ok) return { ok: false, error: `${f.path}: ${dir.error}` };
    const key = `${dir.folder}/${name.title}`.toLowerCase();
    if (seen.has(key)) return { ok: false, error: `${f.path} is listed twice` };
    seen.add(key);
    if (dir.folder) dirs.add(dir.folder);
    files.push({ given: f.path, dir: dir.folder, name: name.title, size: f.size });
  }
  for (const raw of extra) {
    if (typeof raw !== "string") return { ok: false, error: "folders is a list of paths" };
    const dir = normalizeFolder(raw.replace(/\\/g, "/"));
    if (!dir.ok) return { ok: false, error: `${raw}: ${dir.error}` };
    if (dir.folder) dirs.add(dir.folder);
  }
  // every folder on the way counts, so "A/B/C" is three
  const all = new Set<string>();
  for (const d of dirs) {
    const segs = d.split("/");
    for (let i = 1; i <= segs.length; i++) all.add(segs.slice(0, i).join("/").toLowerCase());
  }
  if (all.size > MAX_BATCH_FOLDERS) return { ok: false, error: `At most ${MAX_BATCH_FOLDERS} folders in one upload` };
  return {
    ok: true,
    batch: { serverId: b.serverId, parentId: (b.parentId as string | null | undefined) ?? null, files, dirs: [...dirs] },
  };
}
