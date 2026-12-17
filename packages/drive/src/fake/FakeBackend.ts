import { mergeAccounts } from "../accounts";
import type { Capabilities, DriveBackend } from "../backend";
import {
  type Account,
  type ActionResult,
  type AllAccountsListing,
  type AppSettings,
  type BotServerIds,
  type ChannelSetup,
  type ConnectionState,
  type Drive,
  DriveError,
  type DriveEvent,
  type DriveFile,
  type DriveFolder,
  type DriveId,
  type FileStream,
  type FolderRef,
  type Invite,
  type InvitePreview,
  type ItemRef,
  type Listing,
  type Member,
  type NewInvite,
  type Place,
  type SearchHit,
  type SearchQuery,
  type SignedInAccount,
  type Transfer,
  type UploadItem,
  type UploadPlan,
  type UploadPlanRequest,
  type UpdateStatus,
  type UserId,
} from "../types";
import { type Fixture, emptyFixture, fakeContent, piecesOf, PIECE_BYTES, seriesFixture } from "./fixture";
import { FakeStore, MESSAGES } from "./store";

export interface FakeBackendOptions {
  /** The data to start from: the seeded series (default), nothing (first run), or your own. */
  fixture?: Fixture | "series" | "empty";
  /** Wait this long in every call (default 0). */
  latencyMs?: number;
  /** The server "wakes" this long after construction: until then ping() fails and calls wait. */
  wakeAfterMs?: number;
  /** How long one 9 MB piece takes to upload (default 0: next tick). */
  uploadMsPerPiece?: number;
  capabilities?: Partial<Capabilities>;
  /** The clock (default: the real one). The seeded fixture's dates are laid out relative to it. */
  now?: Date | (() => Date);
  /**
   * Who is signed in: the fixture's `me` (default), or every account the fixture knows (the series:
   * Sayan and Priya). "all" also turns capabilities.multiAccount on.
   */
  signedIn?: "primary" | "all";
  /**
   * The desktop app's settings and updates: settings() returns every AppSettings key and
   * capabilities.updates is on. Without it, settings() is empty (the website has none).
   */
  desktop?: boolean;
  /** What Check now finds (desktop): a newer version (default), none, or a failure. */
  updateScript?: "newer" | "none" | "fail";
  /** The wait between update steps (default 40 ms). */
  updateStepMs?: number;
}

/** What a fresh desktop install has. */
export const DESKTOP_SETTINGS: Required<AppSettings> = {
  parallelTransfers: 2,
  downloadFolder: "D:\\Downloads\\DiscVault",
  askWhereToSave: false,
  startWithWindows: true,
  startMinimized: false,
  closeToTray: true,
  autoUpdate: true,
  updateChannel: "stable",
};

type Waiter = () => void;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * In memory, scripted: component tests, the gallery and screen work without a server or Rust.
 * Follows the server's rules (FakeStore) and passes the same contract tests as WebBackend.
 */
export class FakeBackend implements DriveBackend {
  readonly kind = "fake" as const;
  readonly capabilities: Capabilities;
  readonly store: FakeStore;
  private latency: number;
  private msPerPiece: number;
  private state: ConnectionState = "connected";
  private waiters: Waiter[] = [];
  private listeners = new Set<(e: DriveEvent) => void>();
  private failures = new Map<string, DriveError>();
  private transfers = new Map<string, Transfer & { item?: UploadItem }>();
  private queue: string[] = [];
  private pumping = false;
  private seq = 0;
  private idleWaiters: Waiter[] = [];
  /** The signed-in accounts' ids, in sign-in order; `store.me` is the active one. */
  private signedIn: string[] = [];
  private app: AppSettings;
  private update: UpdateStatus;
  private updateScript: "newer" | "none" | "fail";
  private updateStepMs: number;

