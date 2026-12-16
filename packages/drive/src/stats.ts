import type { DriveFile, DriveFolder, FolderStats } from "./types";

/** Count, bytes and pieces of these files. */
export function driveStats(files: readonly DriveFile[]): FolderStats {
  let bytes = 0;
  let pieces = 0;
  for (const f of files) {
    bytes += f.size;
    pieces += f.pieces;
  }
  return { files: files.length, bytes, pieces };
}

/**
 * Totals of the live files inside each folder, at every depth, keyed by `driveId + "\n" + lower-case path`.
 * Files are matched by their folder path (what every client keeps in step), not by folderId.
 */
export function statsByPath(files: readonly DriveFile[]): Map<string, FolderStats> {
  const out = new Map<string, FolderStats>();
  for (const f of files) {
    if (f.trashedAt) continue;
    const parts = f.folderPath.split("/").filter(Boolean);
    let path = "";
    for (const p of parts) {
      path = path ? `${path}/${p}` : p;
      const key = `${f.driveId}\n${path.toLowerCase()}`;
      const s = out.get(key) ?? { files: 0, bytes: 0, pieces: 0 };
      s.files += 1;
      s.bytes += f.size;
      s.pieces += f.pieces;
      out.set(key, s);
    }
  }
  return out;
}

/** The folders with `stats` filled in from `files` (all of the drive's live files). */
export function withStats(folders: readonly DriveFolder[], files: readonly DriveFile[]): DriveFolder[] {
  const by = statsByPath(files);
  return folders.map((f) => ({ ...f, stats: by.get(`${f.driveId}\n${f.path.toLowerCase()}`) ?? { files: 0, bytes: 0, pieces: 0 } }));
}

/**
 * Trash's folders with `stats` from the files that went to Trash with them (trashedWith = the folder),
 * so "Empty Trash" can say how many files go, not only how many rows.
 */
export function withTrashStats(folders: readonly DriveFolder[], trashedFiles: readonly DriveFile[]): DriveFolder[] {
  const by = new Map<string, DriveFile[]>();
  for (const f of trashedFiles) {
    if (!f.trashedWith) continue;
    const list = by.get(f.trashedWith) ?? [];
    list.push(f);
    by.set(f.trashedWith, list);
  }
  return folders.map((f) => ({ ...f, stats: driveStats(by.get(f.id) ?? []) }));
}
