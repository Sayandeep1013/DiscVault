import type { IconName } from "../icons";
import { naturalCompare, piecesOf } from "./format";

export type FileKind = "folder" | "video" | "image" | "archive" | "doc" | "audio" | "file";
/** done: on Discord. active: in flight. pending: waiting. failed: didn't go up. */
export type PieceState = "done" | "active" | "pending" | "failed";

export interface Person {
  name: string;
  /** Avatar colour; derived from the name when left out. */
  color?: string;
}

/** One row of the file list or one tile of the grid. */
export interface FileItem {
  id: string;
  name: string;
  kind: FileKind;
  /** Bytes. Folders: the total of what's inside. */
  size?: number;
  /** Pieces on Discord. Files: computed from size when left out. */
  pieces?: number;
  /** Folders: how many files are inside (drawn as one block per file). */
  files?: number;
  modified?: Date | number | string;
  /** Shown in the date column in place of `modified`: "Deleted 14 Dec · gone in 28 days". `modified` still sorts. */
  dateText?: string;
  uploader?: Person;
  /** Where it is ("Sayan's vault / The Series"), for lists that span folders (search results). */
  where?: string;
  starred?: boolean;
  /** While uploading or downloading: the state of each piece. */
  pieceStates?: PieceState[];
  /** A thumbnail URL made locally (images, video frames). */
  thumbnail?: string;
}

export const kindIcon: Record<FileKind, IconName> = {
  folder: "folder",
  video: "video",
  image: "image",
  archive: "archive",
  doc: "doc",
  audio: "audio",
  file: "file",
};

const EXT: Array<[FileKind, string[]]> = [
  ["video", ["mp4", "mkv", "mov", "avi", "webm", "m4v"]],
  ["image", ["jpg", "jpeg", "png", "gif", "webp", "heic", "avif", "bmp"]],
  ["archive", ["zip", "rar", "7z", "tar", "gz"]],
  ["doc", ["pdf", "txt", "md", "doc", "docx", "rtf"]],
  ["audio", ["m4a", "mp3", "wav", "flac", "ogg", "opus"]],
];

/** The kind of a file from its name's extension. */
export function kindOf(name: string): FileKind {
  const ext = (name.includes(".") ? name.split(".").pop() : "")?.toLowerCase() ?? "";
  for (const [k, list] of EXT) if (list.includes(ext)) return k;
  return "file";
}

export function piecesFor(item: FileItem): number {
  if (item.pieces != null) return item.pieces;
  if (item.kind === "folder") return 0;
  return item.size != null ? piecesOf(item.size) : 0;
}

export type SortKey = "name" | "pieces" | "size" | "modified";
export interface SortState {
  key: SortKey;
  dir: "asc" | "desc";
}

const time = (d: FileItem["modified"]) => (d == null ? 0 : d instanceof Date ? d.getTime() : new Date(d).getTime());

/** Folders first, then by the chosen column; ties fall back to a natural name order. */
export function sortItems(items: readonly FileItem[], sort: SortState): FileItem[] {
  const sign = sort.dir === "asc" ? 1 : -1;
  const by = (a: FileItem, b: FileItem): number => {
    switch (sort.key) {
      case "name":
        return naturalCompare(a.name, b.name);
      case "size":
        return (a.size ?? 0) - (b.size ?? 0);
      case "pieces":
        return piecesFor(a) - piecesFor(b);
      case "modified":
        return time(a.modified) - time(b.modified);
    }
  };
  return [...items].sort((a, b) => {
    const fa = a.kind === "folder" ? 0 : 1;
    const fb = b.kind === "folder" ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return by(a, b) * sign || naturalCompare(a.name, b.name);
  });
}

/** Total size and pieces of the selected items, for the selection bar and details panel. */
export function summarize(items: readonly FileItem[], ids: ReadonlySet<string>): { count: number; size: number; pieces: number } {
  let size = 0;
  let pieces = 0;
  let count = 0;
  for (const it of items) {
    if (!ids.has(it.id)) continue;
    count++;
    size += it.size ?? 0;
    pieces += piecesFor(it);
  }
  return { count, size, pieces };
}
