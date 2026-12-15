// The library as a catalogue: files of one server, shown by folder, with a
// breadcrumb and search. Pure functions, no server imports: the pages and the
// tests use them alike.

export interface CatalogueFile {
  fileId: string;
  title: string;
  originalFilename: string;
  _serverId?: string | null;
  _folder?: string;
  _uploader?: { id: string; name: string } | null;
}

/**
 * The rail entry for your files that are in none of your listed servers: old
 * files whose guild has no server, and your own files in a server you left or
 * were removed from (you still see, download and delete what you uploaded).
 */
export const OTHER_FILES = "other";

/** A server on the rail (the API's Server, or the "Other files" entry). */
export interface RailServer {
  id: string;
  name: string;
  role: "owner" | "member";
  fileCount: number;
  totalBytes?: number;
  memberCount?: number;
  guildId?: string;
  /** An active webhook vault of yours there (the desktop app's uploads; 100 MB cap on the website) */
  canUpload?: boolean;
  /** The website can upload here: a webhook vault or a bot of yours */
  canUploadFromWeb?: boolean;
}

/** A server the website can upload into, for the upload window. */
export interface UploadTargetServer {
  id: string;
  guildId: string;
  name: string;
  /** Uploads go through the webhook vault (100 MB per file) rather than a bot */
  viaWebhook: boolean;
}

/** The servers the website can upload into, in rail order. */
export function uploadTargets(servers: RailServer[]): UploadTargetServer[] {
  return servers
    .filter((s) => s.id !== OTHER_FILES && s.canUploadFromWeb === true && !!s.guildId)
    .map((s) => ({ id: s.id, guildId: s.guildId!, name: s.name, viaWebhook: s.canUpload === true }));
}

/**
 * Where the upload window starts: the open server when it takes uploads, else
 * the only one that does. Null when it must be picked (several, and the open
 * one is "Other files"), or there is none.
 */
export function defaultUploadTarget(targets: UploadTargetServer[], selectedId: string | null): UploadTargetServer | null {
  return targets.find((t) => t.id === selectedId) ?? (targets.length === 1 ? targets[0]! : null);
}

/** Shown instead of the drop zone when the open server takes no uploads from you. */
export const NO_UPLOAD_HERE_MESSAGE =
  "You can download from this server. To upload, connect a channel in its Discord server (Settings → Change channel).";

/** The open server is a real one where the website can't upload: the window says why instead. */
export function uploadBlocked(selected: RailServer | null): boolean {
  return !!selected && selected.id !== OTHER_FILES && selected.canUploadFromWeb === false;
}

/** A file that belongs under "Other files": no server, or a server that isn't on your rail. */
export function isOtherFile(f: CatalogueFile, listedServerIds: ReadonlySet<string>): boolean {
  return !f._serverId || !listedServerIds.has(f._serverId);
}

/** The rail: your servers, plus "Other files" when some of your files are in none of them. */
export function railServers(servers: RailServer[], files: CatalogueFile[]): RailServer[] {
  const listed = new Set(servers.map((s) => s.id));
  const others = files.filter((f) => isOtherFile(f, listed));
  return others.length > 0
    ? [...servers, { id: OTHER_FILES, name: "Other files", role: "member", fileCount: others.length }]
    : servers;
}

/** Up to two letters for a server's round button: "Film club" is "FC". */
export function initials(name: string): string {
  const words = name.trim().split(/[\s_\-.]+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0]!, words[1]!].map((w) => Array.from(w)[0] ?? "") : Array.from(words[0] ?? "?").slice(0, 2);
  return letters.join("").toUpperCase() || "?";
}

/** One rail entry's files. `servers` is the rail's server list, so "Other files" knows what isn't on it. */
export function filesOfServer<T extends CatalogueFile>(files: T[], serverId: string, servers: Array<{ id: string }>): T[] {
  if (serverId !== OTHER_FILES) return files.filter((f) => f._serverId === serverId);
  const listed = new Set(servers.map((s) => s.id));
  return files.filter((f) => isOtherFile(f, listed));
}

/** "Movies/2024" as crumbs: All files, Movies, 2024. */
export function breadcrumb(path: string): Array<{ name: string; path: string }> {
  const parts = path.split("/").filter(Boolean);
  return [{ name: "All files", path: "" }, ...parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") }))];
}

const inside = (folder: string, path: string) => (path === "" ? true : folder === path || folder.startsWith(`${path}/`));

/**
 * What one folder shows: the folders directly in it (with how many files each
 * holds, at any depth) and the files directly in it.
 */
export function folderView<T extends CatalogueFile>(
  files: T[],
  path: string
): { folders: Array<{ name: string; path: string; count: number }>; files: T[] } {
  const counts = new Map<string, number>();
  const here: T[] = [];
  for (const f of files) {
    const folder = f._folder ?? "";
    if (folder === path) {
      here.push(f);
      continue;
    }
    if (!inside(folder, path)) continue;
    const rest = path === "" ? folder : folder.slice(path.length + 1);
    const name = rest.split("/")[0]!;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const folders = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => ({ name, path: path === "" ? name : `${path}/${name}`, count }));
  return { folders, files: here };
}

/** Search a server's files in every folder: title, file name, ID, uploader or folder. */
export function searchFiles<T extends CatalogueFile>(files: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return files;
  return files.filter((f) =>
    [f.title, f.originalFilename, f.fileId, f._uploader?.name ?? "", f._folder ?? ""].some((s) => s.toLowerCase().includes(q))
  );
}

/** Every folder in use, with the folders above it, sorted: for the folder picker. */
export function allFolders(files: CatalogueFile[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const parts = (f._folder ?? "").split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

/** The code in an invite link or a bare code, or null. */
export function inviteCodeFrom(input: string): string | null {
  const m = /^(?:.*\/join\/)?([A-Za-z0-9_-]{12})\/?$/.exec(input.trim());
  return m ? m[1]! : null;
}
