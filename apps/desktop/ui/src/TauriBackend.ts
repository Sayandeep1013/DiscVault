import {
  type Account,
  type AccountCatalogue,
  type ActionResult,
  type AllAccountsListing,
  type AppSettings,
  type Capabilities,
  type ConnectionState,
  type Drive,
  type DriveBackend,
  DriveError,
  type DriveEvent,
  type DriveFile,
  type DriveFolder,
  type DriveId,
  type DropPosition,
  type FolderRef,
  type Invite,
  type InvitePreview,
  type ItemRef,
  type Listing,
  type Member,
  mergeAccounts,
  type NativeDrop,
  type NewInvite,
  PIECE_SIZE,
  type Place,
  type SearchHit,
  type SearchQuery,
  type SignedInAccount,
  type Transfer,
  type UpdateStatus,
  type UploadItem,
  type UploadPlan,
  type UploadPlanRequest,
  type UploadSource,
  type UserId,
} from "@discvault/drive";
import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { AccountBatch } from "./generated/AccountBatch";
import type { AccountRow } from "./generated/AccountRow";
import type { AccountTag } from "./generated/AccountTag";
import type { AccountTransfer } from "./generated/AccountTransfer";
import type { AppUpdate } from "./generated/AppUpdate";
import type { CmdError } from "./generated/CmdError";
import type { DriveEvent as EngineEvent } from "./generated/DriveEvent";
import type { FileRow } from "./generated/FileRow";
import type { ServerTile } from "./generated/ServerTile";
import type { Snapshot } from "./generated/Snapshot";
import type { TransferRow } from "./generated/TransferRow";

/*
 * The desktop's DriveBackend (ARCHITECTURE §1.3, @discvault/drive): Tauri
 * commands into the Rust engine and one Channel for its events.
 *
 * Covered: the account, drives and folders as the engine's library shows
 * them, folder listings, search by name, uploads by path (files, and folder
 * trees planned here from the library), single-file downloads into the
 * download folder, cancel and retry, transfer and change events, Explorer
 * drops and Windows' pickers; several accounts at once (T4: the switcher, Add
 * account, sign out of one, All accounts); the app's settings and updates
 * (T5); whole folders up and down (T3). The rest of the interface (new,
 * renamed and moved folders and files, Trash, Starred, sharing) answers "not
 * in the desktop app yet" until the engine has those commands.
 *
 * Every signed-in account runs at once in the engine. The gate, library and
 * drives are the active account's; transfers are every account's, and a
 * transfer's id here carries its account (`<account>|<row>`), so Cancel and
 * Retry reach the account that has it even after a switch: two accounts can
 * both have `down:<fileId>`, and the engine won't guess.
 *
 * Desktop extras outside the interface: start(), signIn(), onSnapshot() for the
 * sign-in gate and the engine's notes, the screens' Pickers (pickFiles(),
 * pickFolder(), and fromPaths() for walking Explorer drops), and
 * uploadFolders() / downloadFolder() for whole folders.
 */

/**
 * Dropped paths walked by the shell (`walk_paths`): the shape of the screens'
 * DroppedTree, every file with its size and its path relative to the drop, every
 * folder (empty ones too). `skipped`: full paths left out (folder links, unreadable).
 */
export interface WalkedDrop {
  entries: { path: string; size: number; source: UploadSource }[];
  folders: string[];
  hasFolders: boolean;
  skipped: string[];
}

/** Tauri's physical pixels as the CSS pixels the page lays out in. */
function cssPosition(p: { x: number; y: number }): DropPosition {
  const ratio = window.devicePixelRatio || 1;
  return { x: p.x / ratio, y: p.y / ratio };
}

/** The drive for files in no shared server (an account without shared servers has only this one). */
export const OWN_DRIVE: DriveId = "";

const notYet = (what: string) => Promise.reject(new DriveError(`${what} isn't in the desktop app yet.`, 501));

function asError(e: unknown): DriveError {
  if (e && typeof e === "object" && "message" in e) {
    return new DriveError((e as CmdError).message, 400);
  }
  return new DriveError(String(e), 500);
}

/** Which exe this is (the shell's `about` command). */
export interface About {
  version: string;
  /** "release": DiscVault.exe, installed and updated. "preview": CI's DiscVaultNext.exe, its own profile. */
  edition: "release" | "preview";
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw asError(e);
  }
}

/** Between a transfer's account and its engine row id, in the ids the screens get. */
const SEP = "|";

/** The screens' id for an engine row (`up:…`, `down:…`) or folder batch (`batch:…`) of an account. */
export function transferId(account: string, row: string): string {
  return `${account}${SEP}${row}`;
}

