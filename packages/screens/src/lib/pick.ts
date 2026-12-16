import type { UploadSource } from "@discvault/drive";

/** One file of an upload, with its path relative to where the upload goes ("The Series/Book 1/Act 1.mp4"). */
export interface UploadEntry {
  path: string;
  size: number;
  source: UploadSource;
}

/** Native pickers. The website uses the browser's; the desktop app passes its own. */
export interface Pickers {
  files(): Promise<UploadEntry[] | null>;
  folder(): Promise<UploadEntry[] | null>;
  /**
   * Paths dropped from Explorer (backend.onNativeDrop), walked into entries: a folder brings its
   * tree ("The Series/Book 1/Act 1.mp4") and its empty folders, every file its size. Required
   * with a backend that has onNativeDrop: without it a drop is refused (a path alone can't say
   * whether it's a folder, or how big it is).
   */
  fromPaths?(paths: string[]): Promise<DroppedTree>;
}

/** What a drop holds: the files, every folder (empty ones too), and whether any folder came. */
export interface DroppedTree {
  entries: UploadEntry[];
  folders: string[];
  hasFolders: boolean;
}

/** "D:\\Videos\\Act 1.mp4" → "Act 1.mp4". */
export const baseName = (path: string): string => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/** Why a native drop can't be read: the host passed no Pickers.fromPaths. */
export const NO_PATH_WALK = "This app can't read dropped files yet. Use Upload files or Upload a folder instead.";

/** Dropped paths as entries, through the host's walk. Refuses without one (never 0-byte guesses). */
export async function entriesFromPaths(paths: readonly string[], pickers: Pickers): Promise<DroppedTree> {
  if (!pickers.fromPaths) throw new Error(NO_PATH_WALK);
  return pickers.fromPaths([...paths]);
}

/**
 * How many folder views take Explorer drops right now, per backend: with none on screen (Starred,
 * Settings…), DriveApp says where to drop instead.
 */
export const nativeDropTargets = new WeakMap<object, number>();

function pick(dir: boolean): Promise<UploadEntry[] | null> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") return resolve(null);
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (dir) {
      input.setAttribute("webkitdirectory", "");
      input.setAttribute("directory", "");
    }
    input.style.display = "none";
    input.addEventListener("change", () => {
      const files = Array.from(input.files ?? []);
      input.remove();
      resolve(
        files.length
          ? files.map((f) => ({
              path: (dir && (f as File & { webkitRelativePath?: string }).webkitRelativePath) || f.name,
              size: f.size,
              source: { kind: "file", file: f },
            }))
          : null
      );
    });
    input.addEventListener("cancel", () => {
      input.remove();
      resolve(null);
    });
    document.body.appendChild(input);
    input.click();
  });
}

export const browserPickers: Pickers = {
  files: () => pick(false),
  folder: () => pick(true),
};

interface FsEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?(ok: (f: File) => void, fail: (e: unknown) => void): void;
  createReader?(): { readEntries(ok: (e: FsEntry[]) => void, fail: (e: unknown) => void): void };
}

async function walk(entry: FsEntry, prefix: string, out: UploadEntry[], dirs: string[]): Promise<void> {
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((ok, fail) => entry.file?.(ok, fail));
    out.push({ path, size: file.size, source: { kind: "file", file } });
    return;
  }
  if (entry.isDirectory && entry.createReader) {
    dirs.push(path);
    const reader = entry.createReader();
    // readEntries answers in batches of up to 100: keep reading until it's empty.
    for (;;) {
      const batch = await new Promise<FsEntry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) break;
      for (const child of batch) await walk(child, path, out, dirs);
    }
  }
}

/** Files and folders dropped from the desktop, walked into entries (folders keep their tree). */
export async function entriesFromDrop(dt: DataTransfer): Promise<DroppedTree> {
  const out: UploadEntry[] = [];
  const dirs: string[] = [];
  const items = Array.from(dt.items ?? []);
  const roots: FsEntry[] = [];
  for (const i of items) {
    if (i.kind !== "file") continue;
    const getEntry = (i as unknown as { webkitGetAsEntry?: () => unknown }).webkitGetAsEntry;
    const e = getEntry ? (getEntry.call(i) as FsEntry | null) : null;
    if (e) roots.push(e);
  }
  if (roots.length) {
    for (const r of roots) await walk(r, "", out, dirs);
  } else {
    for (const f of Array.from(dt.files ?? [])) out.push({ path: f.name, size: f.size, source: { kind: "file", file: f } });
  }
  return { entries: out, folders: dirs, hasFolders: dirs.length > 0 };
}

/** The tree of an upload, for the confirmation step: every folder with its file count and size. */
export interface TreeSummary {
  name: string;
  path: string;
  files: number;
  bytes: number;
  folders: number;
  children: TreeSummary[];
}

export function summarizeUpload(entries: readonly UploadEntry[], emptyFolders: readonly string[] = []): TreeSummary {
  const root: TreeSummary = { name: "", path: "", files: 0, bytes: 0, folders: 0, children: [] };
  const nodeFor = (dir: string): TreeSummary => {
    let node = root;
    let acc = "";
    for (const part of dir.split("/").filter(Boolean)) {
      acc = acc ? `${acc}/${part}` : part;
      let next = node.children.find((c) => c.name === part);
      if (!next) {
        next = { name: part, path: acc, files: 0, bytes: 0, folders: 0, children: [] };
        node.children.push(next);
      }
      node = next;
    }
    return node;
  };
  for (const d of emptyFolders) nodeFor(d);
  for (const e of entries) {
    const i = e.path.lastIndexOf("/");
    nodeFor(i < 0 ? "" : e.path.slice(0, i));
  }
  // Counts include everything below.
  for (const e of entries) {
    let node = root;
    root.files++;
    root.bytes += e.size;
    const parts = e.path.split("/").filter(Boolean).slice(0, -1);
    for (const part of parts) {
      const next = node.children.find((c) => c.name === part);
      if (!next) break;
      next.files++;
      next.bytes += e.size;
      node = next;
    }
  }
  const countFolders = (n: TreeSummary): number => {
    n.folders = n.children.reduce((s, c) => s + 1 + countFolders(c), 0);
    return n.folders;
  };
  countFolders(root);
  const sort = (n: TreeSummary) => {
    n.children.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }));
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}
