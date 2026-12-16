import {
  type Account,
  type ActionResult,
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
  type Listing,
  type Member,
  type NativeDrop,
  type NewInvite,
  PIECE_SIZE,
  type Place,
  type SearchHit,
  type SearchQuery,
  type Transfer,
  type UploadItem,
  type UploadPlan,
  type UploadSource,
} from "@discvault/drive";
import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { CmdError } from "./generated/CmdError";
import type { DriveEvent as EngineEvent } from "./generated/DriveEvent";
import type { FileRow } from "./generated/FileRow";
import type { Snapshot } from "./generated/Snapshot";
import type { TransferRow } from "./generated/TransferRow";

/*
 * The desktop's DriveBackend (ARCHITECTURE §1.3, @discvault/drive): Tauri
 * commands into the Rust engine and one Channel for its events.
 *
 * T1.4 covers the slice: the account, drives and folders as the engine's
 * library shows them, folder listings, search by name, uploads by path,
 * cancel, transfer and change events, and Explorer drops. The rest of the
 * interface (folders and moves on the server, Trash, Starred, sharing,
 * downloads) answers "not in the desktop app yet" until T2 and T3 give the
 * engine those commands.
 *
 * Desktop extras outside the interface: start(), signIn(), onSnapshot() for the
 * sign-in gate and status line, and fromPaths() (the screens' Pickers.fromPaths,
 * which they require next to onNativeDrop) for walking Explorer drops.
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
    multiAccount: false,
    folderDownload: false,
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
    return call("about");
  }

  /** Choose the vault channel in the browser (first run, before the library). */
  pickChannel(): Promise<void> {
    return call("pick_channel");
  }

  /** Look for a newer DiscVault now; progress comes in the snapshot's `update`. */
  checkForUpdates(): Promise<void> {
    return call("check_for_updates");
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

  /** Hands a drop to the handlers: from the webview event, or from the CI test hook (main.tsx). */
  dispatchDrop(e: NativeDrop): void {
    for (const h of this.dropHandlers) h(e);
  }

  /* ------------------------------------------------------------ session */

  async me(): Promise<Account | null> {
    const s = await this.ready();
    if (!s.account) return null;
    return {
      id: s.account.username,
      name: s.account.username,
      avatarUrl: null,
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

  signOut(): Promise<void> {
    return notYet("Signing out");
  }

  /* ---------------------------------------------------------- catalogue */

  async drives(): Promise<Drive[]> {
    const s = await this.ready();
    const tiles = s.servers.length
      ? s.servers
      : [{ id: OWN_DRIVE, name: "Your files", owner: true, canUpload: true, members: 1, implicit: true }];
    return tiles.map((t): Drive => {
      const files = s.files.filter((f) => f.server === t.id || (t.implicit && f.server === ""));
      return {
        id: t.id,
        name: t.name,
        role: t.owner ? "owner" : "member",
        canUpload: t.canUpload,
        uploadLimitBytes: null,
        memberCount: t.members,
        fileCount: files.length,
        totalBytes: files.reduce((n, f) => n + f.size, 0),
        guildId: null,
      };
    });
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

  planUpload(): Promise<UploadPlan> {
    return notYet("Folder upload");
  }

  /**
   * Uploads by path. Items with the same `folder` go in one command; the
   * engine reads each file from disk itself. Returns the batch id.
   */
  async upload(to: FolderRef, items: UploadItem[]): Promise<string> {
    const base = to.folderId === null ? "" : to.folderId.slice(to.driveId.length + 1);
    const groups = new Map<string, string[]>();
    for (const item of items) {
      if (item.source.kind !== "path") throw new DriveError("The desktop app uploads files by their paths.", 400);
      const folder = [base, item.folder].filter(Boolean).join("/");
      groups.set(folder, [...(groups.get(folder) ?? []), item.source.path]);
    }
    for (const [folder, paths] of groups) {
      // the implicit drive: the engine's newest vault, at the top (as 0.1.x)
      await call("upload", to.driveId === OWN_DRIVE && folder === "" ? { paths } : { paths, server: to.driveId, folder });
    }
    return `batch-${Date.now()}`;
  }

  download(): Promise<void> {
    return notYet("Downloading");
  }

  cancel(transferId: string): Promise<void> {
    this.cancelled.add(transferId);
    return call("cancel", { id: transferId });
  }

  retry(): Promise<void> {
    return notYet("Retry");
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
    const before = this.snapshot;
    const s: Snapshot = before ? { ...before } : emptySnapshot();
    const out: DriveEvent[] = [];
    switch (e.event) {
      case "snapshot":
        Object.assign(s, e.data);
        for (const t of e.data.transfers) {
          const tr = this.transferOf(t, null);
          if (tr) out.push({ type: "transfer", transfer: tr });
        }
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
      case "update":
        s.update = e.data;
        break;
      case "transfer": {
        const i = s.transfers.findIndex((t) => t.id === e.data.id);
        s.transfers = i < 0 ? [...s.transfers, e.data] : s.transfers.map((t, j) => (j === i ? e.data : t));
        const tr = this.transferOf(e.data, null);
        if (tr) out.push({ type: "transfer", transfer: tr });
        break;
      }
      case "transferGone": {
        const last = s.transfers.find((t) => t.id === e.data);
        s.transfers = s.transfers.filter((t) => t.id !== e.data);
        if (last) {
          const cancelled = this.cancelled.delete(e.data);
          const ended = cancelled ? "cancelled" : last.state.kind === "running" ? "done" : null;
          const tr = ended ? this.transferOf(last, ended) : null;
          if (tr) out.push({ type: "transfer", transfer: tr });
        }
        break;
      }
    }
    if (connectionOf(before) !== connectionOf(s)) out.push({ type: "connection", state: connectionOf(s) });
    this.snapshot = s;
    if (!before) this.gotFirst(s);
    for (const l of this.snapshotListeners) l(s);
    for (const ev of out) for (const l of this.listeners) l(ev);
  }

  /**
   * An engine row as the screens' Transfer. Removal rows (`del:…`: the pieces
   * of a cancelled upload or a deleted file leaving Discord) are clean-up,
   * not transfers, and aren't shown.
   */
  private transferOf(t: TransferRow, ended: "done" | "cancelled" | null): Transfer | null {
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
    return {
      id: t.id,
      batchId: t.id,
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
  };
}

function connectionOf(s: Snapshot | null): ConnectionState {
  if (!s || s.status.kind === "updating") return "connecting";
  return "connected";
}