/** Back to the account and the engine's id; an id without an account (older rows) is the active account's. */
export function splitTransferId(id: string): { account: string | null; row: string } {
  const i = id.indexOf(SEP);
  return i < 0 ? { account: null, row: id } : { account: id.slice(0, i), row: id.slice(i + 1) };
}

/** An engine update as the screens' UpdateStatus. `upToDate`: a check was asked for and found nothing newer. */
export function updateStatusOf(u: AppUpdate, version: string, upToDate: boolean): UpdateStatus {
  switch (u.kind) {
    case "idle":
      return { version, state: upToDate ? "up-to-date" : "idle" };
    case "checking":
      return { version, state: "checking" };
    case "downloading":
      return { version, state: "downloading", progress: Math.max(0, Math.min(1, u.value / 100)) };
    case "ready":
      return { version, state: "ready", latest: u.value };
    case "restarting":
      return { version, state: "ready" };
  }
}

/** An account row as the screens' SignedInAccount (what the engine doesn't know about it is left plain). */
function signedInOf(r: AccountRow, extra: { hasVault: boolean; hasDrives: boolean }): SignedInAccount {
  return { id: r.id, name: r.name, avatarUrl: r.avatar, uploadLimitBytes: null, active: r.active, ...extra };
}

function accountOf(t: AccountTag): Account {
  return { id: t.id, name: t.name, avatarUrl: t.avatar, hasVault: true, hasDrives: true, uploadLimitBytes: null };
}

/** One account's drive tiles as Drives, with counts from its files. */
function drivesOf(servers: ServerTile[], files: FileRow[]): Drive[] {
  const tiles = servers.length
    ? servers
    : [{ id: OWN_DRIVE, name: "Your files", owner: true, canUpload: true, members: 1, implicit: true }];
  return tiles.map((t): Drive => {
    const inIt = files.filter((f) => f.server === t.id || (t.implicit && f.server === ""));
    return {
      id: t.id,
      name: t.name,
      role: t.owner ? "owner" : "member",
      canUpload: t.canUpload,
      uploadLimitBytes: null,
      memberCount: t.members,
      fileCount: inIt.length,
      totalBytes: inIt.reduce((n, f) => n + f.size, 0),
      guildId: null,
    };
  });
}

/** What `account_catalogues` gives: one account's drives and files as last read. */
interface EngineCatalogue {
  account: AccountRow;
  drives: ServerTile[];
  files: FileRow[];
}

/** A whole-folder upload or download, to start again for Retry. */
type FolderRequest =
  | { kind: "up"; account: string | null; drive: DriveId; folder: string; paths: string[] }
  | { kind: "down"; account: string | null; drive: DriveId; folder: string; dest: string | null };

/** Bytes done so far, whatever the state. */
export function doneBytes(t: TransferRow): number {
  const st = t.state;
  switch (st.kind) {
    case "running":
    case "paused":
    case "failed":
    case "stopped":
      return st.done;
    case "removing":
      return Math.round(st.fraction * t.size);
    case "removeFailed":
      return 0;
  }
}

/** A folder's id: unique across drives. */
const folderId = (driveId: DriveId, path: string) => `${driveId}/${path}`;

function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

export class TauriBackend implements DriveBackend {
  readonly kind = "desktop" as const;
  readonly capabilities: Capabilities = {
    localPaths: true,
    background: true,
    multiAccount: true,
    folderDownload: true,
    updates: true,
  };

  /** "<ms> <event>" for each engine event, oldest first (CI's idle checks read it). */
  readonly received: string[] = [];
  private snapshot: Snapshot | null = null;
  private idleCheck: ReturnType<typeof setTimeout> | undefined;
  private firstSnapshot: Promise<Snapshot>;
  private gotFirst!: (s: Snapshot) => void;
  private channel: Channel<EngineEvent> | null = null;
  private listeners = new Set<(e: DriveEvent) => void>();
  private snapshotListeners = new Set<(s: Snapshot) => void>();
  /** Transfers Cancel was pressed for: their end is "cancelled", not "done". */
  private cancelled = new Set<string>();
  private dropHandlers = new Set<(e: NativeDrop) => void>();
  private dropListening: Promise<() => void> | null = null;
  /** Every engine event as it came (addAccount and switchAccount wait on them). */
  private rawListeners = new Set<(e: EngineEvent) => void>();
  /** Folder batches by their screens' id, to start again for Retry. */
  private folderRequests = new Map<string, FolderRequest>();
  /** Batches whose end was already sent (a batch stays in the snapshot when over). */
  private batchesEnded = new Set<string>();
  private aboutP: Promise<About> | null = null;
  /** Check now was pressed, and nothing newer has turned up since. */
  private checkAsked = false;
  /** The installed version, once `about` has answered ("" before). */
  private version = "";

  constructor() {
    this.firstSnapshot = new Promise((resolve) => {
      this.gotFirst = resolve;
    });
  }

