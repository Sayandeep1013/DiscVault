import type { ApiBatchPlan, ApiFile, ApiFolder, ApiInvite, ApiMe, ApiMember, ApiRefusal, ApiSearchHit, ApiServer } from "../api";
import type { Capabilities, DriveBackend } from "../backend";
import { withStats, withTrashStats } from "../stats";
import {
  type Account,
  type ActionResult,
  type BotServer,
  type BotServerIds,
  type ChannelSetup,
  type VaultChannel,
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
  type Refusal,
  type SearchHit,
  type SearchQuery,
  type SignedInAccount,
  type Transfer,
  type UploadItem,
  type UploadPlan,
  type UploadPlanRequest,
  type UserId,
} from "../types";
import { OTHER_DRIVE, driveFromApi, fileFromApi, folderFromApi } from "./convert";
import { PIECE_SIZE, uploadBlob } from "./upload";

export interface WebBackendOptions {
  /** "" (default): same origin, as on the website. */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** How long GET /api/v2/files is reused for a burst of lists (default 2000 ms). */
  filesCacheMs?: number;
  /** Retry wait for a piece (tests make it short). */
  retryDelayMs?: (attempt: number) => number;
}

const FOLDER_EXISTS = "A folder with this name is already here";
const FOLDER_DOWNLOAD =
  "Folders download in the desktop app. Open the folder and select its files to download them here.";
const NOT_IN_DRIVE = "You're not in this drive any more, so this file wasn't uploaded.";
/** The server takes at most this many items per bulk request (MAX_ITEMS in apps/web/src/lib/drive-items.ts). */
export const MAX_BATCH = 500;

type Job = Transfer & { item: UploadItem; to: FolderRef; abort?: AbortController };

/**
 * The website's backend: fetch against the server's routes with the session cookie
 * (`/api/v2/*`, `/api/upload/*`, `/api/download/*`). Uploads run in this tab.
 */
export class WebBackend implements DriveBackend {
  readonly kind = "web" as const;
  readonly capabilities: Capabilities = {
    localPaths: false,
    background: false,
    multiAccount: false,
    folderDownload: false,
    updates: false,
  };
  private base: string;
  private f: typeof fetch;
  private cacheMs: number;
  private retryDelayMs: ((attempt: number) => number) | undefined;
  private state: ConnectionState = "connected";
  private listeners = new Set<(e: DriveEvent) => void>();
  private filesCache: { at: number; p: Promise<DriveFile[]> } | null = null;
  private drivesCache: Drive[] | null = null;
  private jobs = new Map<string, Job>();
  private queue: string[] = [];
  private running = false;
  private seq = 0;

  constructor(opts: WebBackendOptions = {}) {
    this.base = (opts.baseUrl ?? "").replace(/\/+$/, "");
    this.f = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.cacheMs = opts.filesCacheMs ?? 2000;
    this.retryDelayMs = opts.retryDelayMs;
  }

  /* ------------------------------------------------------------ plumbing */

  private emit(e: DriveEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit({ type: "connection", state });
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.f(`${this.base}${path}`, {
        method,
        credentials: "include",
        cache: "no-store",
        headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      this.setState("connecting");
      throw new DriveError("Can't reach DiscVault", 0);
    }
    const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok) {
      const err = new DriveError(data?.error ?? `Something went wrong (HTTP ${res.status})`, res.status);
      if (err.unreachable) this.setState("connecting");
      else this.setState("connected");
      throw err;
    }
    this.setState("connected");
    return data as T;
  }

  private get<T>(path: string): Promise<T> {
    return this.req<T>("GET", path);
  }

  /** Anything changed: the next list fetches again. */
  private invalidate(driveId?: DriveId): void {
    this.filesCache = null;
    this.emit(driveId ? { type: "changed", driveId } : { type: "changed" });
  }

  private allFiles(): Promise<DriveFile[]> {
    const now = Date.now();
    if (this.filesCache && now - this.filesCache.at < this.cacheMs) return this.filesCache.p;
    const p = this.get<{ files: ApiFile[] }>("/api/v2/files").then((d) => d.files.map(fileFromApi));
    this.filesCache = { at: now, p };
    p.catch(() => {
      if (this.filesCache?.p === p) this.filesCache = null;
    });
    return p;
  }

  private async apiFolders(driveId: DriveId): Promise<DriveFolder[]> {
    if (driveId === OTHER_DRIVE) return [];
    const d = await this.get<{ folders: ApiFolder[] }>(`/api/v2/folders?serverId=${encodeURIComponent(driveId)}`);
    return d.folders.map(folderFromApi);
  }

