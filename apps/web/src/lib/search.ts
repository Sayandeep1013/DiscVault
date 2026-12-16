// Search (F5): reading the query string, and the type filters as SQL. No
// server imports. The query itself runs in drive-db.ts (searchDrive).

export const SEARCH_TYPES = ["folder", "file", "video", "audio", "image", "document", "archive"] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];

export const MAX_SEARCH_LIMIT = 200;
export const MAX_QUERY_LENGTH = 200;

export interface SearchQuery {
  /** Trimmed; may be empty when a filter is given */
  q: string;
  type: SearchType | null;
  serverId: string | null;
  /** A user id: files they uploaded, folders they made */
  uploader: string | null;
  /** ISO times: added on or after / before */
  after: string | null;
  before: string | null;
  minSize: number | null;
  maxSize: number | null;
  limit: number;
}

function isoOf(v: string | null): string | null | undefined {
  if (v === null || v === "") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

function sizeOf(v: string | null): number | null | undefined {
  if (v === null || v === "") return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/**
 * Reads ?q=&type=&serverId=&uploader=&after=&before=&minSize=&maxSize=&limit=.
 * Dates are anything Date.parse reads ("2026-12-01" is midnight UTC); sizes
 * are bytes. A query or at least one filter is needed.
 */
export function parseSearch(params: URLSearchParams): { ok: true; query: SearchQuery } | { ok: false; error: string } {
  const q = (params.get("q") ?? "").trim();
  if (Array.from(q).length > MAX_QUERY_LENGTH) return { ok: false, error: `Search for at most ${MAX_QUERY_LENGTH} characters` };
  const typeRaw = params.get("type");
  const type = typeRaw === null || typeRaw === "" ? null : (SEARCH_TYPES as readonly string[]).includes(typeRaw) ? (typeRaw as SearchType) : undefined;
  if (type === undefined) return { ok: false, error: `type is one of ${SEARCH_TYPES.join(", ")}` };
  const after = isoOf(params.get("after"));
  const before = isoOf(params.get("before"));
  if (after === undefined || before === undefined) return { ok: false, error: "after and before must be dates" };
  const minSize = sizeOf(params.get("minSize"));
  const maxSize = sizeOf(params.get("maxSize"));
  if (minSize === undefined || maxSize === undefined) return { ok: false, error: "minSize and maxSize are numbers of bytes" };
  const limitRaw = params.get("limit");
  const limit = limitRaw === null || limitRaw === "" ? 50 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    return { ok: false, error: `limit is 1 to ${MAX_SEARCH_LIMIT}` };
  }
  const serverId = params.get("serverId") || null;
  const uploader = params.get("uploader") || null;
  if (!q && !type && !serverId && !uploader && !after && !before && minSize === null && maxSize === null) {
    return { ok: false, error: "Type something to search for, or pick a filter" };
  }
  return { ok: true, query: { q, type, serverId, uploader, after, before, minSize, maxSize, limit } };
}

/** `text` as a LIKE pattern that matches it anywhere, with %, _ and \ taken literally. */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const DOCUMENT_MIMES = [
  "application/pdf", "application/msword", "application/rtf", "application/epub+zip",
  "application/vnd.oasis.opendocument.text", "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
];
const ARCHIVE_MIMES = [
  "application/zip", "application/x-zip-compressed", "application/x-7z-compressed", "application/x-rar-compressed",
  "application/vnd.rar", "application/gzip", "application/x-gzip", "application/x-tar", "application/x-bzip2", "application/x-xz",
];
const list = (xs: string[]) => xs.map((x) => `'${x}'`).join(", ");

/**
 * SQL on files f for a type filter (fixed text, no user input). Null: no
 * condition. "folder" matches no file.
 */
export function fileTypeCondition(type: SearchType | null): string | null {
  switch (type) {
    case null:
    case "file":
      return null;
    case "folder":
      return "false";
    case "video":
      return "f.mime_type LIKE 'video/%'";
    case "audio":
      return "f.mime_type LIKE 'audio/%'";
    case "image":
      return "f.mime_type LIKE 'image/%'";
    case "document":
      return `(f.mime_type LIKE 'text/%' OR f.mime_type LIKE 'application/vnd.openxmlformats-officedocument.%'
        OR f.mime_type LIKE 'application/vnd.ms-%' OR f.mime_type IN (${list(DOCUMENT_MIMES)}))`;
    case "archive":
      return `f.mime_type IN (${list(ARCHIVE_MIMES)})`;
  }
}

/** Whether folders can match these filters at all (they have no type or size). */
export function foldersCanMatch(q: SearchQuery): boolean {
  return (q.type === null || q.type === "folder") && q.minSize === null && q.maxSize === null;
}
