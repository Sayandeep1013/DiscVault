import { type DriveFile, type DriveFolder, type DriveItem, type ItemRef, TRASH_DAYS, type Transfer } from "@discvault/drive";
import { type FileItem, formatDate, kindOf, type PieceState, piecesOf } from "@discvault/ui";

/** Files and folders share one list, so their row ids carry the kind: "file:vv_x", "folder:fo_y". */
export const keyOf = (it: ItemRef): string => `${it.kind}:${it.id}`;

export function refFromKey(key: string): ItemRef | null {
  const i = key.indexOf(":");
  if (i < 0) return null;
  const kind = key.slice(0, i);
  if (kind !== "file" && kind !== "folder") return null;
  return { kind, id: key.slice(i + 1) };
}

export type DateField = "added" | "opened" | "trashed";

const DAY = 24 * 60 * 60 * 1000;

/** Whole days left before Trash deletes it for good (0: any moment now). */
export function daysLeft(trashedAt: string, now: Date): number {
  const gone = new Date(trashedAt).getTime() + TRASH_DAYS * DAY;
  return Math.max(0, Math.ceil((gone - now.getTime()) / DAY));
}

/** Who sent it to Trash, when that wasn't you: their name if the item knows it. */
export function trashedByName(it: DriveItem, me: string | null | undefined): string | null {
  if (!it.trashedBy || it.trashedBy === me) return null;
  const known = it.kind === "file" ? it.uploader : it.createdBy;
  return known && known.id === it.trashedBy ? known.name : "someone else";
}

/** "Deleted 14 Dec · gone in 28 days", with "by Priya" when someone else deleted it. */
export function trashText(it: DriveItem, me: string | null | undefined, now: Date): string {
  if (!it.trashedAt) return "";
  const by = trashedByName(it, me);
  const left = daysLeft(it.trashedAt, now);
  const gone = left <= 1 ? "gone within a day" : `gone in ${left} days`;
  const when = formatDate(it.trashedAt, now).replace(/^(Today|Yesterday)/, (m) => m.toLowerCase());
  return `Deleted ${when}${by ? ` by ${by}` : ""} · ${gone}`;
}

export interface ItemOpts {
  /** Your user id, to leave "by you" out. */
  me?: string | null;
  now?: Date;
}

export function toFileItem(it: DriveItem, date: DateField = "added", opts: ItemOpts = {}): FileItem {
  const dateText = date === "trashed" && it.trashedAt ? trashText(it, opts.me, opts.now ?? new Date()) : undefined;
  if (it.kind === "folder") {
    return {
      id: keyOf(it),
      name: it.name,
      kind: "folder",
      files: it.stats?.files,
      size: it.stats?.bytes,
      pieces: it.stats?.pieces,
      modified: date === "trashed" && it.trashedAt ? it.trashedAt : it.createdAt,
      dateText,
      starred: it.starred,
    };
  }
  return {
    id: keyOf(it),
    name: it.name,
    kind: kindOf(it.name),
    size: it.size,
    pieces: it.pieces,
    modified: date === "opened" && it.openedAt ? it.openedAt : date === "trashed" && it.trashedAt ? it.trashedAt : it.addedAt,
    dateText,
    uploader: it.uploader ? { name: it.uploader.name } : undefined,
    starred: it.starred,
  };
}

/** A file still going up, drawn as a row whose pieces fill in. */
export function uploadRow(t: Transfer): FileItem {
  const total = Math.max(1, t.pieces || piecesOf(t.size));
  // Sent pieces are solid, the one in flight breathes, a failed one turns warm, the rest wait.
  const states: PieceState[] = Array.from({ length: total }, (_, i) =>
    i < t.piecesDone ? "done" : i > t.piecesDone ? "pending" : t.status === "failed" ? "failed" : t.status === "running" ? "active" : "pending"
  );
  return { id: `upload:${t.id}`, name: t.name, kind: kindOf(t.name), size: t.size, pieces: total, pieceStates: states };
}

export function itemsByKey(items: readonly DriveItem[]): Map<string, DriveItem> {
  return new Map(items.map((it) => [keyOf(it), it]));
}

export function totals(items: readonly DriveItem[]): { files: number; bytes: number; pieces: number } {
  let files = 0;
  let bytes = 0;
  let pieces = 0;
  for (const it of items) {
    if (it.kind === "file") {
      files++;
      bytes += it.size;
      pieces += it.pieces;
    } else if (it.stats) {
      files += it.stats.files;
      bytes += it.stats.bytes;
      pieces += it.stats.pieces;
    }
  }
  return { files, bytes, pieces };
}

export function describe(items: readonly DriveItem[]): string {
  if (items.length === 1 && items[0]) return `“${items[0].name}”`;
  const folders = items.filter((i) => i.kind === "folder").length;
  const files = items.length - folders;
  if (folders && files) return `${items.length} items`;
  if (folders) return `${folders} folders`;
  return `${files} files`;
}

export function whoCanChange(it: DriveItem, driveOwner: string | null): string {
  if (it.canEdit) {
    return it.kind === "folder"
      ? "You can rename, move or delete this folder, and download it."
      : "You can rename, move or delete this file, and download it.";
  }
  const owner = driveOwner ?? "the drive's owner";
  if (it.kind === "file") {
    const up = it.uploader?.name;
    return up && up !== owner
      ? `Only ${up} or ${owner} can move, rename or delete it. You can download it.`
      : `Only ${owner} can move, rename or delete it. You can download it.`;
  }
  return `Only ${owner} can move, rename or delete it. You can download it.`;
}

export const isFile = (it: DriveItem): it is DriveFile => it.kind === "file";
export const isFolder = (it: DriveItem): it is DriveFolder => it.kind === "folder";