  constructor(opts: FakeBackendOptions = {}) {
    const clock = typeof opts.now === "function" ? opts.now : opts.now ? () => opts.now as Date : () => new Date();
    const fx = opts.fixture === "empty" ? emptyFixture() : opts.fixture === undefined || opts.fixture === "series" ? seriesFixture(clock()) : opts.fixture;
    this.store = new FakeStore(fx, clock);
    this.latency = opts.latencyMs ?? 0;
    this.msPerPiece = opts.uploadMsPerPiece ?? 0;
    const all = opts.signedIn === "all";
    this.signedIn = this.store.me ? (all ? this.store.accounts.map((a) => a.id) : [this.store.me.id]) : [];
    this.capabilities = {
      localPaths: false,
      background: false,
      multiAccount: all,
      folderDownload: true,
      updates: !!opts.desktop,
      ...opts.capabilities,
    };
    this.app = opts.desktop ? { ...DESKTOP_SETTINGS } : {};
    this.update = { version: "0.2.0", state: "up-to-date", latest: null, checkedAt: this.store.now(), notesUrl: null };
    this.updateScript = opts.updateScript ?? "newer";
    this.updateStepMs = opts.updateStepMs ?? 40;
    if (opts.wakeAfterMs && opts.wakeAfterMs > 0) {
      this.state = "connecting";
      const t = setTimeout(() => this.setConnection("connected"), opts.wakeAfterMs);
      (t as unknown as { unref?: () => void }).unref?.();
    }
  }

  /* ------------------------------------------------------------ test helpers */

  /** The next call to `method` throws this error (once). */
  failNext(method: keyof DriveBackend, error: DriveError): void {
    this.failures.set(String(method), error);
  }

  setConnection(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit({ type: "connection", state });
    if (state !== "connecting") {
      const w = this.waiters;
      this.waiters = [];
      for (const fn of w) fn();
    }
  }

  /** The data as it is now. */
  snapshot(): { drives: Drive[]; folders: DriveFolder[]; files: DriveFile[]; transfers: Transfer[] } {
    return {
      drives: this.store.visibleDrives(),
      folders: structuredClone(this.store.folders),
      files: structuredClone(this.store.files),
      transfers: [...this.transfers.values()].map(({ item: _item, ...t }) => ({ ...t })),
    };
  }

