import type { DriveFolder } from "./types";

/** "The Series/Book 1" -> ["The Series", "Book 1"]; "" -> []. */
export function splitPath(path: string): string[] {
  return path.split("/").filter(Boolean);
}

export function joinPath(...parts: Array<string | null | undefined>): string {
  return parts
    .flatMap((p) => splitPath(p ?? ""))
    .join("/");
}

/** The folder a path is in: "A/B" for "A/B/C", "" for "A". */
export function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

export function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

/** Case-insensitive, as the server compares folder names. */
export const sameName = (a: string, b: string): boolean => a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;

export interface FolderIndex {
  byId: Map<string, DriveFolder>;
  /** Children of a folder id; the key "" holds the top level. */
  children: Map<string, DriveFolder[]>;
  /** By lower-case path. */
  byPath: Map<string, DriveFolder>;
}

/** Indexes a drive's flat folder list for tree building and path lookup. */
export function indexFolders(folders: readonly DriveFolder[]): FolderIndex {
  const byId = new Map<string, DriveFolder>();
  const children = new Map<string, DriveFolder[]>();
  const byPath = new Map<string, DriveFolder>();
  for (const f of folders) {
    byId.set(f.id, f);
    byPath.set(f.path.toLowerCase(), f);
    const key = f.parentId ?? "";
    const list = children.get(key);
    if (list) list.push(f);
    else children.set(key, [f]);
  }
  const natural = (a: DriveFolder, b: DriveFolder) => a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" });
  for (const list of children.values()) list.sort(natural);
  return { byId, children, byPath };
}

/** The folders from the top down to `id` (inclusive). Empty for the top. */
export function ancestry(index: FolderIndex, id: string | null): DriveFolder[] {
  const out: DriveFolder[] = [];
  let cur = id ? index.byId.get(id) : undefined;
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.unshift(cur);
    cur = cur.parentId ? index.byId.get(cur.parentId) : undefined;
  }
  return out;
}

/** A folder by its path segments (case-insensitive), or null for the top; undefined when there's no such folder. */
export function folderAt(index: FolderIndex, segments: readonly string[]): DriveFolder | null | undefined {
  if (segments.length === 0) return null;
  return index.byPath.get(segments.join("/").toLowerCase());
}

/** Every folder below `id` (not including it). */
export function descendants(index: FolderIndex, id: string): DriveFolder[] {
  const out: DriveFolder[] = [];
  const walk = (pid: string) => {
    for (const c of index.children.get(pid) ?? []) {
      out.push(c);
      walk(c.id);
    }
  };
  walk(id);
  return out;
}