  /* ------------------------------------------------------------ desktop */

  /** Once at launch (a reopened window calls it too; the engine starts once). */
  start(): Promise<void> {
    this.open();
    return call("start");
  }

  /** The browser sign-in (loopback + PKCE). The account arrives as an event. */
  signIn(): Promise<void> {
    return call("sign_in");
  }

  /** Version and edition, for the header and the sign-in texts. */
  about(): Promise<About> {
    this.aboutP ??= call<About>("about").then((a) => {
      this.version = a.version;
      return a;
    });
    return this.aboutP;
  }

  /** Choose the vault channel in the browser (first run, before the library). */
  pickChannel(): Promise<void> {
    return call("pick_channel");
  }

  /** Install the downloaded update: the app quits and starts again. */
  restartToUpdate(): Promise<void> {
    return call("restart_to_update");
  }

  /** The engine's own view (sign-in gate, status line), on every change. */
  onSnapshot(listener: (s: Snapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    this.open();
    if (this.snapshot) listener(this.snapshot);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  /**
   * Explorer drops with full paths, folders included, through Tauri's
   * drag-drop event (HTML5 drop inside the page is off while it's on).
   */
  onNativeDrop(handler: (e: NativeDrop) => void): () => void {
    this.dropHandlers.add(handler);
    if (!this.dropListening) {
      this.dropListening = getCurrentWebview().onDragDropEvent((event) => {
        const p = event.payload;
        switch (p.type) {
          case "enter":
            this.dispatchDrop({ type: "enter", paths: p.paths, position: cssPosition(p.position) });
            break;
          case "drop":
            this.dispatchDrop({ type: "drop", paths: p.paths, position: cssPosition(p.position) });
            break;
          case "over":
            this.dispatchDrop({ type: "over", position: cssPosition(p.position) });
            break;
          default:
            this.dispatchDrop({ type: "leave" });
        }
      });
    }
    return () => {
      this.dropHandlers.delete(handler);
    };
  }

  /**
   * Dropped paths as a tree (Pickers.fromPaths in @discvault/screens): folders
   * walked by the shell, every file with its real size, empty folders kept.
   */
  fromPaths(paths: string[]): Promise<WalkedDrop> {
    return call<WalkedDrop>("walk_paths", { paths });
  }

  /** Windows' file picker (Pickers.files): each file with its size. null: cancelled. */
  async pickFiles(): Promise<WalkedDrop["entries"] | null> {
    const paths = await call<string[] | null>("pick_files");
    if (!paths?.length) return null;
    return (await this.fromPaths(paths)).entries;
  }

  /** Windows' folder picker (Pickers.folder): the folder's tree, relative to the folder's parent. null: cancelled. */
  async pickFolder(): Promise<WalkedDrop["entries"] | null> {
    const path = await call<string | null>("pick_folder");
    if (!path) return null;
    return (await this.fromPaths([path])).entries;
  }

  /** Hands a drop to the handlers: from the webview event, or from the CI test hook (main.tsx). */
  dispatchDrop(e: NativeDrop): void {
    for (const h of this.dropHandlers) h(e);
  }

  /* ------------------------------------------------------------ session */

  async me(): Promise<Account | null> {
    const s = await this.ready();
    if (!s.account) return null;
    const row = s.accounts.find((r) => r.active);
    return {
      id: row?.id ?? s.account.username,
      name: row?.name ?? s.account.username,
      avatarUrl: row?.avatar ?? null,
      hasVault: s.account.vault !== null,
      hasDrives: s.servers.length > 0,
      uploadLimitBytes: null,
    };
  }

  async ping(): Promise<boolean> {
    return true;
  }

  signInUrl(): string | null {
    return null;
  }

  /** Every account on this PC signs out (signOutAccount ends one). */
  async signOut(): Promise<void> {
    const rows = await call<AccountRow[]>("accounts");
    for (const r of rows) await call("sign_out_account", { account: r.id });
  }

  /* ----------------------------------------------------------- accounts */

  /** The accounts on this PC in sign-in order, the active one marked. */
  async accounts(): Promise<SignedInAccount[]> {
    const [rows, cats, s] = await Promise.all([
      call<AccountRow[]>("accounts"),
      call<EngineCatalogue[]>("account_catalogues"),
      this.ready(),
    ]);
    return rows.map((r) => {
      const cat = cats.find((c) => c.account.id === r.id);
      const hasVault = r.active && s.account ? s.account.vault !== null : (cat?.drives.some((d) => d.canUpload) ?? false);
      return signedInOf(r, { hasVault, hasDrives: (cat?.drives.length ?? 0) > 0 });
    });
  }

  /**
   * Discord sign-in in the browser for one more account; it becomes the active one. null: cancelled
   * (cancelAddAccount, or the browser closed). The engine says "adding: idle" just before
   * "accountAdded", so idle is only taken for a cancel when nothing follows it.
   */
  addAccount(): Promise<Account | null> {
    return new Promise((resolve, reject) => {
      let idle: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        off();
        if (idle !== undefined) clearTimeout(idle);
      };
      const off = this.onRaw((e) => {
        if (e.event === "accountAdded") {
          done();
          resolve(accountOf(e.data));
        } else if (e.event === "adding" && e.data.kind === "failed") {
          done();
          reject(new DriveError(e.data.message, 400));
        } else if (e.event === "adding" && e.data.kind === "idle" && idle === undefined) {
          idle = setTimeout(() => {
            off();
            resolve(null);
          }, 500);
        }
      });
      call("add_account").catch((err: unknown) => {
        done();
        reject(err);
      });
    });
  }

  /** Stops waiting for the browser: addAccount resolves null. */
  cancelAddAccount(): Promise<void> {
    return call("cancel_add_account");
  }

  /** Shows another account; resolves once the engine says it's the active one. Emits { type: "account" }. */
  switchAccount(id: UserId): Promise<void> {
    return this.untilAccounts(
      (rows) => rows.some((r) => r.id === id && r.active),
      () => call("switch_account", { account: id }),
    );
  }

  /** Signs one account out of this PC; the others stay. Emits { type: "account" } if it was the active one. */
  signOutAccount(id: UserId): Promise<void> {
    return this.untilAccounts(
      (rows) => !rows.some((r) => r.id === id),
      () => call("sign_out_account", { account: id }),
    );
  }

  /** Every account's drives together (Recent and Starred come with the engine's v2 catalogue). */
  async allAccounts(): Promise<AllAccountsListing> {
    const [cats, s] = await Promise.all([call<EngineCatalogue[]>("account_catalogues"), this.ready()]);
    const parts: AccountCatalogue[] = cats.map((c) => {
      const drives = drivesOf(c.drives, c.files);
      const hasVault = c.account.active && s.account ? s.account.vault !== null : c.drives.some((d) => d.canUpload);
      return { account: signedInOf(c.account, { hasVault, hasDrives: drives.length > 0 }), drives, recent: [], starred: [] };
    });
    return mergeAccounts(parts);
  }

  /* ----------------------------------------------------------- settings */

  /** Only the keys the engine has: the download folder and closing to the tray. */
  settings(): Promise<AppSettings> {
    return call<AppSettings>("settings");
  }

  setSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    return call<AppSettings>("set_settings", { patch });
  }