  /** Resolves when no upload is queued or running. */
  whenIdle(): Promise<void> {
    if (!this.pumping && this.queue.length === 0) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /* ------------------------------------------------------------ plumbing */

  private emit(e: DriveEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  private async call<T>(method: string, fn: () => T): Promise<T> {
    if (this.latency > 0) await sleep(this.latency);
    if (this.state === "connecting") await new Promise<void>((r) => this.waiters.push(r));
    if (this.state === "offline") throw new DriveError("Can't reach DiscVault", 0);
    const fail = this.failures.get(method);
    if (fail) {
      this.failures.delete(method);
      throw fail;
    }
    return fn();
  }

  private changed(driveId?: DriveId): void {
    this.emit(driveId ? { type: "changed", driveId } : { type: "changed" });
  }

  /* ------------------------------------------------------------ session */

  me(): Promise<Account | null> {
    return this.call("me", () => (this.store.me ? { ...this.store.me, hasDrives: this.store.visibleDrives().length > 0 } : null));
  }

  async ping(timeoutMs = 8000): Promise<boolean> {
    if (this.state === "connected") return true;
    if (this.state === "offline") return false;
    return new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), timeoutMs);
      this.waiters.push(() => {
        clearTimeout(t);
        resolve(this.state === "connected");
      });
    });
  }

  signInUrl(): string | null {
    return "/login";
  }

  signOut(): Promise<void> {
    return this.call("signOut", () => {
      this.store.me = null;
      this.signedIn = [];
    });
  }

  /* ------------------------------------------------------------ accounts */

  /** Runs `fn` as another known account, then puts the active one back. */
  private as<T>(id: string, fn: () => T): T {
    const was = this.store.me;
    this.store.me = this.store.accounts.find((a) => a.id === id) ?? null;
    try {
      return fn();
    } finally {
      this.store.me = was;
    }
  }

  private summary(id: string): SignedInAccount {
    const active = id === this.activeId;
    return this.as(id, () => {
      const me = this.store.me as Account;
      return { ...structuredClone(me), hasDrives: this.store.visibleDrives().length > 0, active };
    });
  }

  private get activeId(): string | null {
    return this.store.me?.id ?? null;
  }

  private activate(id: string | null): void {
    this.store.me = id ? (this.store.accounts.find((a) => a.id === id) ?? null) : null;
    this.emit({ type: "account", accountId: id });
  }

  private requireMulti(): void {
    if (!this.capabilities.multiAccount) throw new DriveError("Only one account can be signed in here", 400);
  }

  accounts(): Promise<SignedInAccount[]> {
    return this.call("accounts", () => this.signedIn.map((id) => this.summary(id)));
  }

  addAccount(): Promise<Account | null> {
    return this.call("addAccount", () => {
      this.requireMulti();
      const next = this.store.accounts.find((a) => !this.signedIn.includes(a.id));
      if (!next) return null;
      this.signedIn.push(next.id);
      this.activate(next.id);
      return structuredClone(next);
    });
  }

  switchAccount(id: string): Promise<void> {
    return this.call("switchAccount", () => {
      this.requireMulti();
      if (!this.signedIn.includes(id)) throw new DriveError("That account isn't signed in here", 404);
      if (id !== this.activeId) this.activate(id);
    });
  }

  signOutAccount(id: string): Promise<void> {
    return this.call("signOutAccount", () => {
      this.requireMulti();
      if (!this.signedIn.includes(id)) throw new DriveError("That account isn't signed in here", 404);
      this.signedIn = this.signedIn.filter((x) => x !== id);
      if (id === this.activeId) this.activate(this.signedIn[0] ?? null);
      else this.emit({ type: "account", accountId: this.activeId });
    });
  }

  allAccounts(): Promise<AllAccountsListing> {
    return this.call("allAccounts", () => {
      this.requireMulti();
      return mergeAccounts(
        this.signedIn.map((id) => ({
          account: this.summary(id),
          ...this.as(id, () => {
            const starred = this.store.listStarred();
            return { drives: this.store.visibleDrives(), recent: this.store.listRecent().files, starred: [...starred.folders, ...starred.files] };
          }),
        }))
      );
    });
  }

  /* ------------------------------------------------------------ catalogue */

  drives(): Promise<Drive[]> {
    return this.call("drives", () => this.store.visibleDrives());
  }

  folders(driveId: DriveId): Promise<DriveFolder[]> {
    return this.call("folders", () => this.store.liveFolders(driveId));
  }

  list(place: Place): Promise<Listing> {
    return this.call("list", () => {
      switch (place.view) {
        case "folder":
          return this.store.listFolder(place.driveId, place.folderId);
        case "starred":
          return this.store.listStarred();
        case "recent":
          return this.store.listRecent();
        case "trash":
          return this.store.listTrash(place.driveId);
      }
    });
  }

  search(query: SearchQuery): Promise<SearchHit[]> {
    return this.call("search", () => {
      if (!query.q.trim() && !query.type && !query.driveId && !query.uploader && !query.after && !query.before && query.minSize == null && query.maxSize == null) {
        throw new DriveError("Type something to search for, or pick a filter", 400);
      }
      return this.store.search(query);
    });
  }

  /* ------------------------------------------------------------ changes */

  createFolder(at: FolderRef, name: string): Promise<DriveFolder> {
    return this.call("createFolder", () => {
      const f = this.store.createFolder(at, name);
      this.changed(at.driveId);
      return f;
    });
  }

  rename(item: ItemRef, name: string): Promise<void> {
    return this.call("rename", () => {
      this.store.rename(item, name);
      this.changed();
    });
  }

  private act(method: string, fn: () => ActionResult): Promise<ActionResult> {
    return this.call(method, () => {
      const r = fn();
      if (r.done > 0) this.changed();
      return r;
    });
  }

  move(items: ItemRef[], to: FolderRef): Promise<ActionResult> {
    return this.act("move", () => this.store.move(items, to));
  }
  star(items: ItemRef[], on: boolean): Promise<ActionResult> {
    return this.act("star", () => this.store.star(items, on));
  }
  trash(items: ItemRef[]): Promise<ActionResult> {
    return this.act("trash", () => this.store.trash(items));
  }
  restore(items: ItemRef[]): Promise<ActionResult> {
    return this.act("restore", () => this.store.restore(items));
  }
  deleteForever(items: ItemRef[]): Promise<ActionResult> {
    return this.act("deleteForever", () => this.store.deleteForever(items));
  }
  emptyTrash(driveId?: DriveId): Promise<ActionResult> {
    return this.act("emptyTrash", () => this.store.emptyTrash(driveId));
  }

  /* ------------------------------------------------------------ sharing */

  members(driveId: DriveId): Promise<Member[]> {
    return this.call("members", () => this.store.membersOf(driveId));
  }
  invites(driveId: DriveId): Promise<Invite[]> {
    return this.call("invites", () => this.store.invitesOf(driveId));
  }
  makeInvite(driveId: DriveId, opts: { days: 1 | 7 | 30 | null; maxUses: number | null }): Promise<NewInvite> {
    return this.call("makeInvite", () => this.store.makeInvite(driveId, opts));
  }
  revokeInvite(driveId: DriveId, hint: string): Promise<void> {
    return this.call("revokeInvite", () => this.store.revokeInvite(driveId, hint));
  }
  removeMember(driveId: DriveId, userId: UserId): Promise<void> {
    return this.call("removeMember", () => {
      this.store.removeMember(driveId, userId);
      this.changed(driveId);
    });
  }
  previewInvite(code: string): Promise<InvitePreview> {
    return this.call("previewInvite", () => this.store.previewInvite(code));
  }
  acceptInvite(code: string): Promise<Drive> {
    return this.call("acceptInvite", () => {
      const d = this.store.acceptInvite(code);
      this.changed(d.id);
      return d;
    });
  }

  /* ------------------------------------------------------------ transfers */

  planUpload(req: UploadPlanRequest): Promise<UploadPlan> {
    return this.call("planUpload", () => {
      const plan = this.store.planUpload(req);
      if (plan.totals.newFolders > 0) this.changed(req.to.driveId);
      return plan;
    });
  }

  upload(to: FolderRef, items: UploadItem[]): Promise<string> {
    return this.call("upload", () => {
      this.seq += 1;
      const batchId = `b${this.seq}`;
      const drive = this.store.drive(to.driveId);
      items.forEach((item, i) => {
        const t: Transfer & { item?: UploadItem } = {
          id: `${batchId}-${i + 1}`,
          batchId,
          direction: "up",
          name: item.name,
          driveId: to.driveId,
          folder: item.folder,
          size: item.size,
          bytesDone: 0,
          pieces: piecesOf(item.size),
          piecesDone: 0,
          status: "queued",
          item,
        };
        if (!drive) Object.assign(t, { status: "failed", error: MESSAGES.notMember });
        else if (!drive.canUpload) Object.assign(t, { status: "failed", error: MESSAGES.noUploadPath });
        else if (drive.uploadLimitBytes != null && item.size > drive.uploadLimitBytes) {
          Object.assign(t, { status: "failed", error: tooBig(drive.uploadLimitBytes) });
        }
        this.transfers.set(t.id, t);
        this.publish(t);
        if (t.status === "queued") this.queue.push(t.id);
      });
      void this.pump();
      return batchId;
    });
  }

  private publish(t: Transfer & { item?: UploadItem }): void {
    const { item: _item, ...plain } = t;
    this.emit({ type: "transfer", transfer: { ...plain } });
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    const touched = new Set<DriveId>();
    try {
      for (let id = this.queue.shift(); id; id = this.queue.shift()) {
        const t = this.transfers.get(id);
        if (!t || t.status !== "queued") continue;
        await sleep(0);
        if (t.status !== "queued") continue;
        const limit = this.store.drive(t.driveId)?.uploadLimitBytes;
        if (limit != null && t.size > limit) {
          Object.assign(t, { status: "failed", error: tooBig(limit) });
          this.publish(t);
          continue;
        }
        t.status = "running";
        this.publish(t);
        // a resumed upload carries on after the pieces it had sent
        for (let p = t.piecesDone; p < t.pieces; p++) {
          await sleep(this.msPerPiece);
          if (t.status !== "running") break;
          t.piecesDone = p + 1;
          t.bytesDone = Math.min(t.size, (p + 1) * PIECE_BYTES);
          if (this.msPerPiece > 0 || p === t.pieces - 1) this.publish(t);
        }
        if (t.status !== "running") continue;
        const item = t.item as UploadItem;
        const file = this.store.addUploadedFile(t.driveId, item.folder, item.name, item.size);
        t.fileId = file.id;
        t.status = "done";
        t.bytesDone = t.size;
        this.publish(t);
        touched.add(t.driveId);
        if (this.queue.length === 0) {
          for (const d of touched) this.changed(d);
          touched.clear();
        }
      }
    } finally {
      this.pumping = false;
      for (const d of touched) this.changed(d);
      const w = this.idleWaiters;
      this.idleWaiters = [];
      for (const fn of w) fn();
    }
  }

  download(items: ItemRef[]): Promise<void> {
    return this.call("download", () => {
      this.seq += 1;
      const batchId = `d${this.seq}`;
      items.forEach((ref, i) => {
        const files =
          ref.kind === "file"
            ? [this.store.file(ref.id)].filter((f): f is DriveFile => !!f)
            : this.store.files.filter((f) => !f.trashedAt && f.folderId != null && this.inFolder(f.folderId, ref.id));
        if (files.length === 0) throw new DriveError(ref.kind === "file" ? MESSAGES.fileNotFound : MESSAGES.folderNotFound, 404);
        files.forEach((f, j) => {
          this.store.noteOpened(f.id);
          const t: Transfer = {
            id: `${batchId}-${i + 1}-${j + 1}`,
            batchId,
            direction: "down",
            name: f.name,
            driveId: f.driveId,
            folder: f.folderPath,
            size: f.size,
            bytesDone: f.size,
            pieces: f.pieces,
            piecesDone: f.pieces,
            status: "done",
            fileId: f.id,
          };
          this.transfers.set(t.id, t);
          this.publish(t);
        });
      });
    });
  }

  openFile(ref: ItemRef, signal?: AbortSignal): Promise<FileStream> {
    return this.call("openFile", () => {
      const f = ref.kind === "file" ? this.store.file(ref.id) : undefined;
      if (!f) throw new DriveError(MESSAGES.fileNotFound, 404);
      if (signal?.aborted) throw abortError();
      this.store.noteOpened(f.id);
      const bytes = fakeContent(f);
      const CHUNK = 1024;
      let at = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull: async (c) => {
          await sleep(this.msPerPiece > 0 ? Math.min(this.msPerPiece, 200) : 0);
          if (signal?.aborted) {
            c.error(abortError());
            return;
          }
          if (at >= bytes.length) {
            c.close();
            return;
          }
          c.enqueue(bytes.slice(at, at + CHUNK));
          at += CHUNK;
        },
      }, { highWaterMark: 0 });
      return { stream, size: bytes.length };
    });
  }

  filesIn(at: FolderRef): Promise<DriveFile[]> {
    return this.call("filesIn", () => {
      const live = this.store.liveFolders(at.driveId);
      if (at.folderId && !live.some((f) => f.id === at.folderId)) throw new DriveError(MESSAGES.folderNotFound, 404);
      const inside = new Set(live.filter((f) => !at.folderId || this.inFolder(f.id, at.folderId)).map((f) => f.id));
      return this.store.files
        .filter((f) => !f.trashedAt && f.driveId === at.driveId && (at.folderId ? f.folderId != null && inside.has(f.folderId) : true))
        .map((f) => this.store.file(f.id))
        .filter((f): f is DriveFile => !!f);
    });
  }

  private inFolder(folderId: string, root: string): boolean {
    const byId = new Map(this.store.folders.map((f) => [f.id, f]));
    for (let cur = byId.get(folderId); cur; cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      if (cur.id === root) return true;
    }
    return false;
  }

  cancel(transferId: string): Promise<void> {
    return this.call("cancel", () => {
      const t = this.transfers.get(transferId);
      if (!t) throw new DriveError("Transfer not found", 404);
      if (t.status === "queued" || t.status === "running" || t.status === "paused" || t.status === "failed") {
        t.status = "cancelled";
        this.queue = this.queue.filter((x) => x !== transferId);
        this.publish(t);
      }
    });
  }

  retry(transferId: string): Promise<void> {
    return this.call("retry", () => {
      const t = this.transfers.get(transferId);
      if (!t) throw new DriveError("Transfer not found", 404);
      if (t.status !== "failed" && t.status !== "cancelled") return;
      Object.assign(t, { status: "queued", error: undefined, piecesDone: 0, bytesDone: 0 });
      this.publish(t);
      this.queue.push(t.id);
      void this.pump();
    });
  }

  /** A paused transfer carries on from the pieces it had sent. */
  resume(transferId: string): Promise<void> {
    return this.call("resume", () => {
      const t = this.transfers.get(transferId);
      if (!t) throw new DriveError("Transfer not found", 404);
      if (t.status !== "paused") return;
      Object.assign(t, { status: "queued", error: undefined });
      this.publish(t);
      this.queue.push(t.id);
      void this.pump();
    });
  }

  /**
   * Tests and the gallery: an upload stopped part way, as the desktop app finds one after it was
   * closed mid-upload ("paused", `piecesDone` kept). Resume carries it on; Cancel drops it.
   */
  interrupted(to: FolderRef, item: UploadItem, piecesDone: number): Transfer {
    this.seq += 1;
    const pieces = piecesOf(item.size);
    const done = Math.max(0, Math.min(pieces - 1, piecesDone));
    const t: Transfer & { item?: UploadItem } = {
      id: `i${this.seq}`,
      batchId: `i${this.seq}`,
      direction: "up",
      name: item.name,
      driveId: to.driveId,
      folder: item.folder,
      size: item.size,
      bytesDone: Math.min(item.size, done * PIECE_BYTES),
      pieces,
      piecesDone: done,
      status: "paused",
      item,
    };
    this.transfers.set(t.id, t);
    this.publish(t);
    const { item: _item, ...plain } = t;
    return plain;
  }

  /* ------------------------------------------------------------ settings */

  channels(): Promise<ChannelSetup> {
    return this.call("channels", () => this.store.channels());
  }
  saveBotServer(ids: BotServerIds): Promise<void> {
    return this.call("saveBotServer", () => this.store.saveBotServer(ids));
  }
  removeBotServer(guildId: string): Promise<void> {
    return this.call("removeBotServer", () => this.store.removeBotServer(guildId));
  }
  renameDrive(driveId: DriveId, name: string): Promise<void> {
    return this.call("renameDrive", () => {
      this.store.renameDrive(driveId, name);
      this.changed(driveId);
    });
  }
  settings(): Promise<AppSettings> {
    return this.call("settings", () => ({ ...this.app }));
  }
  setSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    return this.call("setSettings", () => {
      for (const [k, v] of Object.entries(patch) as Array<[keyof AppSettings, unknown]>) {
        if (!(k in this.app)) throw new DriveError(`This app has no setting "${k}"`, 400);
        if (k === "parallelTransfers" && (typeof v !== "number" || v < 1 || v > 6)) throw new DriveError("Between 1 and 6 at once", 400);
        (this.app as Record<string, unknown>)[k] = v;
      }
      return { ...this.app };
    });
  }
  pickDownloadFolder(): Promise<string | null> {
    return this.call("pickDownloadFolder", () => (this.capabilities.updates ? "D:\\Videos\\DiscVault" : null));
  }
  updates(): Promise<UpdateStatus> {
    return this.call("updates", () => ({ ...this.update }));
  }
  private setUpdate(next: Partial<UpdateStatus>): void {
    this.update = { ...this.update, ...next };
    this.emit({ type: "update", status: { ...this.update } });
  }
  checkForUpdates(): Promise<UpdateStatus> {
    return this.call("checkForUpdates", () => {
      if (!this.capabilities.updates) throw new DriveError("This app doesn't update itself", 400);
      if (this.update.state === "checking" || this.update.state === "downloading") return { ...this.update };
      this.setUpdate({ state: "checking", error: undefined, progress: undefined });
      const step = this.updateStepMs;
      const later = (ms: number, fn: () => void) => {
        const t = setTimeout(fn, ms);
        (t as unknown as { unref?: () => void }).unref?.();
      };
      later(step, () => {
        const checkedAt = this.store.now();
        if (this.updateScript === "fail") return this.setUpdate({ state: "failed", checkedAt, error: "Couldn't reach GitHub to check for updates. Try again in a minute." });
        if (this.updateScript === "none") return this.setUpdate({ state: "up-to-date", checkedAt, latest: null });
        this.setUpdate({ state: "downloading", checkedAt, latest: "0.2.1", progress: 0, notesUrl: "https://github.com/Sayandeep1013/DiscVault/releases" });
        [0.25, 0.5, 0.75, 1].forEach((p, i) => later(step * (i + 1), () => this.setUpdate(p < 1 ? { progress: p } : { state: "ready", progress: 1 })));
      });
      return { ...this.update };
    });
  }
  installUpdate(): Promise<void> {
    return this.call("installUpdate", () => {
      if (this.update.state !== "ready") throw new DriveError("No update is ready yet", 409);
      this.setUpdate({ version: this.update.latest ?? this.update.version, state: "up-to-date", latest: null, progress: undefined });
    });
  }

  /* ------------------------------------------------------------ push */

  connection(): ConnectionState {
    return this.state;
  }

  subscribe(listener: (e: DriveEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

function abortError(): Error {
  return typeof DOMException === "function" ? new DOMException("The download was stopped", "AbortError") : Object.assign(new Error("The download was stopped"), { name: "AbortError" });
}

/** The words for a file over the drive's web limit. */
export function tooBig(limit: number): string {
  const mb = Math.round(limit / (1024 * 1024));
  return `Over ${mb} MB: the website takes files up to ${mb} MB here. Use the desktop app for bigger files.`;
}