  private result(refused: ApiRefusal[] | undefined, total: number): ActionResult {
    const r: Refusal[] = (refused ?? []).map((x) => ({ kind: x.kind, id: x.id, error: x.error }));
    return { done: Math.max(0, total - r.length), refused: r };
  }

  private static split(items: ItemRef[]): { files: string[]; folders: string[] } {
    return {
      files: items.filter((i) => i.kind === "file").map((i) => i.id),
      folders: items.filter((i) => i.kind === "folder").map((i) => i.id),
    };
  }

  /* ------------------------------------------------------------ session */

  async me(): Promise<Account | null> {
    try {
      const d = await this.get<ApiMe>("/api/auth/me");
      if (!d.authenticated || !d.userId) return null;
      return {
        id: d.userId,
        name: d.username ?? "",
        avatarUrl: d.avatarUrl ?? null,
        hasVault: d.hasVault === true,
        hasDrives: d.hasServers === true,
        uploadLimitBytes: d.uploadLimitBytes ?? null,
      };
    } catch (e) {
      if (e instanceof DriveError && e.status === 401) return null;
      throw e;
    }
  }

  async ping(timeoutMs = 8000): Promise<boolean> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await this.f(`${this.base}/api/health`, { cache: "no-store", signal: ctl.signal });
      const ok = res.ok;
      this.setState(ok ? "connected" : "connecting");
      return ok;
    } catch {
      this.setState("connecting");
      return false;
    } finally {
      clearTimeout(t);
    }
  }

  signInUrl(): string | null {
    return `${this.base}/login`;
  }

  async signOut(): Promise<void> {
    await this.req("POST", "/api/auth/logout");
  }

  /** The website has one account: the session cookie's (multiAccount is off). */
  async accounts(): Promise<SignedInAccount[]> {
    const me = await this.me();
    return me ? [{ ...me, active: true }] : [];
  }

  /* ------------------------------------------------------------ catalogue */

  async drives(): Promise<Drive[]> {
    const [servers, files] = await Promise.all([this.get<{ servers: ApiServer[] }>("/api/v2/servers"), this.allFiles()]);
    const drives = servers.servers.map(driveFromApi);
    const other = files.filter((f) => f.driveId === OTHER_DRIVE);
    if (other.length > 0) {
      drives.push({
        id: OTHER_DRIVE,
        name: "Other files",
        role: "owner",
        canUpload: false,
        uploadLimitBytes: null,
        memberCount: 1,
        fileCount: other.length,
        totalBytes: other.reduce((n, f) => n + f.size, 0),
        guildId: null,
      });
    }
    this.drivesCache = drives;
    return drives;
  }

  async folders(driveId: DriveId): Promise<DriveFolder[]> {
    const [folders, files] = await Promise.all([this.apiFolders(driveId), this.allFiles()]);
    return withStats(folders, files.filter((f) => f.driveId === driveId));
  }

  async list(place: Place): Promise<Listing> {
    switch (place.view) {
      case "folder": {
        const [folders, files] = await Promise.all([this.apiFolders(place.driveId), this.allFiles()]);
        const inDrive = files.filter((f) => f.driveId === place.driveId);
        if (place.driveId === OTHER_DRIVE) return { folders: [], files: inDrive };
        if (place.folderId && !folders.some((f) => f.id === place.folderId)) throw new DriveError("Folder not found", 404);
        return {
          folders: withStats(
            folders.filter((f) => f.parentId === place.folderId),
            inDrive
          ),
          files: inDrive.filter((f) => f.folderId === place.folderId),
        };
      }
      case "starred": {
        const [d, files] = await Promise.all([this.get<{ files: ApiFile[]; folders: ApiFolder[] }>("/api/v2/stars"), this.allFiles()]);
        return { folders: withStats(d.folders.map(folderFromApi), files), files: d.files.map(fileFromApi) };
      }
      case "recent": {
        const d = await this.get<{ files: ApiFile[] }>("/api/v2/recents?limit=50");
        return { folders: [], files: d.files.map(fileFromApi) };
      }
      case "trash": {
        const q = place.driveId ? `?serverId=${encodeURIComponent(place.driveId)}` : "";
        const d = await this.get<{ files: ApiFile[]; folders: ApiFolder[] }>(`/api/v2/trash${q}`);
        const all = d.files.map(fileFromApi);
        const folders = withTrashStats(
          d.folders.map(folderFromApi).filter((f) => !f.trashedWith || f.trashedWith === f.id),
          all
        );
        const shown = new Set(folders.map((f) => f.id));
        const files = all.filter((f) => !f.trashedWith || !shown.has(f.trashedWith));
        return { folders, files };
      }
    }
  }

  async search(query: SearchQuery): Promise<SearchHit[]> {
    const p = new URLSearchParams();
    p.set("q", query.q);
    if (query.type) p.set("type", query.type);
    if (query.driveId) p.set("serverId", query.driveId);
    if (query.uploader) p.set("uploader", query.uploader);
    if (query.after) p.set("after", query.after);
    if (query.before) p.set("before", query.before);
    if (query.minSize != null) p.set("minSize", String(query.minSize));
    if (query.maxSize != null) p.set("maxSize", String(query.maxSize));
    if (query.limit != null) p.set("limit", String(query.limit));
    const d = await this.get<{ mode: string; hits: ApiSearchHit[] }>(`/api/v2/search?${p}`);
    return d.hits.map((h) => {
      if (h.kind === "folder") {
        const { kind: _k, score, ...folder } = h;
        return { score, item: folderFromApi(folder) };
      }
      const { kind: _k, score, ...file } = h;
      return { score, item: fileFromApi(file) };
    });
  }

  /* ------------------------------------------------------------ changes */

  async createFolder(at: FolderRef, name: string): Promise<DriveFolder> {
    try {
      const d = await this.req<{ folder: ApiFolder }>("POST", "/api/v2/folders", {
        serverId: at.driveId,
        parentId: at.folderId,
        name,
      });
      this.invalidate(at.driveId);
      return { ...folderFromApi(d.folder), stats: { files: 0, bytes: 0, pieces: 0 } };
    } catch (e) {
      if (e instanceof DriveError && e.status === 409) throw new DriveError(FOLDER_EXISTS, 409);
      throw e;
    }
  }

  async rename(item: ItemRef, name: string): Promise<void> {
    try {
      if (item.kind === "file") await this.req("PATCH", `/api/v2/files/${encodeURIComponent(item.id)}`, { title: name });
      else await this.req("PATCH", `/api/v2/folders/${encodeURIComponent(item.id)}`, { name });
    } catch (e) {
      if (item.kind === "folder" && e instanceof DriveError && e.status === 409) throw new DriveError(FOLDER_EXISTS, 409);
      throw e;
    } finally {
      this.filesCache = null;
    }
    this.invalidate();
  }

  async move(items: ItemRef[], to: FolderRef): Promise<ActionResult> {
    const refused: Refusal[] = [];
    let done = 0;
    for (const it of items) {
      try {
        if (it.kind === "file") await this.req("PATCH", `/api/v2/files/${encodeURIComponent(it.id)}`, { folderId: to.folderId });
        else await this.req("PATCH", `/api/v2/folders/${encodeURIComponent(it.id)}`, { parentId: to.folderId });
        done++;
      } catch (e) {
        if (e instanceof DriveError && e.unreachable) {
          this.invalidate(to.driveId);
          throw e;
        }
        const msg = e instanceof DriveError && e.status === 409 && it.kind === "folder" ? FOLDER_EXISTS : e instanceof Error ? e.message : String(e);
        refused.push({ kind: it.kind, id: it.id, error: msg });
      }
    }
    if (done > 0) this.invalidate(to.driveId);
    return { done, refused };
  }

  /**
   * Sends a bulk action in requests of at most MAX_BATCH items (the server's cap) and adds up the
   * results. If a later request fails, what earlier ones did still counts: it's reported, then thrown
   * only when nothing was done at all.
   */
  private async batched(
    items: ItemRef[],
    send: (part: { files: string[]; folders: string[] }) => Promise<ApiRefusal[]>
  ): Promise<ActionResult> {
    const refused: Refusal[] = [];
    let done = 0;
    try {
      for (let i = 0; i < items.length; i += MAX_BATCH) {
        const part = items.slice(i, i + MAX_BATCH);
        const r = this.result(await send(WebBackend.split(part)), part.length);
        done += r.done;
        refused.push(...r.refused);
      }
    } catch (e) {
      if (done === 0 && refused.length === 0) throw e;
      const sent = done + refused.length;
      const msg = e instanceof Error ? e.message : String(e);
      for (const it of items.slice(sent)) refused.push({ kind: it.kind, id: it.id, error: msg });
    } finally {
      this.invalidate();
    }
    return { done, refused };
  }

  async star(items: ItemRef[], on: boolean): Promise<ActionResult> {
    return this.batched(items, async (part) => (await this.req<{ refused: ApiRefusal[] }>("POST", "/api/v2/stars", { ...part, on })).refused);
  }

  async trash(items: ItemRef[]): Promise<ActionResult> {
    return this.batched(items, async (part) => (await this.req<{ refused: ApiRefusal[] }>("POST", "/api/v2/trash", part)).refused);
  }

  async restore(items: ItemRef[]): Promise<ActionResult> {
    return this.batched(items, async (part) => (await this.req<{ refused: ApiRefusal[] }>("POST", "/api/v2/trash/restore", part)).refused);
  }

  async deleteForever(items: ItemRef[]): Promise<ActionResult> {
    return this.batched(items, async (part) => {
      const d = await this.req<{ refused: ApiRefusal[]; failed?: Array<{ fileId?: string; id?: string; error?: string }> }>("DELETE", "/api/v2/trash", part);
      return [...(d.refused ?? []), ...failedAsRefused(d.failed)];
    });
  }

  async emptyTrash(driveId?: DriveId): Promise<ActionResult> {
    const d = await this.req<{
      deleted: { files: string[]; folders: string[] };
      refused: ApiRefusal[];
      failed?: Array<{ fileId?: string; id?: string; error?: string }>;
    }>("DELETE", "/api/v2/trash", driveId ? { all: true, serverId: driveId } : { all: true });
    this.invalidate(driveId);
    const refused = [...(d.refused ?? []), ...failedAsRefused(d.failed)].map((x) => ({ kind: x.kind, id: x.id, error: x.error }));
    return { done: d.deleted.files.length + d.deleted.folders.length, refused };
  }

  /* ------------------------------------------------------------ sharing */

  async members(driveId: DriveId): Promise<Member[]> {
    const d = await this.get<{ members: ApiMember[] }>(`/api/v2/servers/${encodeURIComponent(driveId)}/members`);
    return d.members.map((m) => ({ id: m.userId, name: m.name, avatarUrl: m.avatarUrl, role: m.role, canUpload: m.canUpload, joinedAt: m.joinedAt }));
  }

  async invites(driveId: DriveId): Promise<Invite[]> {
    const d = await this.get<{ invites: ApiInvite[] }>(`/api/v2/servers/${encodeURIComponent(driveId)}/invites`);
    return d.invites.map(({ hint, createdAt, expiresAt, maxUses, uses }) => ({ hint, createdAt, expiresAt, maxUses, uses }));
  }

  async makeInvite(driveId: DriveId, opts: { days: 1 | 7 | 30 | null; maxUses: number | null }): Promise<NewInvite> {
    const d = await this.req<{ invite: Required<ApiInvite> }>("POST", `/api/v2/servers/${encodeURIComponent(driveId)}/invites`, {
      expiresInDays: opts.days,
      maxUses: opts.maxUses,
    });
    const { hint, createdAt, expiresAt, maxUses, uses, code, url } = d.invite;
    return { hint, createdAt, expiresAt, maxUses, uses, code, url };
  }

  async revokeInvite(driveId: DriveId, hint: string): Promise<void> {
    await this.req("DELETE", `/api/v2/servers/${encodeURIComponent(driveId)}/invites/${encodeURIComponent(hint)}`);
  }

  async removeMember(driveId: DriveId, userId: UserId): Promise<void> {
    await this.req("DELETE", `/api/v2/servers/${encodeURIComponent(driveId)}/members/${encodeURIComponent(userId)}`);
    this.invalidate(driveId);
  }

  async previewInvite(code: string): Promise<InvitePreview> {
    const d = await this.get<{ server: { name: string; ownerName: string; memberCount: number; fileCount: number } }>(
      `/api/v2/invites/${encodeURIComponent(code)}`
    );
    return { driveName: d.server.name, ownerName: d.server.ownerName, memberCount: d.server.memberCount, fileCount: d.server.fileCount };
  }

  async acceptInvite(code: string): Promise<Drive> {
    const d = await this.req<{ server: ApiServer }>("POST", `/api/v2/invites/${encodeURIComponent(code)}/accept`);
    this.invalidate(d.server.id);
    return driveFromApi(d.server);
  }

  /* ------------------------------------------------------------ transfers */

  async planUpload(req: UploadPlanRequest): Promise<UploadPlan> {
    const d = await this.req<ApiBatchPlan>("POST", "/api/v2/uploads/batch", {
      serverId: req.to.driveId,
      parentId: req.to.folderId,
      files: req.files,
      ...(req.folders?.length ? { folders: req.folders } : {}),
    });
    if (d.totals.newFolders > 0) this.invalidate(req.to.driveId);
    return { to: { ...req.to }, folders: d.folders, files: d.files, totals: d.totals };
  }

  private publish(job: Job): void {
    const { item: _i, to: _t, abort: _a, ...t } = job;
    this.emit({ type: "transfer", transfer: { ...t } });
  }

  private async driveFor(id: DriveId): Promise<Drive | undefined> {
    const known = this.drivesCache?.find((d) => d.id === id);
    if (known) return known;
    return (await this.drives()).find((d) => d.id === id);
  }

  async upload(to: FolderRef, items: UploadItem[]): Promise<string> {
    const drive = await this.driveFor(to.driveId);
    this.seq += 1;
    const batchId = `w${Date.now().toString(36)}${this.seq}`;
    items.forEach((item, i) => {
      const job: Job = {
        id: `${batchId}-${i + 1}`,
        batchId,
        direction: "up",
        name: item.name,
        driveId: to.driveId,
        folder: item.folder,
        size: item.size,
        bytesDone: 0,
        pieces: Math.max(1, Math.ceil(item.size / PIECE_SIZE)),
        piecesDone: 0,
        status: "queued",
        item,
        to,
      };
      const refusal = refuse(drive, item);
      if (refusal) Object.assign(job, { status: "failed", error: refusal });
      this.jobs.set(job.id, job);
      this.publish(job);
      if (job.status === "queued") this.queue.push(job.id);
    });
    void this.pump();
    return batchId;
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const touched = new Set<DriveId>();
    try {
      for (let id = this.queue.shift(); id; id = this.queue.shift()) {
        const job = this.jobs.get(id);
        if (!job || job.status !== "queued") continue;
        const source = job.item.source;
        if (source.kind !== "file") {
          Object.assign(job, { status: "failed", error: "The website uploads files picked in the browser. Use the desktop app for paths on disk." });
          this.publish(job);
          continue;
        }
        // The drive decides the Discord server. Without it, stop: never let the server guess.
        let drive: Drive | undefined;
        try {
          drive = await this.driveFor(job.driveId);
        } catch (e) {
          Object.assign(job, { status: "failed", error: `Couldn't check the drive before uploading: ${e instanceof Error ? e.message : String(e)}` });
          this.publish(job);
          continue;
        }
        if (!drive?.guildId) {
          Object.assign(job, { status: "failed", error: NOT_IN_DRIVE });
          this.publish(job);
          continue;
        }
        const guildId = drive.guildId;
        const abort = new AbortController();
        job.abort = abort;
        job.status = "running";
        this.publish(job);
        try {
          const fileId = await uploadBlob({
            fetch: this.f,
            baseUrl: this.base,
            guildId,
            folder: job.item.folder,
            name: job.item.name,
            file: source.file,
            signal: abort.signal,
            onProgress: (piecesDone, bytesDone, pieces) => {
              Object.assign(job, { piecesDone, bytesDone, pieces });
              this.publish(job);
            },
            ...(this.retryDelayMs ? { retryDelayMs: this.retryDelayMs } : {}),
          });
          Object.assign(job, { status: "done", fileId, bytesDone: job.size, piecesDone: job.pieces });
          this.publish(job);
          touched.add(job.driveId);
        } catch (e) {
          if (abort.signal.aborted) {
            job.status = "cancelled";
          } else {
            Object.assign(job, { status: "failed", error: e instanceof Error ? e.message : String(e) });
          }
          this.publish(job);
        } finally {
          delete job.abort;
        }
      }
    } finally {
      this.running = false;
      if (touched.size) this.filesCache = null;
      for (const d of touched) this.emit({ type: "changed", driveId: d });
    }
  }

  async download(items: ItemRef[]): Promise<void> {
    if (items.some((i) => i.kind === "folder")) throw new DriveError(FOLDER_DOWNLOAD, 400);
    for (const it of items) {
      const url = `${this.base}/api/download/${encodeURIComponent(it.id)}`;
      // Ask first, so a file that can't be fetched gives a message instead of a broken download.
      await this.get<{ ok: boolean }>(`/api/download/${encodeURIComponent(it.id)}?check=1`);
      if (typeof document !== "undefined") {
        const a = document.createElement("a");
        a.href = url;
        a.download = "";
        a.rel = "noopener";
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    }
  }

  async openFile(ref: ItemRef, signal?: AbortSignal): Promise<FileStream> {
    if (ref.kind !== "file") throw new DriveError(FOLDER_DOWNLOAD, 400);
    let res: Response;
    try {
      res = await this.f(`${this.base}/api/download/${encodeURIComponent(ref.id)}`, { credentials: "include", cache: "no-store", ...(signal ? { signal } : {}) });
    } catch (e) {
      if (signal?.aborted) throw e;
      this.setState("connecting");
      throw new DriveError("Can't reach DiscVault", 0);
    }
    if (!res.ok || !res.body) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      const err = new DriveError(data?.error ?? `Something went wrong (HTTP ${res.status})`, res.ok ? 502 : res.status);
      if (err.unreachable) this.setState("connecting");
      throw err;
    }
    this.setState("connected");
    const len = Number(res.headers.get("Content-Length"));
    return { stream: res.body, size: Number.isFinite(len) && len > 0 ? len : null };
  }

  async filesIn(at: FolderRef): Promise<DriveFile[]> {
    const [folders, files] = await Promise.all([this.apiFolders(at.driveId), this.allFiles()]);
    if (!at.folderId) return files.filter((f) => f.driveId === at.driveId);
    if (!folders.some((f) => f.id === at.folderId)) throw new DriveError("Folder not found", 404);
    const inside = new Set<string>([at.folderId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const f of folders) {
        if (f.parentId && inside.has(f.parentId) && !inside.has(f.id)) {
          inside.add(f.id);
          grew = true;
        }
      }
    }
    return files.filter((f) => f.driveId === at.driveId && f.folderId != null && inside.has(f.folderId));
  }

  async cancel(transferId: string): Promise<void> {
    const job = this.jobs.get(transferId);
    if (!job) throw new DriveError("Transfer not found", 404);
    if (job.status === "queued") {
      job.status = "cancelled";
      this.queue = this.queue.filter((x) => x !== transferId);
      this.publish(job);
    } else if (job.status === "running") {
      job.abort?.abort();
    }
  }

  async retry(transferId: string): Promise<void> {
    const job = this.jobs.get(transferId);
    if (!job) throw new DriveError("Transfer not found", 404);
    if (job.status !== "failed" && job.status !== "cancelled") return;
    const refusal = refuse(await this.driveFor(job.driveId), job.item);
    if (refusal) {
      Object.assign(job, { status: "failed", error: refusal });
      this.publish(job);
      return;
    }
    Object.assign(job, { status: "queued", error: undefined, piecesDone: 0, bytesDone: 0 });
    this.publish(job);
    this.queue.push(job.id);
    void this.pump();
  }

  /* ------------------------------------------------------------ settings */

  async channels(): Promise<ChannelSetup> {
    const d = await this.get<{ vault: VaultChannel | null; servers: BotServer[] }>("/api/user/bot-config");
    return { vault: d.vault ?? null, bots: d.servers ?? [] };
  }

  async saveBotServer(ids: BotServerIds): Promise<void> {
    await this.req("POST", "/api/user/bot-config/patch", ids);
    this.invalidate();
  }

  async removeBotServer(guildId: string): Promise<void> {
    await this.req("DELETE", `/api/user/bot-config?guildId=${encodeURIComponent(guildId)}`);
    this.invalidate();
  }

  async renameDrive(driveId: DriveId, name: string): Promise<void> {
    await this.req("PATCH", `/api/v2/servers/${encodeURIComponent(driveId)}`, { name });
    this.invalidate(driveId);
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

function refuse(drive: Drive | undefined, item: UploadItem): string | null {
  if (!drive) return "Server not found";
  if (!drive.canUpload) return "You can't upload into this server yet: connect a vault channel (or a bot of yours) in it first.";
  if (drive.uploadLimitBytes != null && item.size > drive.uploadLimitBytes) {
    const mb = Math.round(drive.uploadLimitBytes / (1024 * 1024));
    return `Over ${mb} MB: the website takes files up to ${mb} MB here. Use the desktop app for bigger files.`;
  }
  return null;
}

function failedAsRefused(failed: Array<{ fileId?: string; id?: string; error?: string }> | undefined): ApiRefusal[] {
  return (failed ?? []).map((f) => ({
    kind: "file" as const,
    id: f.fileId ?? f.id ?? "",
    status: 502,
    error: f.error ?? "Couldn't reach Discord to remove this file. Try again.",
  }));
}
