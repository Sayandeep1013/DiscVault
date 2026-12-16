import type { DriveBackend, DriveFile, DriveFolder, FileStream, ItemRef } from "@discvault/drive";

/**
 * A whole folder, downloaded on the website (no desktop app): the browser's File System Access API
 * (`showDirectoryPicker`, Chromium) gives a folder on disk, the tree is made there, and each file
 * streams into its place through the backend's per-file download (openFile). Names are made safe
 * for Windows first. No React here.
 */

/* ------------------------------------------------------------------ names */

const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/g;
/**
 * Device names Windows reserves, with or without an extension (CON, con.txt, COM¹, LPT9.log), and
 * the ones Chromium's File System Access API refuses as well (CLOCK$, CONIN$, CONOUT$).
 */
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|clock\$|conin\$|conout\$)$/i;
const MAX = 255;

const trimEnd = (s: string) => s.replace(/[. ]+$/, "");

/** Cuts to `n` UTF-16 units without splitting a surrogate pair. */
function cut(s: string, n: number): string {
  if (s.length <= n) return s;
  const code = s.charCodeAt(n - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/** Splits "Act 1.mp4" into ["Act 1", ".mp4"]; a leading dot or a long tail isn't an extension. */
export function splitExt(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || name.length - dot > 16) return [name, ""];
  return [name.slice(0, dot), name.slice(dot)];
}

/**
 * A file or folder name Windows can save: forbidden characters (< > : " / \ | ? * and control
 * characters) become "_", trailing dots and spaces go, reserved device names get "_" after the
 * name part (CON.txt → CON_.txt), nothing becomes "_", and the result fits 255 characters, keeping
 * the extension.
 */
export function windowsSafeName(name: string): string {
  let n = trimEnd(name.replace(FORBIDDEN, "_"));
  if (!n) return "_";
  // Windows reads a device name up to the first dot, ignoring spaces before it.
  const dot = n.indexOf(".");
  const head = dot < 0 ? n : n.slice(0, dot);
  if (RESERVED.test(head.trimEnd())) n = `${head.trimEnd()}_${dot < 0 ? "" : n.slice(dot)}`;
  if (n.length > MAX) {
    const [stem, ext] = splitExt(n);
    n = `${trimEnd(cut(stem, MAX - ext.length)) || "_"}${ext}`;
    if (n.length > MAX) n = trimEnd(cut(n, MAX)) || "_";
  }
  return n;
}

/** "name (2).ext": the n-th copy of a name, still within 255 characters (the desktop engine's rule). */
export function numbered(name: string, n: number): string {
  const [stem, ext] = splitExt(name);
  const tag = ` (${n})`;
  return `${cut(stem, Math.max(1, MAX - tag.length - ext.length))}${tag}${ext}`;
}

/** `name`, or "name (2).ext", "name (3).ext"… so it's unique in `taken` (compared ignoring case). Adds it. */
export function uniqueIn(taken: Set<string>, name: string): string {
  let out = name;
  for (let i = 2; taken.has(out.toLowerCase()); i++) out = numbered(name, i);
  taken.add(out.toLowerCase());
  return out;
}

/**
 * Why Chromium's File System Access API won't write a file of this name, or null. Its rule
 * (IsSafePathComponent, after net::IsSafePortablePathComponent) also refuses Windows' shell files
 * and shortcuts: desktop.ini, Thumbs.db, and the .lnk, .url, .scf and {CLSID} extensions. Those
 * are skipped, with this reason; device names and bad characters are renamed by windowsSafeName.
 */
export function refusedName(name: string): string | null {
  const n = name.toLowerCase();
  if (n === "desktop.ini" || n === "thumbs.db") return "Browsers don't save Windows' own folder files (desktop.ini, Thumbs.db)";
  const ext = n.slice(n.lastIndexOf(".") + 1);
  if (n.includes(".") && (ext === "lnk" || ext === "url" || ext === "scf" || /^\{.*\}$/.test(ext)))
    return "Browsers don't save shortcut files (.lnk, .url, .scf). The desktop app does";
  return null;
}

/* ------------------------------------------------------------------ plan */

export interface PlannedFile {
  ref: ItemRef;
  /** The name it gets on disk (made safe, unique in its folder). */
  name: string;
  /** Folders on disk from the chosen one down, the downloaded folder's own name first. */
  dir: string[];
  size: number;
  /** Where it is in the drive, as people read it ("Book 1/Session 2/Act 3.mp4"). */
  from: string;
}

export interface DownloadPlan {
  /** The folder's name on disk. */
  root: string;
  /** Every folder to make, parents first, the root's own segment included (empty ones too). */
  dirs: string[][];
  files: PlannedFile[];
  bytes: number;
  /** Folders inside the downloaded one. */
  folders: number;
  /** Names changed to fit Windows. */
  renamed: number;
  /** Files the browser won't save (shortcuts, desktop.ini): left out, with why. */
  skipped: Array<{ from: string; reason: string }>;
}

/** The tree under `folder` with names safe to save, from the backend (filesIn, else one list per folder). */
export async function planFolderDownload(backend: DriveBackend, folder: DriveFolder): Promise<DownloadPlan> {
  const all = await backend.folders(folder.driveId);
  const byId = new Map(all.map((f) => [f.id, f]));
  const kids = new Map<string, DriveFolder[]>();
  for (const f of all) {
    if (!f.parentId) continue;
    const list = kids.get(f.parentId) ?? [];
    list.push(f);
    kids.set(f.parentId, list);
  }
  // The subtree, parents before children.
  const inside: DriveFolder[] = [];
  const walk = (id: string) => {
    for (const k of (kids.get(id) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      inside.push(k);
      walk(k.id);
    }
  };
  walk(folder.id);

  let files: DriveFile[];
  if (backend.filesIn) files = await backend.filesIn({ driveId: folder.driveId, folderId: folder.id });
  else {
    files = [];
    for (const f of [folder, ...inside]) files.push(...(await backend.list({ view: "folder", driveId: folder.driveId, folderId: f.id })).files);
  }

  let renamed = 0;
  const safe = (name: string, folder = false) => {
    let s = windowsSafeName(name);
    // A folder can't be skipped like a file: one the browser refuses gets "_" on the end.
    if (folder && refusedName(s)) s = windowsSafeName(`${s}_`);
    if (s !== name) renamed++;
    return s;
  };
  const root = safe(folder.name, true);
  const taken = new Map<string, Set<string>>();
  const takenIn = (id: string) => {
    let t = taken.get(id);
    if (!t) {
      t = new Set();
      taken.set(id, t);
    }
    return t;
  };
  const diskPath = new Map<string, string[]>([[folder.id, [root]]]);
  const dirs: string[][] = [[root]];
  for (const f of inside) {
    const parent = diskPath.get(f.parentId ?? "") ?? [root];
    const name = uniqueIn(takenIn(f.parentId ?? folder.id), safe(f.name, true));
    const p = [...parent, name];
    diskPath.set(f.id, p);
    dirs.push(p);
  }
  const relOf = (f: DriveFile) => {
    const names: string[] = [];
    for (let cur = f.folderId ? byId.get(f.folderId) : undefined; cur && cur.id !== folder.id; cur = cur.parentId ? byId.get(cur.parentId) : undefined) names.unshift(cur.name);
    return [...names, f.name].join("/");
  };
  const skipped: DownloadPlan["skipped"] = [];
  const planned: PlannedFile[] = files
    .filter((f) => f.folderId && diskPath.has(f.folderId))
    .filter((f) => {
      const why = refusedName(f.name);
      if (why) skipped.push({ from: relOf(f), reason: why });
      return !why;
    })
    .sort((a, b) => relOf(a).localeCompare(relOf(b), undefined, { numeric: true }))
    .map((f) => ({
      ref: { kind: "file", id: f.id },
      name: uniqueIn(takenIn(f.folderId as string), safe(f.name)),
      dir: diskPath.get(f.folderId as string) as string[],
      size: f.size,
      from: relOf(f),
    }));
  return { root, dirs, files: planned, bytes: planned.reduce((n, f) => n + f.size, 0), folders: inside.length, renamed, skipped };
}

/* ------------------------------------------------------------------ writing */

/** The parts of the File System Access API this uses (FileSystemDirectoryHandle and friends). */
export interface DirHandle {
  readonly name?: string;
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileHandle>;
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>;
}
export interface FileHandle {
  createWritable(): Promise<WritableStream<Uint8Array>>;
}

export interface TreeProgress {
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  /** The file being written now. */
  current: PlannedFile | null;
}

export interface TreeResult {
  /** Saved; `name` is the one used on disk ("Act 1 (2).mp4" when "Act 1.mp4" was already there). */
  done: PlannedFile[];
  failed: Array<{ file: PlannedFile; error: string }>;
  /** Stopped by the signal: the file being written was removed, the finished ones stay. */
  cancelled: boolean;
}

const nameOf = (e: unknown) => (e as { name?: unknown } | null)?.name;
const isAbort = (e: unknown) => nameOf(e) === "AbortError";
const isMissing = (e: unknown) => nameOf(e) === "NotFoundError";
// DOMException isn't always an Error subclass (other realms, older engines): go by shape.
const words = (e: unknown) => {
  const m = (e as { message?: unknown } | null)?.message;
  return typeof m === "string" && m ? m : String(e);
};

/** Does this browser let a page save into a folder (Chrome, Edge)? */
export function canSaveFolders(w: unknown = typeof window === "undefined" ? undefined : window): boolean {
  return !!w && typeof (w as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";
}

/** Is there anything (file or folder) called `name` in `dir`? Asks without creating. */
async function exists(dir: DirHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (e) {
    if (!isMissing(e)) return true; // TypeMismatchError: a folder has that name
  }
  try {
    await dir.getDirectoryHandle(name);
    return true;
  } catch (e) {
    return !isMissing(e);
  }
}

/** `name`, or "name (2)", "name (3)"… the first one not already in `dir`. Nothing is overwritten. */
export async function freeName(dir: DirHandle, name: string): Promise<string> {
  let out = name;
  for (let i = 2; await exists(dir, out); i++) out = numbered(name, i);
  return out;
}

/** The plan under another top folder name ("The Series (2)" when "The Series" is already there). */
export function withRoot<P extends Pick<DownloadPlan, "dirs" | "files">>(plan: P, root: string): P {
  const swap = (segs: string[]) => [root, ...segs.slice(1)];
  return { ...plan, dirs: plan.dirs.map(swap), files: plan.files.map((f) => ({ ...f, dir: swap(f.dir) })) };
}

/**
 * Makes the plan's folders under `dir`, then writes its files one at a time, each streamed from
 * `openFile`. It never overwrites: a file already there keeps its place and the new one is saved
 * beside it as "name (2).ext". (Pick the top folder with freeName first, so a download goes into a
 * folder of its own.) A file that fails, or whose folder couldn't be made, is reported and the rest
 * carry on. Aborting `signal` stops the write in progress and removes that half-written file; the
 * finished ones stay. Only files this run made are ever removed.
 */
export async function downloadTree(
  dir: DirHandle,
  plan: Pick<DownloadPlan, "dirs" | "files">,
  opts: {
    openFile: (ref: ItemRef, signal?: AbortSignal) => Promise<FileStream>;
    signal?: AbortSignal;
    onProgress?: (p: TreeProgress) => void;
  }
): Promise<TreeResult> {
  const { signal } = opts;
  const handles = new Map<string, Promise<DirHandle>>([["", Promise.resolve(dir)]]);
  const dirAt = (segs: string[]): Promise<DirHandle> => {
    const key = segs.join("/");
    let h = handles.get(key);
    if (!h) {
      const parent = dirAt(segs.slice(0, -1));
      h = parent.then((p) => p.getDirectoryHandle(segs[segs.length - 1] as string, { create: true }));
      h.catch(() => {}); // a folder that can't be made fails only the files inside it
      handles.set(key, h);
    }
    return h;
  };

  const result: TreeResult = { done: [], failed: [], cancelled: false };
  const bytesTotal = plan.files.reduce((n, f) => n + f.size, 0);
  let bytesDone = 0;
  const progress = (current: PlannedFile | null, extra = 0) =>
    opts.onProgress?.({ filesDone: result.done.length, filesTotal: plan.files.length, bytesDone: bytesDone + extra, bytesTotal, current });

  // Empty folders too. One that can't be made is reported through the files inside it.
  for (const d of plan.dirs) {
    if (signal?.aborted) break;
    await dirAt(d).catch(() => {});
  }

  for (const file of plan.files) {
    if (signal?.aborted) {
      result.cancelled = true;
      break;
    }
    progress(file);
    let parent: DirHandle | null = null;
    let made: string | null = null; // the file this run made, once made: the only kind ever removed
    let src: FileStream | null = null;
    let piped = false;
    try {
      parent = await dirAt(file.dir);
      src = await opts.openFile(file.ref, signal);
      const name = await freeName(parent, file.name);
      const handle = await parent.getFileHandle(name, { create: true });
      made = name;
      const out = await handle.createWritable();
      const expected = src.size ?? file.size;
      let got = 0;
      const counted = src.stream.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, c) {
            got += chunk.byteLength;
            progress(file, Math.min(got, file.size || got));
            c.enqueue(chunk);
          },
          flush() {
            // Short or long: don't keep a file that isn't what was stored.
            if (got !== expected) throw new Error(`Only ${got} of ${expected} bytes arrived`);
          },
        })
      );
      piped = true;
      await counted.pipeTo(out, signal ? { signal } : {});
      bytesDone += file.size;
      result.done.push(name === file.name ? file : { ...file, name });
      progress(null);
    } catch (e) {
      // Until the stream is cancelled, the server keeps fetching pieces from Discord.
      if (src && !piped) await src.stream.cancel().catch(() => {});
      if (made && parent) await parent.removeEntry(made).catch(() => {});
      if (signal?.aborted || isAbort(e)) {
        result.cancelled = true;
        break;
      }
      result.failed.push({ file, error: words(e) });
    }
  }
  return result;
}
