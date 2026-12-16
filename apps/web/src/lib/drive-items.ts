// The body of the drive's batch routes (Trash, restore, delete for good,
// stars): { files?: string[], folders?: string[] }. No server imports.

export const MAX_ITEMS = 500;

export type Items = { files: string[]; folders: string[] };

/** Reads { files?, folders? }: arrays of ids, 1 to 200 characters each, at most 500 in all, duplicates dropped. */
export function parseItems(body: unknown): { ok: true; items: Items } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "Send { files: [...], folders: [...] }" };
  const b = body as { files?: unknown; folders?: unknown };
  const read = (v: unknown): string[] | null => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || !v.every((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 200)) return null;
    return [...new Set(v)];
  };
  const files = read(b.files);
  const folders = read(b.folders);
  if (!files || !folders) return { ok: false, error: "files and folders must be lists of ids" };
  if (files.length + folders.length === 0) return { ok: false, error: "Send at least one file or folder" };
  if (files.length + folders.length > MAX_ITEMS) return { ok: false, error: `At most ${MAX_ITEMS} items at once` };
  return { ok: true, items: { files, folders } };
}

/** An item a batch route didn't act on, and why. */
export interface Refusal {
  kind: "file" | "folder";
  id: string;
  status: number;
  error: string;
}
