/**
 * A stateful stand-in for the DiscVault server's HTTP API, for WebBackend's tests: a `fetch` that
 * answers /api/v2/*, /api/upload/*, /api/download/*, /api/auth/* and /api/health with EXACTLY the
 * JSON the real routes send (apps/web/src/app/api/**, lib/file-json.ts, lib/drive-db.ts), status
 * codes included. The rules behind it are FakeStore's, so both backends meet the same data.
 */
import type { ApiBatchPlan, ApiChunk, ApiFile, ApiFolder, ApiInvite, ApiMember, ApiRefusal, ApiServer } from "../src/api";
import { type Fixture, fakeContent, seriesFixture } from "../src/fake/fixture";
import { FakeStore, MESSAGES } from "../src/fake/store";
import { DriveError, type DriveFile, type DriveFolder, type ItemRef, type SearchType } from "../src/types";

const PIECE = 9 * 1024 * 1024;

/** The server's own words, where the fake store's differ. */
const REAL: Record<string, string> = {
  [MESSAGES.folderExists]: "There's already a folder with that name here",
  [MESSAGES.notEditable]: "Only the person who uploaded this file or the server's owner can do that.",
};
const real = (m: string) => REAL[m] ?? m;

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
}

export interface MockApi {
  fetch: typeof fetch;
  store: FakeStore;
  calls: Call[];
  /** Answer the next `times` requests whose path starts with `prefix` with this status and body. */
  failNext(prefix: string, status: number, body?: unknown, times?: number): void;
  /** Network failure (fetch rejects) for the next matching requests. */
  dropNext(prefix: string, times?: number): void;
  signOut(): void;
  /** Chunk uploads received, by file id. */
  chunks: Map<string, Array<{ index: number; size: number; headers: Record<string, string> }>>;
  finalized: Array<Record<string, unknown>>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export function createMockApi(fixture: Fixture = seriesFixture(), clock: () => Date = () => new Date()): MockApi {
  const store = new FakeStore(fixture, clock);
  const calls: Call[] = [];
  const faults: Array<{ prefix: string; status: number; body: unknown; times: number; drop: boolean }> = [];
  const chunks = new Map<string, Array<{ index: number; size: number; headers: Record<string, string> }>>();
  const finalized: Array<Record<string, unknown>> = [];
  const chunkCache = new Map<string, ApiChunk[]>();
  let signedIn = true;
  let msg = 1_580_000_000_000_000_000n;

  const guildOf = (driveId: string) => store.visibleDrives().find((d) => d.id === driveId)?.guildId ?? "200000000000000009";

  const apiChunks = (f: DriveFile): ApiChunk[] => {
    let c = chunkCache.get(f.id);
    if (!c || c.length !== f.pieces) {
      const g = guildOf(f.driveId);
      c = Array.from({ length: f.pieces }, (_, i) => ({
        index: i,
        discordGuildId: g,
        discordChannelId: "300000000000000001",
        discordMessageId: String(1_500_000_000_000_000_000n + BigInt(i)),
        attachmentName: `${f.id}.part${String(i).padStart(6, "0")}.bin`,
        chunkSha256: f.sha256,
      }));
      chunkCache.set(f.id, c);
    }
    return c;
  };

  const apiFile = (f: DriveFile): ApiFile => {
    const out: ApiFile = {
      manifest: {
        version: 1,
        fileId: f.id,
        title: f.name,
        originalFilename: f.originalFilename,
        size: f.size,
        mimeType: f.mimeType,
        chunkSize: PIECE,
        totalChunks: f.pieces,
        fileSha256: f.sha256,
        createdAt: f.addedAt,
        chunks: apiChunks(f),
      },
      postedBy: "bot",
      canDelete: f.canEdit,
      addedAt: f.addedAt,
      serverId: f.driveId,
      folder: f.folderPath,
      folderId: f.folderId,
      uploader: f.uploader,
      webhookId: null,
      canEdit: f.canEdit,
      starred: f.starred,
    };
    return out;
  };
  const trashedFile = (f: DriveFile): ApiFile => ({
    ...apiFile(f),
    trashedAt: f.trashedAt ?? null,
    trashedBy: f.trashedAt ? (f.trashedBy ?? null) : null,
    trashedWith: f.trashedWith ?? null,
  });
  const apiFolder = (f: DriveFolder): ApiFolder => ({
    id: f.id,
    serverId: f.driveId,
    parentId: f.parentId,
    name: f.name,
    path: f.path,
    createdBy: f.createdBy,
    createdAt: f.createdAt,
    trashedAt: f.trashedAt ?? null,
    trashedBy: f.trashedAt ? (f.trashedBy ?? null) : null,
    trashedWith: f.trashedWith ?? null,
    canEdit: f.canEdit,
    starred: f.starred,
  });

  const items = (body: unknown): ItemRef[] | null => {
    const b = body as { files?: unknown; folders?: unknown } | null;
    if (!b || typeof b !== "object") return null;
    const files = Array.isArray(b.files) ? (b.files as string[]) : [];
    const folders = Array.isArray(b.folders) ? (b.folders as string[]) : [];
    if (files.length + folders.length === 0) return null;
    // The server's cap (MAX_ITEMS in apps/web/src/lib/drive-items.ts).
    if (files.length + folders.length > 500) return null;
    return [...files.map((id) => ({ kind: "file" as const, id })), ...folders.map((id) => ({ kind: "folder" as const, id }))];
  };
  const refusals = (r: { refused: Array<{ kind: "file" | "folder"; id: string; error: string }> }): ApiRefusal[] =>
    r.refused.map((x) => ({ ...x, status: x.error === MESSAGES.notEditable ? 403 : 404, error: real(x.error) }));

  async function route(method: string, path: string, q: URLSearchParams, body: unknown, headers: Record<string, string>): Promise<Response> {
    if (path === "/api/health") return json(200, { ok: true, ts: Date.now() });
    if (path.startsWith("/api/v2/invites/") && method === "GET") {
      const code = decodeURIComponent(path.split("/")[4] ?? "");
      const p = store.previewInvite(code);
      return json(200, { server: { name: p.driveName, ownerName: p.ownerName, memberCount: p.memberCount, fileCount: p.fileCount } });
    }
    if (!signedIn) {
      return path === "/api/auth/me" ? json(401, { authenticated: false }) : json(401, { error: "Not signed in" });
    }
    const me = store.me;
    if (!me) return json(401, { error: "Not signed in" });

    if (path === "/api/auth/me") {
      return json(200, {
        authenticated: true,
        userId: me.id,
        username: me.name,
        avatarUrl: me.avatarUrl,
        hasBotConfig: me.hasVault,
        hasWebhookVault: false,
        hasVault: me.hasVault,
        hasServers: store.visibleDrives().length > 0,
        vault: null,
        uploadLimitBytes: me.uploadLimitBytes,
      });
    }
    if (path === "/api/auth/logout") {
      signedIn = false;
      return json(200, { ok: true });
    }

    /* ---- servers */
    if (path === "/api/v2/servers") {
      const servers: ApiServer[] = store.visibleDrives().map((d) => ({
        id: d.id,
        guildId: d.guildId ?? "",
        name: d.name,
        role: d.role,
        canUpload: d.uploadLimitBytes != null,
        canUploadFromWeb: d.canUpload,
        memberCount: d.memberCount,
        fileCount: d.fileCount,
        totalBytes: d.totalBytes,
      }));
      return json(200, { servers });
    }
    const one = path.match(/^\/api\/v2\/servers\/([^/]+)$/);
    if (one && method === "PATCH") {
      const id = decodeURIComponent(one[1] as string);
      const name = (body as { name?: unknown } | null)?.name;
      if (typeof name !== "string") return json(400, { error: "A name can't be empty" });
      const d = store.renameDrive(id, name);
      return json(200, { server: { id: d.id, guildId: d.guildId ?? "", name: d.name, role: d.role } });
    }

    /* ---- settings: vault channel and bot servers (GET /api/user/bot-config's exact shape) */
    if (path === "/api/user/bot-config" && method === "GET") {
      const c = store.channels();
      return json(200, {
        configured: c.bots.length > 0 || c.vault !== null,
        vault: c.vault,
        servers: c.bots.map((b) => ({ guildId: b.guildId, guildName: b.guildName, botUsername: b.botUsername, vaultChannelIds: b.vaultChannelIds, manifestChannelId: b.manifestChannelId })),
      });
    }
    if (path === "/api/user/bot-config" && method === "DELETE") {
      const g = q.get("guildId");
      if (!g) return json(400, { error: "Missing guildId" });
      store.removeBotServer(g);
      return json(200, { ok: true });
    }
    if (path === "/api/user/bot-config/patch" && method === "POST") {
      const b = (body ?? {}) as { guildId?: string; vaultChannelIds?: string[]; manifestChannelId?: string };
      if (!Array.isArray(b.vaultChannelIds) || !b.vaultChannelIds.length || typeof b.manifestChannelId !== "string" || !b.manifestChannelId.trim())
        return json(400, { error: "Missing required fields" });
      store.saveBotServer({ guildId: b.guildId ?? "", vaultChannelIds: b.vaultChannelIds, manifestChannelId: b.manifestChannelId });
      return json(200, { ok: true });
    }
    const sv = path.match(/^\/api\/v2\/servers\/([^/]+)\/(members|invites)(?:\/([^/]+))?$/);
    if (sv) {
      const id = decodeURIComponent(sv[1] as string);
      const sub = decodeURIComponent(sv[3] ?? "");
      if (sv[2] === "members" && method === "GET") {
        const members: ApiMember[] = store.membersOf(id).map((m) => ({
          userId: m.id,
          name: m.name,
          avatarUrl: m.avatarUrl,
          role: m.role,
          canUpload: m.canUpload,
          joinedAt: m.joinedAt,
        }));
        return json(200, { members });
      }
      if (sv[2] === "members" && method === "DELETE") {
        store.removeMember(id, sub);
        return json(200, { ok: true });
      }
      if (sv[2] === "invites" && method === "GET") return json(200, { invites: store.invitesOf(id) });
      if (sv[2] === "invites" && method === "POST") {
        const b = (body ?? {}) as { expiresInDays?: 1 | 7 | 30 | null; maxUses?: number | null };
        const inv = store.makeInvite(id, { days: b.expiresInDays === undefined ? 7 : b.expiresInDays, maxUses: b.maxUses ?? null });
        const invite: ApiInvite = { ...inv, url: `https://discvault.onrender.com/join/${inv.code}` };
        return json(200, { invite });
      }
      if (sv[2] === "invites" && method === "DELETE") {
        store.revokeInvite(id, sub);
        return json(200, { ok: true });
      }
    }
    const acc = path.match(/^\/api\/v2\/invites\/([^/]+)\/accept$/);
    if (acc && method === "POST") {
      const d = store.acceptInvite(decodeURIComponent(acc[1] as string));
      return json(200, {
        server: {
          id: d.id,
          guildId: d.guildId ?? "",
          name: d.name,
          role: d.role,
          canUpload: false,
          canUploadFromWeb: d.canUpload,
          memberCount: d.memberCount,
          fileCount: d.fileCount,
          totalBytes: d.totalBytes,
        } satisfies ApiServer,
      });
    }

    /* ---- files */
    if (path === "/api/v2/files" && method === "GET") {
      if (q.get("trash") === "1") return json(200, { files: store.trashedFiles().map(trashedFile) });
      const visible = new Set(store.visibleDrives().map((d) => d.id));
      return json(200, { files: store.files.filter((f) => !f.trashedAt && visible.has(f.driveId)).map((f) => apiFile(store.file(f.id) as DriveFile)) });
    }
    const fm = path.match(/^\/api\/v2\/files\/([^/]+)$/);
    if (fm && method === "PATCH") {
      const id = decodeURIComponent(fm[1] as string);
      const b = (body ?? {}) as { title?: unknown; folder?: unknown; folderId?: unknown };
      if (b.title === undefined && b.folder === undefined && b.folderId === undefined) return json(400, { error: "Send a title, a folder, or both" });
      const f = store.file(id);
      if (!f) return json(404, { error: "File not found" });
      if (typeof b.title === "string") store.rename({ kind: "file", id }, b.title);
      if (b.folderId !== undefined) {
        const r = store.move([{ kind: "file", id }], { driveId: f.driveId, folderId: (b.folderId as string | null) ?? null });
        const x = r.refused[0];
        if (x) return json(x.error === MESSAGES.notEditable ? 403 : 404, { error: real(x.error) });
      }
      return json(200, { ok: true });
    }

    /* ---- folders */
    if (path === "/api/v2/folders" && method === "GET") {
      const serverId = q.get("serverId");
      if (!serverId) return json(400, { error: "Send a serverId" });
      if (q.get("trash") === "1") return json(200, { folders: store.trashedFolders(serverId).map(apiFolder) });
      return json(200, { folders: store.liveFolders(serverId).map(({ stats: _s, ...f }) => apiFolder(f)) });
    }
    if (path === "/api/v2/folders" && method === "POST") {
      const b = (body ?? {}) as { serverId?: string; parentId?: string | null; name?: string };
      if (typeof b.serverId !== "string") return json(400, { error: "Send a serverId" });
      try {
        const { stats: _s, ...f } = store.createFolder({ driveId: b.serverId, folderId: b.parentId ?? null }, String(b.name ?? ""));
        return json(201, { folder: apiFolder(f) });
      } catch (e) {
        if (e instanceof DriveError && e.status === 409) {
          const existing = store.liveFolders(b.serverId).find((f) => f.parentId === (b.parentId ?? null) && f.name.toLowerCase() === String(b.name).trim().toLowerCase());
          return json(409, { error: real(e.message), ...(existing ? { folder: apiFolder(existing) } : {}) });
        }
        throw e;
      }
    }
    const fo = path.match(/^\/api\/v2\/folders\/([^/]+)$/);
    if (fo) {
      const id = decodeURIComponent(fo[1] as string);
      const cur = store.folders.find((f) => f.id === id && !f.trashedAt);
      if (!cur || !store.isMember(cur.driveId)) return json(404, { error: "Folder not found" });
      if (method === "PATCH") {
        const b = (body ?? {}) as { name?: string; parentId?: string | null };
        if (b.name === undefined && b.parentId === undefined) return json(400, { error: "Send a name, a parentId, or both" });
        if (b.name !== undefined) store.rename({ kind: "folder", id }, b.name);
        if (b.parentId !== undefined) {
          const r = store.move([{ kind: "folder", id }], { driveId: cur.driveId, folderId: b.parentId });
          const x = r.refused[0];
          if (x) throw new DriveError(x.error, x.error === MESSAGES.folderExists ? 409 : x.error === MESSAGES.notEditable ? 403 : 400);
        }
        const now = store.liveFolders(cur.driveId).find((f) => f.id === id) as DriveFolder;
        const { stats: _s, ...plain } = now;
        return json(200, { folder: apiFolder(plain), movedFiles: now.stats?.files ?? 0 });
      }
      if (method === "DELETE") {
        const r = store.trash([{ kind: "folder", id }]);
        const x = r.refused[0];
        if (x) return json(403, { error: real(x.error) });
        return json(200, { ok: true, trashed: { files: 0, folders: 1 } });
      }
    }

    /* ---- stars, recents */
    if (path === "/api/v2/stars" && method === "GET") {
      const l = store.listStarred();
      return json(200, { files: l.files.map(apiFile), folders: l.folders.map(({ stats: _s, ...f }) => apiFolder(f)) });
    }
    if (path === "/api/v2/stars" && method === "POST") {
      const it = items(body);
      if (!it) return json(400, { error: "Send at least one file or folder" });
      const on = (body as { on?: boolean }).on !== false;
      const r = store.star(it, on);
      const ok = it.filter((i) => !r.refused.some((x) => x.id === i.id));
      return json(200, {
        on,
        files: ok.filter((i) => i.kind === "file").map((i) => i.id),
        folders: ok.filter((i) => i.kind === "folder").map((i) => i.id),
        refused: refusals(r),
      });
    }
    if (path === "/api/v2/recents" && method === "GET") {
      const limit = Number(q.get("limit") ?? "50");
      return json(200, { files: store.listRecent(limit).files.map((f) => ({ ...apiFile(f), openedAt: f.openedAt })) });
    }

    /* ---- trash */
    if (path === "/api/v2/trash" && method === "GET") {
      const serverId = q.get("serverId") ?? undefined;
      return json(200, { files: store.trashedFiles(serverId).map(trashedFile), folders: store.trashedFolders(serverId).map(apiFolder) });
    }
    if (path === "/api/v2/trash" && method === "POST") {
      const it = items(body);
      if (!it) return json(400, { error: "Send at least one file or folder" });
      const r = store.trash(it);
      const ok = it.filter((i) => !r.refused.some((x) => x.id === i.id));
      return json(200, {
        trashed: { files: ok.filter((i) => i.kind === "file").map((i) => i.id), folders: ok.filter((i) => i.kind === "folder").map((i) => i.id) },
        refused: refusals(r),
      });
    }
    if (path === "/api/v2/trash/restore" && method === "POST") {
      const it = items(body);
      if (!it) return json(400, { error: "Send at least one file or folder" });
      const r = store.restore(it);
      const ok = it.filter((i) => !r.refused.some((x) => x.id === i.id));
      const folders = ok.filter((i) => i.kind === "folder").map((i) => store.folders.find((f) => f.id === i.id) as DriveFolder);
      return json(200, {
        restored: { files: ok.filter((i) => i.kind === "file").map((i) => i.id), folders: folders.map(apiFolder) },
        refused: refusals(r),
      });
    }
    if (path === "/api/v2/trash" && method === "DELETE") {
      const b = body as { all?: unknown; serverId?: string; files?: unknown; folders?: unknown } | null;
      let it: ItemRef[] | null;
      let r: { done: number; refused: Array<{ kind: "file" | "folder"; id: string; error: string }> };
      if (b?.all === true) {
        const t = store.listTrash(b.serverId);
        it = [...t.folders.map((f) => ({ kind: "folder" as const, id: f.id })), ...t.files.map((f) => ({ kind: "file" as const, id: f.id }))];
        r = store.emptyTrash(b.serverId);
      } else {
        if (b && b.all !== undefined) return json(400, { error: "all must be true (to empty Trash), or leave it out and list files and folders" });
        it = items(b);
        if (!it) return json(400, { error: "Send at least one file or folder" });
        r = store.deleteForever(it);
      }
      const ok = it.filter((i) => !r.refused.some((x) => x.id === i.id));
      return json(200, {
        deleted: { files: ok.filter((i) => i.kind === "file").map((i) => i.id), folders: ok.filter((i) => i.kind === "folder").map((i) => i.id) },
        removedByApp: [],
        failed: [],
        refused: refusals(r),
      });
    }

    /* ---- search */
    if (path === "/api/v2/search" && method === "GET") {
      const text = (q.get("q") ?? "").trim();
      const type = (q.get("type") || undefined) as SearchType | undefined;
      const num = (k: string) => (q.get(k) ? Number(q.get(k)) : undefined);
      const filters = { type, driveId: q.get("serverId") || undefined, uploader: q.get("uploader") || undefined, after: q.get("after") || undefined, before: q.get("before") || undefined };
      if (!text && !Object.values(filters).some(Boolean) && num("minSize") === undefined && num("maxSize") === undefined) {
        return json(400, { error: "Type something to search for, or pick a filter" });
      }
      const hits = store.search({ q: text, ...filters, minSize: num("minSize"), maxSize: num("maxSize"), limit: num("limit") ?? 50 });
      return json(200, {
        mode: "ilike",
        hits: hits.map((h) =>
          h.item.kind === "file"
            ? { kind: "file", score: h.score, ...apiFile(h.item) }
            : { kind: "folder", score: h.score, ...apiFolder((({ stats: _s, ...f }) => f)(h.item)) }
        ),
      });
    }

    /* ---- uploads */
    if (path === "/api/v2/uploads/batch" && method === "POST") {
      const b = (body ?? {}) as { serverId?: string; parentId?: string | null; files?: Array<{ path: string; size: number }>; folders?: string[] };
      if (typeof b.serverId !== "string" || !b.serverId) return json(400, { error: "serverId is required" });
      const plan = store.planUpload({ to: { driveId: b.serverId, folderId: b.parentId ?? null }, files: b.files ?? [], folders: b.folders ?? [] });
      const parent = plan.to.folderId ? store.folders.find((f) => f.id === plan.to.folderId) : null;
      const out: ApiBatchPlan = {
        serverId: b.serverId,
        parent: parent ? { id: parent.id, path: parent.path } : null,
        folders: plan.folders,
        files: plan.files,
        totals: plan.totals,
      };
      return json(200, out);
    }
    if (path === "/api/upload/chunk" && method === "POST") {
      const fileId = headers["x-file-id"] ?? "";
      const index = Number(headers["x-chunk-index"]);
      const size = body instanceof ArrayBuffer ? body.byteLength : 0;
      if (size > PIECE) return json(413, { error: `A piece can be at most ${PIECE} bytes` });
      const list = chunks.get(fileId) ?? [];
      list.push({ index, size, headers });
      chunks.set(fileId, list);
      msg += 1n;
      return json(200, { messageId: String(msg), channelId: "300000000000000001", guildId: headers["x-guild-id"] ?? "200000000000000001", attachmentId: String(msg + 7n) });
    }
    if (path === "/api/upload/finalize" && method === "POST") {
      const b = body as { guildId?: string; folder?: string; fileId: string; filename: string; title?: string; size: number; chunks: unknown[] };
      finalized.push(b as unknown as Record<string, unknown>);
      if (!b.fileId || !b.filename || !b.chunks?.length) return json(400, { error: "Missing required fields" });
      const drive = store.visibleDrives().find((d) => d.guildId === b.guildId) ?? store.visibleDrives()[0];
      if (!drive) return json(409, { error: "No vault channel connected" });
      store.addUploadedFile(drive.id, b.folder ?? "", b.title ?? b.filename, b.size, b.fileId);
      return json(200, { ok: true, fileId: b.fileId });
    }

    /* ---- downloads */
    const dl = path.match(/^\/api\/download\/([^/]+)$/);
    if (dl && method === "GET") {
      const id = decodeURIComponent(dl[1] as string);
      const f = store.file(id);
      if (!f) return json(404, { error: "File not found" });
      store.noteOpened(id);
      if (q.has("check")) return json(200, { ok: true });
      const bytes = fakeContent(f);
      return new Response(bytes as unknown as BodyInit, { status: 200, headers: { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.length) } });
    }

    return json(404, { error: `No route for ${method} ${path}` });
  }

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    let body: unknown = null;
    if (init?.body instanceof ArrayBuffer) body = init.body;
    else if (ArrayBuffer.isView(init?.body)) body = (init?.body as ArrayBufferView).buffer;
    else if (typeof init?.body === "string") body = JSON.parse(init.body);
    calls.push({ method, path: url.pathname, query: url.searchParams, headers, body });

    if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    const fault = faults.find((f) => url.pathname.startsWith(f.prefix) && f.times > 0);
    if (fault) {
      fault.times -= 1;
      if (fault.drop) throw new TypeError("fetch failed");
      return json(fault.status, fault.body ?? { error: `HTTP ${fault.status}` });
    }
    try {
      return await route(method, url.pathname, url.searchParams, body, headers);
    } catch (e) {
      if (e instanceof DriveError) {
        const status = e.status || 400;
        return json(status, { error: real(e.message) });
      }
      throw e;
    }
  }) as typeof fetch;

  return {
    fetch: mockFetch,
    store,
    calls,
    chunks,
    finalized,
    failNext(prefix, status, body, times = 1) {
      faults.push({ prefix, status, body, times, drop: false });
    },
    dropNext(prefix, times = 1) {
      faults.push({ prefix, status: 0, body: null, times, drop: true });
    },
    signOut() {
      signedIn = false;
    },
  };
}
