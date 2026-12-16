import { baseName, joinPath, parentOf, sameName, splitPath } from "../paths";
import { withStats, withTrashStats } from "../stats";
import {
  type Account,
  type ActionResult,
  type BotServerIds,
  type ChannelSetup,
  type Drive,
  DriveError,
  type DriveFile,
  type DriveFolder,
  type DriveId,
  type DriveItem,
  type FolderRef,
  type Invite,
  type InvitePreview,
  type ItemRef,
  type Listing,
  type Member,
  type NewInvite,
  type Refusal,
  type SearchHit,
  type SearchQuery,
  type UploadPlan,
  type UploadPlanRequest,
  type UserId,
} from "../types";
import { type Fixture, fakeSha, mimeOf, piecesOf } from "./fixture";

/** Words the screens show; the same meaning as the server's. */
export const MESSAGES = {
  folderExists: "A folder with this name is already here",
  notEditable: "Only the uploader or the server's owner can change this",
  folderNotFound: "Folder not found",
  fileNotFound: "File not found",
  notInTrash: "Not in Trash",
  intoItself: "A folder can't be moved into itself",
  otherDrive: "Folder not found in this file's server",
  noUploadPath: "You can't upload into this server yet: connect a vault channel (or a bot of yours) in it first.",
  ownerCantLeave: "The owner can't leave their own server",
  ownerOnly: "Only the server's owner can do that",
  notMember: "You are not a member of this server",
  inviteInvalid: "This invite is invalid or has expired",
  serverNotFound: "Server not found",
  folderName: 'A folder name can\'t contain "/"',
  emptyName: "A name can't be empty",
} as const;

interface InviteRec extends Invite {
  code: string;
  driveId: DriveId;
  revoked: boolean;
}

const clone = <T>(v: T): T => structuredClone(v);
const lc = (s: string) => s.toLowerCase();

function randomCode(n: number): string {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  let s = "";
  for (let i = 0; i < n; i++) s += abc[Math.floor(Math.random() * abc.length)];
  return s;
}

/**
 * The server's rules, in memory, for one signed-in person. FakeBackend wraps it with timing and
 * events; the tests' mock HTTP API serves it in the real JSON shapes. Everything returned is a copy.
 */
export class FakeStore {
  me: Account | null;
  private drives = new Map<DriveId, Drive>();
  private members = new Map<DriveId, Member[]>();
  private invites: InviteRec[] = [];
  folders: DriveFolder[] = [];
  files: DriveFile[] = [];
  /** Recent and Starred are each person's own: by user id, then file id or "kind:id". */
  private recentsBy = new Map<UserId, Map<string, string>>();
  private starsBy = new Map<UserId, Set<string>>();
  /** The fixture's `me`: drives keep their stored canUpload for them; other accounts get their member row's. */
  private primary: UserId | null;
  /** Every account this store knows (the fixture's `me` and its `others`). */
  readonly accounts: Account[];
  /** Vault channel and bot servers, by user id. */
  private channelsBy = new Map<UserId, ChannelSetup>();
  private seq = 0;
  private clock: () => Date;

  constructor(fixture: Fixture, clock: () => Date = () => new Date()) {
    const f = clone(fixture);
    this.clock = clock;
    this.me = f.me;
    for (const d of f.drives) this.drives.set(d.id, d);
    for (const [id, list] of Object.entries(f.members)) this.members.set(id, list);
    for (const [driveId, list] of Object.entries(f.invites)) {
      for (const inv of list) this.invites.push({ ...inv, code: `${inv.hint}${randomCode(8)}`, driveId, revoked: false });
    }
    if (f.invitable) {
      this.drives.set(f.invitable.drive.id, f.invitable.drive);
      this.members.set(f.invitable.drive.id, f.invitable.members);
      this.invites.push({
        code: f.invitable.code,
        hint: f.invitable.code.slice(0, 4),
        driveId: f.invitable.drive.id,
        createdAt: this.now(),
        expiresAt: null,
        maxUses: null,
        uses: 0,
        revoked: false,
      });
    }
    this.folders = [...f.folders, ...f.trash.folders];
    this.files = [...f.files, ...f.trash.files];
    this.primary = f.me?.id ?? null;
    this.accounts = [...(f.me ? [f.me] : []), ...(f.others ?? []).map((o) => o.account)];
    if (this.primary) {
      this.recentsBy.set(this.primary, new Map(f.recents.map((r) => [r.fileId, r.openedAt])));
      this.starsBy.set(
        this.primary,
        new Set([...this.folders, ...this.files].filter((x) => x.starred).map((x) => `${x.kind}:${x.id}`))
      );
    }
    if (this.primary) this.channelsBy.set(this.primary, f.channels ?? { vault: null, bots: [] });
    for (const o of f.others ?? []) {
      this.recentsBy.set(o.account.id, new Map(o.recents.map((r) => [r.fileId, r.openedAt])));
      this.starsBy.set(o.account.id, new Set(o.stars));
    }
  }