  /** Windows' folder picker. null: cancelled. */
  pickDownloadFolder(): Promise<string | null> {
    return call<string | null>("pick_download_folder");
  }

  async updates(): Promise<UpdateStatus> {
    const [about, s] = await Promise.all([this.about(), this.ready()]);
    return updateStatusOf(s.update, about.version, this.checkAsked);
  }

  /** Looks now; progress arrives as "update" events. */
  async checkForUpdates(): Promise<UpdateStatus> {
    await call("check_for_updates");
    this.checkAsked = true;
    const now = await this.updates();
    return now.state === "idle" || now.state === "up-to-date" ? { ...now, state: "checking" } : now;
  }

  installUpdate(): Promise<void> {
    return call("restart_to_update");
  }

  /* ---------------------------------------------------------- catalogue */

  async drives(): Promise<Drive[]> {
    const s = await this.ready();
    return drivesOf(s.servers, s.files);
  }

  /** The engine knows folders as paths on files, so these are the paths in use. */
  async folders(driveId: DriveId): Promise<DriveFolder[]> {
    const s = await this.ready();
    const paths = new Set<string>();
    for (const f of this.filesOf(s, driveId)) {
      for (let p = f.folder; p; p = parentPath(p)) paths.add(p);
    }
    return [...paths].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)).map((p) => this.folderOf(driveId, p));
  }

  async list(place: Place): Promise<Listing> {
    const s = await this.ready();
    if (place.view !== "folder") return { folders: [], files: [] }; // Starred, Recent and Trash: T3
    const at = place.folderId === null ? "" : place.folderId.slice(place.driveId.length + 1);
    const inDrive = this.filesOf(s, place.driveId);
    const sub = new Set<string>();
    for (const f of inDrive) {
      if (f.folder !== at && (at === "" || f.folder.startsWith(`${at}/`))) {
        const rest = at === "" ? f.folder : f.folder.slice(at.length + 1);
        const next = rest.split("/")[0] ?? rest;
        sub.add(at === "" ? next : `${at}/${next}`);
      }
    }
    return {
      folders: [...sub].sort().map((p) => this.folderOf(place.driveId, p)),
      files: inDrive.filter((f) => f.folder === at).map((f) => this.fileOf(place.driveId, f)),
    };
  }

  async search(query: SearchQuery): Promise<SearchHit[]> {
    const s = await this.ready();
    const q = query.q.trim().toLowerCase();
    if (!q) return [];
    const drives = await this.drives();
    const hits: SearchHit[] = [];
    for (const d of drives) {
      if (query.driveId !== undefined && query.driveId !== d.id) continue;
      for (const f of this.filesOf(s, d.id)) {
        if (f.name.toLowerCase().includes(q)) hits.push({ score: f.name.toLowerCase() === q ? 1 : 0.5, item: this.fileOf(d.id, f) });
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, query.limit ?? 50);
  }

  /* ------------------------------------------------------------ changes */

  createFolder(): Promise<DriveFolder> {
    return notYet("Making folders");
  }
  rename(): Promise<void> {
    return notYet("Renaming");
  }
  move(): Promise<ActionResult> {
    return notYet("Moving");
  }
  star(): Promise<ActionResult> {
    return notYet("Starring");
  }
  trash(): Promise<ActionResult> {
    return notYet("Trash");
  }
  restore(): Promise<ActionResult> {
    return notYet("Restoring");
  }
  deleteForever(): Promise<ActionResult> {
    return notYet("Deleting");
  }
  emptyTrash(): Promise<ActionResult> {
    return notYet("Emptying Trash");
  }

  /* ------------------------------------------------------------ sharing */

  members(): Promise<Member[]> {
    return notYet("Members");
  }
  invites(): Promise<Invite[]> {
    return notYet("Invites");
  }
  makeInvite(): Promise<NewInvite> {
    return notYet("Invites");
  }
  revokeInvite(): Promise<void> {
    return notYet("Invites");
  }
  removeMember(): Promise<void> {
    return notYet("Members");
  }
  previewInvite(): Promise<InvitePreview> {
    return notYet("Joining");
  }
  acceptInvite(): Promise<Drive> {
    return notYet("Joining");
  }

  /* ---------------------------------------------------------- transfers */

  /**
   * A folder upload announced (the screens' confirmation, then `upload`): where each file goes, and
   * which files are there already, from the library as the engine last read it. The engine keeps
   * folders as paths on files, so a folder comes to be with its first file; empty ones don't.
   */
  async planUpload(req: UploadPlanRequest): Promise<UploadPlan> {
    const s = await this.ready();
    const base = this.pathOf(req.to);
    const join = (a: string, b: string) => [a, b].filter(Boolean).join("/");
    const inDrive = this.filesOf(s, req.to.driveId);
    const had = new Set<string>();
    for (const f of inDrive) for (let p = f.folder; p; p = parentPath(p)) had.add(p.toLowerCase());
    const wanted = new Set<string>();
    const want = (folder: string) => {
      for (let p = folder; p && p !== base; p = parentPath(p)) wanted.add(p);
    };
    const files = req.files.map((f) => {
      const i = f.path.lastIndexOf("/");
      const folder = join(base, i < 0 ? "" : f.path.slice(0, i));
      const name = f.path.slice(i + 1);
      want(folder);
      const there = inDrive.find((x) => x.folder.toLowerCase() === folder.toLowerCase() && x.name.toLowerCase() === name.toLowerCase());
      return {
        path: f.path,
        name,
        folder,
        folderId: folder ? folderId(req.to.driveId, folder) : null,
        size: f.size,
        existing: there ? { fileId: there.id, size: there.size } : null,
      };
    });
    for (const d of req.folders ?? []) want(join(base, d));
    const folders = [...wanted]
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
      .map((p) => ({ id: folderId(req.to.driveId, p), path: p, created: !had.has(p.toLowerCase()) }));
    return {
      to: { ...req.to },
      folders,
      files,
      totals: {
        files: files.length,
        bytes: files.reduce((n, f) => n + f.size, 0),
        folders: folders.length,
        newFolders: folders.filter((f) => f.created).length,
      },
    };
  }

  /**
   * Uploads by path. `folder` is each item's folder in the drive (as on the web); items with the
   * same one go in one command, and the engine reads each file from disk itself. Returns the batch id.
   */
  async upload(to: FolderRef, items: UploadItem[]): Promise<string> {
    const groups = new Map<string, string[]>();
    for (const item of items) {
      if (item.source.kind !== "path") throw new DriveError("The desktop app uploads files by their paths.", 400);
      groups.set(item.folder, [...(groups.get(item.folder) ?? []), item.source.path]);
    }
    const account = this.activeId();
    for (const [folder, paths] of groups) {
      // the implicit drive: the engine's newest vault, at the top (as 0.1.x)
      await call("upload", to.driveId === OWN_DRIVE && folder === "" ? { paths, account } : { paths, server: to.driveId, folder, account });
    }
    return `batch-${Date.now()}`;
  }

  /**
   * Whole local folders (and loose files) into a drive's folder, keeping every folder: the engine's
   * folder upload (files already there are skipped, a stopped one carries on). Returns the transfer id.
   */
  uploadFolders(to: FolderRef, paths: string[]): Promise<string> {
    return this.startFolder({ kind: "up", account: this.activeId(), drive: to.driveId, folder: this.pathOf(to), paths });
  }

  /** A drive's folder (or the whole drive) as the same tree, in `dest` or else the download folder. */
  downloadFolder(at: FolderRef, dest: string | null = null): Promise<string> {
    return this.startFolder({ kind: "down", account: this.activeId(), drive: at.driveId, folder: this.pathOf(at), dest });
  }

  /**
   * Files go into the download folder (Settings), each under its own name or `name (2).ext`;
   * folders whole, as trees there. Progress arrives as transfer events.
   */
  async download(items: ItemRef[]): Promise<void> {
    const account = this.activeId();
    for (const it of items) {
      if (it.kind === "file") {
        await call<string>("download_file", { id: it.id, account });
      } else {
        const driveId = it.id.slice(0, it.id.indexOf("/"));
        await this.downloadFolder({ driveId, folderId: it.id });
      }
    }
  }

  cancel(transferId: string): Promise<void> {
    this.cancelled.add(transferId);
    const { account, row } = splitTransferId(transferId);
    if (row.startsWith("batch:")) return call("folder_cancel", { account, id: row.slice("batch:".length) });
    return call("cancel", { id: row, account });
  }

  /** A folder batch starts again (what's there is skipped); a single transfer, by its account. */
  async retry(transferId: string): Promise<void> {
    const req = this.folderRequests.get(transferId);
    if (req) {
      await this.startFolder(req);
      return;
    }
    const { account, row } = splitTransferId(transferId);
    await call("retry", { id: row, account });
  }

  /* --------------------------------------------------------------- push */

  connection(): ConnectionState {
    const s = this.snapshot;
    if (!s || s.status.kind === "updating") return "connecting";
    return "connected";
  }

  subscribe(listener: (e: DriveEvent) => void): () => void {
    this.listeners.add(listener);
    this.open();
    return () => {
      this.listeners.delete(listener);
    };
  }

  /* ------------------------------------------------------------ inside */

  /** The account shown now, as the engine last said. */
  private activeId(): string | null {
    return this.snapshot?.accounts.find((r) => r.active)?.id ?? null;
  }

  /** A folder's path in its drive ("" for the top). */
  private pathOf(at: FolderRef): string {
    return at.folderId === null ? "" : at.folderId.slice(at.driveId.length + 1);
  }

  private async startFolder(req: FolderRequest): Promise<string> {
    const id =
      req.kind === "up"
        ? await call<string>("folder_upload", { account: req.account, drive: req.drive, folder: req.folder, paths: req.paths })
        : await call<string>("folder_download", { account: req.account, drive: req.drive, folder: req.folder, dest: req.dest });
    const key = transferId(req.account ?? this.activeId() ?? "", `batch:${id}`);
    this.folderRequests.set(key, req);
    return key;
  }

  /** Every engine event as it comes, before the snapshot takes it in. */
  private onRaw(listener: (e: EngineEvent) => void): () => void {
    this.rawListeners.add(listener);
    this.open();
    return () => {
      this.rawListeners.delete(listener);
    };
  }

  /** Runs `act`, then waits (up to 10 s) for an accounts list that passes `done`. */
  private untilAccounts(done: (rows: AccountRow[]) => boolean, act: () => Promise<unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new DriveError("DiscVault didn't answer about the accounts.", 504));
      }, 10_000);
      const off = this.onRaw((e) => {
        if (e.event === "accounts" && done(e.data)) {
          clearTimeout(timer);
          off();
          resolve();
        } else if (e.event === "status" && e.data.kind === "problem") {
          clearTimeout(timer);
          off();
          reject(new DriveError(e.data.text, 400));
        }
      });
      act().catch((err: unknown) => {
        clearTimeout(timer);
        off();
        reject(err);
      });
    });
  }

  private ready(): Promise<Snapshot> {
    this.open();
    return this.snapshot ? Promise.resolve(this.snapshot) : this.firstSnapshot;
  }

  /**
   * 15 s after the engine goes quiet, once: anything still animating then
   * keeps WebView2 painting while nothing happens, so it goes to events.log
   * (the owner's laptop, 16 Dec: ~10 % of a core idle). One timer, reset by
   * each event; nothing runs on a schedule.
   */
  private checkIdleLater(): void {
    if (this.idleCheck !== undefined) clearTimeout(this.idleCheck);
    this.idleCheck = setTimeout(() => {
      this.idleCheck = undefined;
      const running = document
        .getAnimations()
        .filter((a) => a.playState === "running")
        .map((a) => {
          const target = (a.effect as KeyframeEffect | null)?.target;
          const name = (a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? "animation";
          return `${name} on ${target ? `${target.tagName.toLowerCase()}.${String(target.className)}` : "?"}`;
        });
      if (running.length > 0) {
        void invoke("diag", { text: `still animating when idle: ${running.join(", ")}` }).catch(() => {});
      }
    }, 15_000);
  }

  /** The one engine channel: a snapshot first, then every event in order. */
  private open(): void {
    if (this.channel) return;
    const channel = new Channel<EngineEvent>();
    channel.onmessage = (e) => this.onEngine(e);
    this.channel = channel;
    call("subscribe", { onEvent: channel }).catch((e: unknown) => {
      console.error("subscribe failed", e);
      this.channel = null;
    });
  }

  private onEngine(e: EngineEvent): void {
    if (this.received.length < 10_000) this.received.push(`${performance.now().toFixed(0)} ${e.event}`);
    this.checkIdleLater();
    for (const l of this.rawListeners) l(e);
    const before = this.snapshot;
    const s: Snapshot = before ? { ...before } : emptySnapshot();
    const out: DriveEvent[] = [];
    const sameRow = (t: AccountTransfer, account: string, id: string) => t.account === account && t.id === id;
    switch (e.event) {
      case "snapshot":
        Object.assign(s, e.data);
        for (const t of e.data.transfers) {
          const tr = this.transferOf(t, null);
          if (tr) out.push({ type: "transfer", transfer: tr });
        }
        for (const b of e.data.batches) out.push(...this.batchEvents(b));
        out.push({ type: "changed" });
        break;
      case "gate":
        s.gate = e.data;
        break;
      case "account":
        s.account = e.data;
        out.push({ type: "changed" });
        break;
      case "files":
        s.files = e.data;
        out.push({ type: "changed" });
        break;
      case "servers":
        s.servers = e.data;
        out.push({ type: "changed" });
        break;
      case "status":
        s.status = e.data;
        break;
      case "update": {
        s.update = e.data;
        if (e.data.kind !== "idle" && e.data.kind !== "checking") this.checkAsked = false;
        out.push({ type: "update", status: updateStatusOf(e.data, this.version, this.checkAsked) });
        break;
      }
      case "transfer": {
        const t = e.data;
        const i = s.transfers.findIndex((r) => sameRow(r, t.account, t.id));
        s.transfers = i < 0 ? [...s.transfers, t] : s.transfers.map((r, j) => (j === i ? t : r));
        const tr = this.transferOf(t, null);
        if (tr) out.push({ type: "transfer", transfer: tr });
        break;
      }
      case "transferGone": {
        const { account, id } = e.data;
        const last = s.transfers.find((t) => sameRow(t, account, id));
        s.transfers = s.transfers.filter((t) => !sameRow(t, account, id));
        if (last) {
          const cancelled = this.cancelled.delete(transferId(account, id));
          const ended = cancelled ? "cancelled" : last.state.kind === "running" ? "done" : null;
          const tr = ended ? this.transferOf(last, ended) : null;
          if (tr) out.push({ type: "transfer", transfer: tr });
        }
        break;
      }
      case "accounts": {
        const was = before?.accounts.find((r) => r.active)?.id ?? null;
        s.accounts = e.data;
        const now = e.data.find((r) => r.active)?.id ?? null;
        if (before && was !== now) out.push({ type: "account", accountId: now }, { type: "changed" });
        break;
      }
      case "accountConfirmed": {
        const { from, to } = e.data;
        s.transfers = s.transfers.map((t) => (t.account === from ? { ...t, account: to } : t));
        s.batches = s.batches.map((b) => (b.account === from ? { ...b, account: to } : b));
        s.accounts = s.accounts.map((r) => (r.id === from ? { ...r, id: to } : r));
        break;
      }
      case "accountSignedOut":
        s.transfers = s.transfers.filter((t) => t.account !== e.data);
        s.batches = s.batches.filter((b) => b.account !== e.data);
        break;
      case "batch": {
        const b = e.data;
        const i = s.batches.findIndex((r) => r.account === b.account && r.id === b.id);
        s.batches = i < 0 ? [...s.batches, b] : s.batches.map((r, j) => (j === i ? b : r));
        out.push(...this.batchEvents(b));
        break;
      }
      case "adding":
      case "accountAdded":
        break;
    }
    if (connectionOf(before) !== connectionOf(s)) out.push({ type: "connection", state: connectionOf(s) });
    this.snapshot = s;
    if (!before) this.gotFirst(s);
    for (const l of this.snapshotListeners) l(s);
    for (const ev of out) for (const l of this.listeners) l(ev);
  }

  /** A folder batch as the screens' Transfer (files for pieces); its end goes out once. */
  private batchEvents(b: AccountBatch): DriveEvent[] {
    const id = transferId(b.account, `batch:${b.id}`);
    const st = b.state;
    const status: Transfer["status"] =
      st.kind === "listing" || st.kind === "planning" ? "queued"
      : st.kind === "running" ? "running"
      : st.kind === "done" ? "done"
      : st.kind === "cancelled" ? "cancelled"
      : "failed";
    // Some files failed: the panel shows why, and Retry runs the batch again (what's there is skipped).
    const someFailed = status === "done" && b.filesFailed > 0;
    const over = status === "done" || status === "cancelled" || status === "failed";
    if (over) {
      if (this.batchesEnded.has(id)) return [];
      this.batchesEnded.add(id);
    }
    const files = b.filesDone + b.filesSkipped + b.filesFailed;
    return [
      {
        type: "transfer",
        transfer: {
          id,
          batchId: id,
          direction: b.direction,
          name: b.label,
          driveId: b.drive,
          folder: "",
          size: b.bytesTotal,
          bytesDone: status === "done" ? b.bytesTotal : b.bytesDone,
          pieces: Math.max(1, b.filesTotal),
          piecesDone: Math.min(Math.max(1, b.filesTotal), files),
          status: someFailed ? "failed" : status,
          error:
            st.kind === "failed" ? st.message
            : st.kind === "stopped" ? "Stopped"
            : b.filesFailed > 0 ? `${b.filesFailed} of ${b.filesTotal} ${b.filesTotal === 1 ? "file" : "files"} failed`
            : undefined,
        },
      },
    ];
  }

  /**
   * An engine row as the screens' Transfer. Removal rows (`del:…`: the pieces
   * of a cancelled upload or a deleted file leaving Discord) are clean-up,
   * not transfers, and aren't shown.
   */
  private transferOf(t: AccountTransfer, ended: "done" | "cancelled" | null): Transfer | null {
    if (!t.id.startsWith("up:") && !t.id.startsWith("down:")) return null;
    const st = t.state;
    const status: Transfer["status"] =
      ended ??
      (st.kind === "running" ? "running"
      : st.kind === "paused" ? "queued"
      : st.kind === "failed" || st.kind === "stopped" ? "failed"
      : "running");
    const done = ended === "done" ? t.size : doneBytes(t);
    const pieces = Math.max(1, Math.ceil(t.size / PIECE_SIZE));
    const id = transferId(t.account, t.id);
    return {
      id,
      batchId: id,
      direction: t.direction,
      name: t.name,
      driveId: OWN_DRIVE,
      folder: "",
      size: t.size,
      bytesDone: done,
      pieces,
      piecesDone: ended === "done" ? pieces : Math.min(pieces, Math.floor(done / PIECE_SIZE)),
      status,
      error: st.kind === "failed" || st.kind === "stopped" ? st.message : undefined,
    };
  }

  private filesOf(s: Snapshot, driveId: DriveId): FileRow[] {
    const implicit = s.servers.length === 0 || s.servers.some((t) => t.implicit && t.id === driveId);
    return s.files.filter((f) => f.server === driveId || (implicit && f.server === ""));
  }

  private folderOf(driveId: DriveId, path: string): DriveFolder {
    const parent = parentPath(path);
    return {
      kind: "folder",
      id: folderId(driveId, path),
      driveId,
      parentId: parent ? folderId(driveId, parent) : null,
      name: path.slice(path.lastIndexOf("/") + 1),
      path,
      createdBy: null,
      createdAt: "",
      starred: false,
      canEdit: false,
    };
  }

  private fileOf(driveId: DriveId, f: FileRow): DriveFile {
    return {
      kind: "file",
      id: f.id,
      driveId,
      name: f.name,
      originalFilename: f.name,
      size: f.size,
      mimeType: "",
      pieces: f.pieces,
      sha256: "",
      folderId: f.folder ? folderId(driveId, f.folder) : null,
      folderPath: f.folder,
      // The engine sends it formatted ("14 Dec 2026"); ISO dates come with T2's DTOs.
      addedAt: f.added,
      uploader: f.uploader ? { id: f.uploader, name: f.uploader } : null,
      starred: false,
      canEdit: f.canEdit,
    };
  }
}

function emptySnapshot(): Snapshot {
  return {
    gate: { kind: "welcome", step: { kind: "idle" } },
    account: null,
    files: [],
    transfers: [],
    status: { kind: "quiet" },
    servers: [],
    update: { kind: "idle" },
    accounts: [],
    batches: [],
  };
}

function connectionOf(s: Snapshot | null): ConnectionState {
  if (!s || s.status.kind === "updating") return "connecting";
  return "connected";
}