  /** The signed-in person's Recent (file id to when it was opened). */
  private get recents(): Map<string, string> {
    const id = this.me?.id ?? "";
    let m = this.recentsBy.get(id);
    if (!m) {
      m = new Map();
      this.recentsBy.set(id, m);
    }
    return m;
  }
  private get stars(): Set<string> {
    const id = this.me?.id ?? "";
    let s = this.starsBy.get(id);
    if (!s) {
      s = new Set();
      this.starsBy.set(id, s);
    }
    return s;
  }

  now(): string {
    return this.clock().toISOString();
  }
  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}${Date.now().toString(36)}${this.seq.toString(36)}`;
  }
  private get meId(): UserId {
    if (!this.me) throw new DriveError("Not signed in", 401);
    return this.me.id;
  }

  /* ------------------------------------------------------------ access */

  isMember(driveId: DriveId): boolean {
    const id = this.me?.id;
    return !!id && (this.members.get(driveId) ?? []).some((m) => m.id === id);
  }
  isOwner(driveId: DriveId): boolean {
    const id = this.me?.id;
    return !!id && (this.members.get(driveId) ?? []).some((m) => m.id === id && m.role === "owner");
  }
  private requireMember(driveId: DriveId): Drive {
    const d = this.drives.get(driveId);
    if (!d || !this.isMember(driveId)) throw new DriveError(d ? MESSAGES.notMember : MESSAGES.serverNotFound, d ? 403 : 404);
    return d;
  }
  private canEditFile(f: DriveFile): boolean {
    return this.isOwner(f.driveId) || f.uploader?.id === this.me?.id;
  }
  private canEditFolder(f: DriveFolder): boolean {
    if (this.isOwner(f.driveId)) return true;
    const me = this.me?.id;
    if (!me || f.createdBy?.id !== me) return false;
    const inside = this.subtreeIds(f.id);
    return (
      this.folders.every((x) => !inside.has(x.id) || x.createdBy?.id === me) &&
      this.files.every((x) => !x.folderId || !inside.has(x.folderId) || x.uploader?.id === me)
    );
  }

  /* ------------------------------------------------------------ output */

  private outFile(f: DriveFile): DriveFile {
    return { ...clone(f), canEdit: this.canEditFile(f), starred: this.stars.has(`file:${f.id}`) };
  }
  private outFolder(f: DriveFolder): DriveFolder {
    return { ...clone(f), canEdit: this.canEditFolder(f), starred: this.stars.has(`folder:${f.id}`) };
  }
  private liveFilesOf(driveId?: DriveId): DriveFile[] {
    return this.files.filter((f) => !f.trashedAt && (!driveId || f.driveId === driveId));
  }

  visibleDrives(): Drive[] {
    return [...this.drives.values()]
      .filter((d) => this.isMember(d.id))
      .map((d) => {
        const live = this.liveFilesOf(d.id);
        return {
          ...clone(d),
          role: this.isOwner(d.id) ? ("owner" as const) : ("member" as const),
          canUpload:
            this.me?.id === this.primary
              ? d.canUpload
              : ((this.members.get(d.id) ?? []).find((m) => m.id === this.me?.id)?.canUpload ?? false),
          memberCount: (this.members.get(d.id) ?? []).length,
          fileCount: live.length,
          totalBytes: live.reduce((n, f) => n + f.size, 0),
        };
      });
  }

  drive(driveId: DriveId): Drive | undefined {
    return this.visibleDrives().find((d) => d.id === driveId);
  }

  liveFolders(driveId: DriveId): DriveFolder[] {
    this.requireMember(driveId);
    const list = this.folders
      .filter((f) => f.driveId === driveId && !f.trashedAt)
      .sort((a, b) => lc(a.path).localeCompare(lc(b.path)))
      .map((f) => this.outFolder(f));
    return withStats(list, this.liveFilesOf(driveId));
  }

  listFolder(driveId: DriveId, folderId: string | null): Listing {
    this.requireMember(driveId);
    if (folderId) {
      const f = this.folders.find((x) => x.id === folderId && x.driveId === driveId && !x.trashedAt);
      if (!f) throw new DriveError(MESSAGES.folderNotFound, 404);
    }
    const folders = this.folders.filter((f) => f.driveId === driveId && !f.trashedAt && f.parentId === folderId).map((f) => this.outFolder(f));
    const files = this.liveFilesOf(driveId)
      .filter((f) => f.folderId === folderId)
      .map((f) => this.outFile(f));
    return { folders: withStats(folders, this.liveFilesOf(driveId)), files };
  }

  listStarred(): Listing {
    const stars = this.stars;
    const folders = this.folders.filter((f) => stars.has(`folder:${f.id}`) && !f.trashedAt && this.isMember(f.driveId)).map((f) => this.outFolder(f));
    const files = this.files.filter((f) => stars.has(`file:${f.id}`) && !f.trashedAt && this.isMember(f.driveId)).map((f) => this.outFile(f));
    return { folders: withStats(folders, this.liveFilesOf()), files };
  }

  listRecent(limit = 50): Listing {
    const files = this.files
      .filter((f) => !f.trashedAt && this.isMember(f.driveId) && this.recents.has(f.id))
      .map((f) => ({ ...this.outFile(f), openedAt: this.recents.get(f.id) as string }))
      .sort((a, b) => (b.openedAt ?? "").localeCompare(a.openedAt ?? "") || a.id.localeCompare(b.id))
      .slice(0, limit);
    return { folders: [], files };
  }

  /** Files in Trash the caller may restore (top-level ones: those that went with a listed folder are inside it). */
  trashedFiles(driveId?: DriveId): DriveFile[] {
    return this.files
      .filter((f) => !!f.trashedAt && this.isMember(f.driveId) && this.canEditFile(f) && (!driveId || f.driveId === driveId))
      .sort((a, b) => (b.trashedAt ?? "").localeCompare(a.trashedAt ?? ""))
      .map((f) => this.outFile(f));
  }
  /** Folders deleted as themselves (not inside another deleted folder). */
  trashedFolders(driveId?: DriveId): DriveFolder[] {
    return this.folders
      .filter((f) => !!f.trashedAt && f.trashedWith === f.id && this.isMember(f.driveId) && (this.isOwner(f.driveId) || f.createdBy?.id === this.me?.id))
      .filter((f) => !driveId || f.driveId === driveId)
      .sort((a, b) => (b.trashedAt ?? "").localeCompare(a.trashedAt ?? ""))
      .map((f) => this.outFolder(f));
  }
  listTrash(driveId?: DriveId): Listing {
    const all = this.trashedFiles(driveId);
    const folders = withTrashStats(this.trashedFolders(driveId), all);
    const shown = new Set(folders.map((f) => f.id));
    const files = all.filter((f) => !f.trashedWith || !shown.has(f.trashedWith));
    return { folders, files };
  }

  search(q: SearchQuery): SearchHit[] {
    const text = lc(q.q.trim());
    const limit = q.limit ?? 50;
    const hits: SearchHit[] = [];
    const typeOk = (f: DriveFile) => {
      switch (q.type) {
        case undefined:
        case "file":
          return true;
        case "folder":
          return false;
        case "video":
          return f.mimeType.startsWith("video/");
        case "audio":
          return f.mimeType.startsWith("audio/");
        case "image":
          return f.mimeType.startsWith("image/");
        case "document":
          return f.mimeType.startsWith("text/") || f.mimeType === "application/pdf" || f.mimeType.includes("officedocument");
        case "archive":
          return /zip|rar|7z|tar|gzip/.test(f.mimeType);
      }
    };
    const fileHits: SearchHit[] = [];
    for (const f of this.files) {
      if (f.trashedAt || !this.isMember(f.driveId)) continue;
      if (q.driveId && f.driveId !== q.driveId) continue;
      if (q.uploader && f.uploader?.id !== q.uploader) continue;
      if (q.after && f.addedAt < q.after) continue;
      if (q.before && f.addedAt >= q.before) continue;
      if (q.minSize != null && f.size < q.minSize) continue;
      if (q.maxSize != null && f.size > q.maxSize) continue;
      if (!typeOk(f)) continue;
      let score = 0;
      if (text) {
        const inName = lc(f.name).includes(text);
        const inPath = lc(f.folderPath).includes(text);
        if (!inName && !inPath) continue;
        score = (inName ? 3 : 0) + (lc(f.name).startsWith(text) ? 1 : 0) + (inPath ? 1 : 0);
      }
      fileHits.push({ score, item: this.outFile(f) });
    }
    const folderHits: SearchHit[] = [];
    if ((q.type === undefined || q.type === "folder") && q.minSize == null && q.maxSize == null) {
      for (const f of this.folders) {
        if (f.trashedAt || !this.isMember(f.driveId)) continue;
        if (q.driveId && f.driveId !== q.driveId) continue;
        if (q.uploader && f.createdBy?.id !== q.uploader) continue;
        if (q.after && f.createdAt < q.after) continue;
        if (q.before && f.createdAt >= q.before) continue;
        let score = 0;
        if (text) {
          if (!lc(f.name).includes(text)) continue;
          score = 3 + (lc(f.name).startsWith(text) ? 1 : 0);
        }
        folderHits.push({ score, item: this.outFolder(f) });
      }
    }
    fileHits.sort((a, b) => b.score - a.score || (b.item as DriveFile).addedAt.localeCompare((a.item as DriveFile).addedAt) || a.item.id.localeCompare(b.item.id));
    folderHits.sort((a, b) => b.score - a.score || lc((a.item as DriveFolder).path).localeCompare(lc((b.item as DriveFolder).path)));
    hits.push(...folderHits.slice(0, limit), ...fileHits.slice(0, limit));
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  /* ------------------------------------------------------------ folders */

  private liveFolder(id: string): DriveFolder | undefined {
    return this.folders.find((f) => f.id === id && !f.trashedAt);
  }
  private childNamed(driveId: DriveId, parentId: string | null, name: string, except?: string): DriveFolder | undefined {
    return this.folders.find((f) => f.driveId === driveId && f.parentId === parentId && !f.trashedAt && f.id !== except && sameName(f.name, name));
  }
  private subtreeIds(id: string): Set<string> {
    const out = new Set<string>([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of this.folders) {
        if (f.parentId && out.has(f.parentId) && !out.has(f.id)) {
          out.add(f.id);
          grew = true;
        }
      }
    }
    return out;
  }
  private checkName(name: string): string {
    const n = name.trim().replace(/\s+/g, " ");
    if (!n) throw new DriveError(MESSAGES.emptyName, 400);
    if (n.includes("/")) throw new DriveError(MESSAGES.folderName, 400);
    return n;
  }

  createFolder(at: FolderRef, name: string): DriveFolder {
    this.requireMember(at.driveId);
    const n = this.checkName(name);
    const parent = at.folderId ? this.liveFolder(at.folderId) : null;
    if (at.folderId && (!parent || parent.driveId !== at.driveId)) throw new DriveError(MESSAGES.folderNotFound, 404);
    if (this.childNamed(at.driveId, at.folderId, n)) throw new DriveError(MESSAGES.folderExists, 409);
    const f: DriveFolder = {
      kind: "folder",
      id: this.id("fo_"),
      driveId: at.driveId,
      parentId: at.folderId,
      name: n,
      path: joinPath(parent?.path, n),
      createdBy: this.me ? { id: this.me.id, name: this.me.name } : null,
      createdAt: this.now(),
      starred: false,
      canEdit: true,
      trashedAt: null,
      trashedWith: null,
    };
    this.folders.push(f);
    return { ...this.outFolder(f), stats: { files: 0, bytes: 0, pieces: 0 } };
  }

  /** Makes every folder of `path` that's missing (case-insensitive); returns the last, or null for "". */
  ensurePath(driveId: DriveId, path: string): DriveFolder | null {
    let parent: DriveFolder | null = null;
    for (const seg of splitPath(path)) {
      const existing = this.childNamed(driveId, parent?.id ?? null, seg);
      if (existing) {
        parent = existing;
        continue;
      }
      const f: DriveFolder = {
        kind: "folder",
        id: this.id("fo_"),
        driveId,
        parentId: parent?.id ?? null,
        name: seg,
        path: joinPath(parent?.path, seg),
        createdBy: this.me ? { id: this.me.id, name: this.me.name } : null,
        createdAt: this.now(),
        starred: false,
        canEdit: true,
        trashedAt: null,
        trashedWith: null,
      };
      this.folders.push(f);
      parent = f;
    }
    return parent;
  }

  /** After a folder's path changed: its subtree's folder paths and files' paths follow. */
  private repath(root: DriveFolder): void {
    const ids = this.subtreeIds(root.id);
    const byId = new Map(this.folders.map((f) => [f.id, f]));
    const pathOf = (f: DriveFolder): string => {
      const p = f.parentId ? byId.get(f.parentId) : undefined;
      return p ? joinPath(pathOf(p), f.name) : f.name;
    };
    for (const f of this.folders) if (ids.has(f.id)) f.path = pathOf(f);
    for (const f of this.files) if (f.folderId && ids.has(f.folderId)) f.folderPath = byId.get(f.folderId)?.path ?? f.folderPath;
  }

  rename(item: ItemRef, name: string): void {
    if (item.kind === "file") {
      const f = this.files.find((x) => x.id === item.id && !x.trashedAt);
      if (!f || !this.isMember(f.driveId)) throw new DriveError(MESSAGES.fileNotFound, 404);
      if (!this.canEditFile(f)) throw new DriveError(MESSAGES.notEditable, 403);
      const t = name.trim();
      if (!t || t.length > 300) throw new DriveError("A title is 1 to 300 characters", 400);
      f.name = t;
      return;
    }
    const f = this.liveFolder(item.id);
    if (!f || !this.isMember(f.driveId)) throw new DriveError(MESSAGES.folderNotFound, 404);
    if (!this.canEditFolder(f)) throw new DriveError(MESSAGES.notEditable, 403);
    const n = this.checkName(name);
    if (this.childNamed(f.driveId, f.parentId, n, f.id)) throw new DriveError(MESSAGES.folderExists, 409);
    f.name = n;
    this.repath(f);
  }

  private moveOne(item: ItemRef, to: FolderRef): void {
    const target = to.folderId ? this.liveFolder(to.folderId) : null;
    if (to.folderId && !target) throw new DriveError(MESSAGES.folderNotFound, 404);
    if (item.kind === "file") {
      const f = this.files.find((x) => x.id === item.id && !x.trashedAt);
      if (!f || !this.isMember(f.driveId)) throw new DriveError(MESSAGES.fileNotFound, 404);
      if (!this.canEditFile(f)) throw new DriveError(MESSAGES.notEditable, 403);
      if (f.driveId !== to.driveId) throw new DriveError(MESSAGES.otherDrive, 404);
      f.folderId = target?.id ?? null;
      f.folderPath = target?.path ?? "";
      return;
    }
    const f = this.liveFolder(item.id);
    if (!f || !this.isMember(f.driveId)) throw new DriveError(MESSAGES.folderNotFound, 404);
    if (!this.canEditFolder(f)) throw new DriveError(MESSAGES.notEditable, 403);
    if (f.driveId !== to.driveId) throw new DriveError("The folder to move it into wasn't found", 404);
    if (target && this.subtreeIds(f.id).has(target.id)) throw new DriveError(MESSAGES.intoItself, 400);
    if (this.childNamed(f.driveId, target?.id ?? null, f.name, f.id)) throw new DriveError(MESSAGES.folderExists, 409);
    f.parentId = target?.id ?? null;
    this.repath(f);
  }

  move(items: ItemRef[], to: FolderRef): ActionResult {
    return this.each(items, (it) => this.moveOne(it, to));
  }

  private each(items: ItemRef[], fn: (it: ItemRef) => void): ActionResult {
    const refused: Refusal[] = [];
    let done = 0;
    for (const it of items) {
      try {
        fn(it);
        done++;
      } catch (e) {
        refused.push({ kind: it.kind, id: it.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { done, refused };
  }

  star(items: ItemRef[], on: boolean): ActionResult {
    return this.each(items, (it) => {
      const x: DriveItem | undefined =
        it.kind === "file" ? this.files.find((f) => f.id === it.id && !f.trashedAt) : this.liveFolder(it.id);
      if (!x || !this.isMember(x.driveId)) throw new DriveError(it.kind === "file" ? MESSAGES.fileNotFound : MESSAGES.folderNotFound, 404);
      if (on) this.stars.add(`${it.kind}:${it.id}`);
      else this.stars.delete(`${it.kind}:${it.id}`);
      if (this.me?.id === this.primary) x.starred = on;
    });
  }

  trash(items: ItemRef[]): ActionResult {
    const at = this.now();
    return this.each(items, (it) => {
      if (it.kind === "file") {
        const f = this.files.find((x) => x.id === it.id && !x.trashedAt);
        if (!f || !this.isMember(f.driveId)) throw new DriveError(MESSAGES.fileNotFound, 404);
        if (!this.canEditFile(f)) throw new DriveError(MESSAGES.notEditable, 403);
        f.trashedAt = at;
        f.trashedBy = this.me?.id ?? null;
        f.trashedWith = null;
        return;
      }
      const f = this.liveFolder(it.id);
      if (!f || !this.isMember(f.driveId)) throw new DriveError(MESSAGES.folderNotFound, 404);
      if (!this.canEditFolder(f)) throw new DriveError(MESSAGES.notEditable, 403);
      const ids = this.subtreeIds(f.id);
      for (const x of this.folders) {
        if (ids.has(x.id) && !x.trashedAt) {
          x.trashedAt = at;
          x.trashedBy = this.me?.id ?? null;
          x.trashedWith = f.id;
        }
      }
      for (const x of this.files) {
        if (x.folderId && ids.has(x.folderId) && !x.trashedAt) {
          x.trashedAt = at;
          x.trashedBy = this.me?.id ?? null;
          x.trashedWith = f.id;
        }
      }
    });
  }

  restore(items: ItemRef[]): ActionResult {
    return this.each(items, (it) => {
      if (it.kind === "file") {
        const f = this.files.find((x) => x.id === it.id);
        if (!f || !f.trashedAt || !this.isMember(f.driveId) || !this.canEditFile(f)) throw new DriveError(MESSAGES.notInTrash, 404);
        const folder = f.folderId ? this.liveFolder(f.folderId) : null;
        const home = f.folderPath && !folder ? this.ensurePath(f.driveId, f.folderPath) : folder;
        f.folderId = home?.id ?? null;
        f.folderPath = home?.path ?? "";
        f.trashedAt = null;
        f.trashedBy = null;
        f.trashedWith = null;
        return;
      }
      const f = this.folders.find((x) => x.id === it.id);
      if (!f || !f.trashedAt || f.trashedWith !== f.id || !this.isMember(f.driveId)) throw new DriveError(MESSAGES.folderNotFound, 404);
      const parent = f.parentId ? this.liveFolder(f.parentId) : null;
      f.parentId = parent?.id ?? null;
      let name = f.name;
      for (let n = 2; this.childNamed(f.driveId, f.parentId, name, f.id); n++) name = `${f.name} (${n})`;
      f.name = name;
      for (const x of this.folders) {
        if (x.trashedWith === f.id) {
          x.trashedAt = null;
          x.trashedBy = null;
          x.trashedWith = null;
        }
      }
      for (const x of this.files) {
        if (x.trashedWith === f.id) {
          x.trashedAt = null;
          x.trashedBy = null;
          x.trashedWith = null;
        }
      }
      this.repath(f);
    });
  }

  deleteForever(items: ItemRef[]): ActionResult {
    return this.each(items, (it) => {
      if (it.kind === "file") {
        const f = this.files.find((x) => x.id === it.id);
        if (!f || !f.trashedAt || !this.isMember(f.driveId) || !this.canEditFile(f)) throw new DriveError(MESSAGES.notInTrash, 404);
        this.files = this.files.filter((x) => x !== f);
        for (const r of this.recentsBy.values()) r.delete(f.id);
        return;
      }
      const f = this.folders.find((x) => x.id === it.id);
      if (!f || !f.trashedAt || f.trashedWith !== f.id || !this.isMember(f.driveId)) throw new DriveError(MESSAGES.folderNotFound, 404);
      this.folders = this.folders.filter((x) => x.trashedWith !== f.id);
      this.files = this.files.filter((x) => x.trashedWith !== f.id);
    });
  }

  emptyTrash(driveId?: DriveId): ActionResult {
    const t = this.listTrash(driveId);
    const all: ItemRef[] = [
      ...t.folders.map((f) => ({ kind: "folder" as const, id: f.id })),
      ...this.trashedFiles(driveId)
        .filter((f) => !f.trashedWith || !t.folders.some((x) => x.id === f.trashedWith))
        .map((f) => ({ kind: "file" as const, id: f.id })),
    ];
    return this.deleteForever(all);
  }

  /* ------------------------------------------------------------ sharing */

  membersOf(driveId: DriveId): Member[] {
    this.requireMember(driveId);
    const list = clone(this.members.get(driveId) ?? []);
    return list.sort((a, b) => (a.role === "owner" ? -1 : b.role === "owner" ? 1 : a.joinedAt.localeCompare(b.joinedAt)));
  }
  private requireOwner(driveId: DriveId): void {
    this.requireMember(driveId);
    if (!this.isOwner(driveId)) throw new DriveError(MESSAGES.ownerOnly, 403);
  }
  private liveInvite(i: InviteRec): boolean {
    return !i.revoked && (!i.expiresAt || i.expiresAt > this.now()) && (i.maxUses === null || i.uses < i.maxUses);
  }
  invitesOf(driveId: DriveId): Invite[] {
    this.requireOwner(driveId);
    return this.invites
      .filter((i) => i.driveId === driveId && this.liveInvite(i))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ hint, createdAt, expiresAt, maxUses, uses }) => ({ hint, createdAt, expiresAt, maxUses, uses }));
  }
  makeInvite(driveId: DriveId, opts: { days: 1 | 7 | 30 | null; maxUses: number | null }): NewInvite {
    this.requireOwner(driveId);
    if (opts.days !== null && ![1, 7, 30].includes(opts.days)) throw new DriveError("expiresInDays must be 1, 7, 30 or null", 400);
    if (opts.maxUses !== null && (!Number.isInteger(opts.maxUses) || opts.maxUses < 1 || opts.maxUses > 100)) {
      throw new DriveError("maxUses must be a whole number from 1 to 100, or null", 400);
    }
    const code = randomCode(12);
    const createdAt = this.now();
    const rec: InviteRec = {
      code,
      driveId,
      hint: code.slice(0, 4),
      createdAt,
      expiresAt: opts.days === null ? null : new Date(this.clock().getTime() + opts.days * 86_400_000).toISOString(),
      maxUses: opts.maxUses,
      uses: 0,
      revoked: false,
    };
    this.invites.push(rec);
    const { hint, expiresAt, maxUses, uses } = rec;
    return { hint, createdAt, expiresAt, maxUses, uses, code, url: `https://discvault.example/join/${code}` };
  }
  revokeInvite(driveId: DriveId, hint: string): void {
    this.requireOwner(driveId);
    const hits = this.invites.filter((i) => i.driveId === driveId && i.hint === hint && this.liveInvite(i));
    if (hits.length === 0) throw new DriveError("Invite not found", 404);
    for (const i of hits) i.revoked = true;
  }
  removeMember(driveId: DriveId, userId: UserId): void {
    const self = userId === this.meId;
    this.requireMember(driveId);
    if (!self && !this.isOwner(driveId)) throw new DriveError(MESSAGES.ownerOnly, 403);
    const list = this.members.get(driveId) ?? [];
    const m = list.find((x) => x.id === userId);
    if (m?.role === "owner") throw new DriveError(MESSAGES.ownerCantLeave, 403);
    if (!m) throw new DriveError("That person is not a member of this server", 404);
    this.members.set(
      driveId,
      list.filter((x) => x.id !== userId)
    );
  }
  private inviteFor(code: string): InviteRec {
    const i = this.invites.find((x) => x.code === code && this.liveInvite(x));
    if (!i) throw new DriveError(MESSAGES.inviteInvalid, 404);
    return i;
  }
  previewInvite(code: string): InvitePreview {
    const i = this.inviteFor(code);
    const d = this.drives.get(i.driveId) as Drive;
    const members = this.members.get(i.driveId) ?? [];
    return {
      driveName: d.name,
      ownerName: members.find((m) => m.role === "owner")?.name ?? "Unknown",
      memberCount: members.length,
      fileCount: this.liveFilesOf(i.driveId).length,
    };
  }
  acceptInvite(code: string): Drive {
    const i = this.inviteFor(code);
    const me = this.me;
    if (!me) throw new DriveError("Not signed in", 401);
    if (!this.isMember(i.driveId)) {
      i.uses += 1;
      this.members.set(i.driveId, [
        ...(this.members.get(i.driveId) ?? []),
        { id: me.id, name: me.name, avatarUrl: me.avatarUrl, role: "member", canUpload: false, joinedAt: this.now() },
      ]);
    }
    return this.drive(i.driveId) as Drive;
  }

  /* ------------------------------------------------------------ settings */

  channels(): ChannelSetup {
    return clone(this.channelsBy.get(this.meId) ?? { vault: null, bots: [] });
  }
  saveBotServer(ids: BotServerIds): void {
    const setup = this.channelsBy.get(this.meId);
    const bot = setup?.bots.find((b) => b.guildId === ids.guildId);
    if (!setup || !bot) throw new DriveError("No bot config found. Complete setup first.", 404);
    if (!ids.vaultChannelIds.length || !ids.manifestChannelId.trim()) throw new DriveError("Missing required fields", 400);
    bot.vaultChannelIds = [...ids.vaultChannelIds];
    bot.manifestChannelId = ids.manifestChannelId.trim();
  }
  removeBotServer(guildId: string): void {
    const setup = this.channelsBy.get(this.meId);
    if (setup) setup.bots = setup.bots.filter((b) => b.guildId !== guildId);
  }
  renameDrive(driveId: DriveId, name: string): Drive {
    const d = this.requireMember(driveId);
    if (!this.isOwner(driveId)) throw new DriveError(MESSAGES.ownerOnly, 403);
    const n = name.trim().replace(/\s+/g, " ");
    if (!n) throw new DriveError(MESSAGES.emptyName, 400);
    if (n.length > 100) throw new DriveError("A name can be at most 100 characters", 400);
    d.name = n;
    return this.drive(driveId) as Drive;
  }

  /* ------------------------------------------------------------ uploads */

  planUpload(req: UploadPlanRequest): UploadPlan {
    const drive = this.requireMember(req.to.driveId);
    if (!drive.canUpload) throw new DriveError(MESSAGES.noUploadPath, 409);
    const parent = req.to.folderId ? this.liveFolder(req.to.folderId) : null;
    if (req.to.folderId && (!parent || parent.driveId !== drive.id)) throw new DriveError(MESSAGES.folderNotFound, 404);
    if (req.files.length + (req.folders?.length ?? 0) === 0) throw new DriveError("Send at least one file or folder", 400);
    const seen = new Set<string>();
    for (const f of req.files) {
      const p = lc(splitPath(f.path.replace(/\\/g, "/")).join("/"));
      if (!p) throw new DriveError("Every file needs a path", 400);
      if (seen.has(p)) throw new DriveError(`"${f.path}" is in the list twice`, 400);
      seen.add(p);
    }
    const dirs = new Set<string>();
    const addDir = (path: string) => {
      const segs = splitPath(path);
      for (let i = 1; i <= segs.length; i++) dirs.add(segs.slice(0, i).join("/"));
    };
    for (const f of req.files) addDir(parentOf(splitPath(f.path.replace(/\\/g, "/")).join("/")));
    for (const d of req.folders ?? []) addDir(d.replace(/\\/g, "/"));
    const ordered = [...dirs].sort((a, b) => splitPath(a).length - splitPath(b).length || a.localeCompare(b));
    const made = new Map<string, { folder: DriveFolder; created: boolean }>(); // lower-case relative path
    for (const rel of ordered) {
      const up = parentOf(rel);
      const parentFolder = up ? made.get(lc(up))?.folder ?? null : parent;
      const name = baseName(rel);
      const existing = this.childNamed(drive.id, parentFolder?.id ?? null, name);
      if (existing) {
        made.set(lc(rel), { folder: existing, created: false });
        continue;
      }
      const f = this.createFolder({ driveId: drive.id, folderId: parentFolder?.id ?? null }, name);
      made.set(lc(rel), { folder: this.liveFolder(f.id) as DriveFolder, created: true });
    }
    const files = req.files.map((f) => {
      const rel = splitPath(f.path.replace(/\\/g, "/")).join("/");
      const dir = parentOf(rel);
      const folder = dir ? made.get(lc(dir))?.folder ?? null : parent;
      const name = baseName(rel);
      const existing = this.files.find(
        (x) => !x.trashedAt && x.driveId === drive.id && x.folderId === (folder?.id ?? null) && sameName(x.name, name)
      );
      return {
        path: f.path,
        name,
        folder: folder?.path ?? "",
        folderId: folder?.id ?? null,
        size: f.size,
        existing: existing ? { fileId: existing.id, size: existing.size } : null,
      };
    });
    const folders = ordered.map((rel) => {
      const m = made.get(lc(rel)) as { folder: DriveFolder; created: boolean };
      return { id: m.folder.id, path: m.folder.path, created: m.created };
    });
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

  /** Saves a finished upload, making its folder path if needed. */
  addUploadedFile(driveId: DriveId, folder: string, name: string, size: number, fileId?: string): DriveFile {
    const home = this.ensurePath(driveId, folder);
    const me = this.me;
    const id = fileId ?? `vv_${randomCode(7).replace(/[_-]/g, "x")}`;
    const f: DriveFile = {
      kind: "file",
      id,
      driveId,
      name,
      originalFilename: name,
      size,
      mimeType: mimeOf(name),
      pieces: piecesOf(size),
      sha256: fakeSha(id),
      folderId: home?.id ?? null,
      folderPath: home?.path ?? "",
      addedAt: this.now(),
      uploader: me ? { id: me.id, name: me.name } : null,
      starred: false,
      canEdit: true,
      trashedAt: null,
      trashedWith: null,
    };
    this.files.push(f);
    return this.outFile(f);
  }

  file(id: string): DriveFile | undefined {
    const f = this.files.find((x) => x.id === id && !x.trashedAt && this.isMember(x.driveId));
    return f ? this.outFile(f) : undefined;
  }

  noteOpened(fileId: string): void {
    this.recents.set(fileId, this.now());
  }
}
