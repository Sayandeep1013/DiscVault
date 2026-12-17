// A fake DiscVault server and a fake Discord in one small HTTP server, for the
// e2e-ui job and the T1.5 measurements (ARCHITECTURE §6.2). The shell's CI
// build (cargo feature test-hooks) is pointed at it with DISCVAULT_SERVER and
// DISCVAULT_DISCORD_API, signed in with DISCVAULT_TEST_SESSION.
//
// It answers what the engine asks while signed in: health, me, vault, files,
// servers, saving a finished upload, deleting messages, a folder upload's plan
// and the drive's folders; the window's drive actions (new folders, renames,
// moves, stars, Trash, members and invites, as apps/web answers them); and
// Discord's webhook posts (pieces and the manifest) and deletes. The library
// starts with the manifests in packages/core/fixtures/manifests.

import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = fileURLToPath(new URL("../../../../packages/core/fixtures/manifests/", import.meta.url));
const GUILD = "701000000000000001";
const CHANNEL = "702000000000000001";
const WEBHOOK = "703000000000000001";
const TOKEN = "fake-webhook-token";
const SERVER_ID = "sp_ci";
const USER = { userId: "u_ci", username: "ci-runner" };

/** The fixture manifests as library entries. */
export function fixtureLibrary(dir = FIXTURES) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const manifest = JSON.parse(readFileSync(join(dir, f), "utf8"));
      return {
        manifest,
        postedBy: "this-vault",
        canDelete: true,
        addedAt: manifest.createdAt,
        serverId: SERVER_ID,
        folder: "",
        uploader: { id: USER.userId, name: USER.username },
        webhookId: WEBHOOK,
        canEdit: true,
      };
    });
}

/**
 * Starts the server on a free port (or `port`). Returns its URL, a way to
 * slow the fake Discord down, counters, and close().
 */
export async function startFakeServer({ port = 0, pieceDelayMs = 300 } = {}) {
  const state = {
    files: fixtureLibrary(),
    pieceDelayMs,
    nextId: 1507400000000000001n,
    posted: new Set(),
    deleted: new Set(),
    /** Manifest messages of saved uploads (their pieces are in the manifests). */
    manifests: new Set(),
    saved: 0,
    /** The drive's folders by id: { id, path, trashedAt, trashedWith }. */
    folders: new Map(),
    nextFolder: 1,
    /** `file:<id>` and `folder:<id>` the account starred. */
    stars: new Set(),
    /** Live invites: { hint, code, createdAt, expiresAt, maxUses, uses }. */
    invites: [],
    requests: 0,
  };
  const newId = () => String(state.nextId++);
  const now = () => new Date().toISOString();
  const lower = (s) => s.toLowerCase();
  const parentOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const under = (p, root) => lower(p) === lower(root) || lower(p).startsWith(`${lower(root)}/`);
  const liveFolders = () => [...state.folders.values()].filter((f) => !f.trashedAt);
  const folderAt = (path) => liveFolders().find((f) => lower(f.path) === lower(path));
  const liveFiles = () => state.files.filter((f) => !f.trashedAt);
  /** Every folder on the way to `path`, made if missing: [{ folder, created }]. */
  const ensure = (path) => {
    const out = [];
    const parts = path.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      let f = folderAt(p);
      const created = !f;
      if (!f) {
        f = { id: `fo_${state.nextFolder++}`, path: p, createdAt: now(), trashedAt: null, trashedWith: null };
        state.folders.set(f.id, f);
      }
      out.push({ folder: f, created });
    }
    return out;
  };
  const folderJson = (f) => {
    const parent = parentOf(f.path);
    return {
      id: f.id,
      serverId: SERVER_ID,
      parentId: parent ? (folderAt(parent)?.id ?? null) : null,
      name: f.path.slice(f.path.lastIndexOf("/") + 1),
      path: f.path,
      createdBy: { id: USER.userId, name: USER.username },
      createdAt: f.createdAt,
      trashedAt: f.trashedAt,
      trashedBy: f.trashedAt ? USER.userId : null,
      trashedWith: f.trashedWith,
      canEdit: true,
      starred: state.stars.has(`folder:${f.id}`),
    };
  };
  const fileJson = (f) => {
    const { trashedAt, trashedWith, ...rest } = f;
    return {
      ...rest,
      folderId: f.folder ? (folderAt(f.folder)?.id ?? null) : null,
      starred: state.stars.has(`file:${f.manifest.fileId}`),
      ...(trashedAt ? { trashedAt, trashedBy: USER.userId, trashedWith: trashedWith ?? null } : {}),
    };
  };
  const fileById = (id) => state.files.find((f) => f.manifest.fileId === id);
  const byPath = (a, b) => (lower(a.path) < lower(b.path) ? -1 : 1);

  const vault = {
    guildId: GUILD,
    channelId: CHANNEL,
    webhookId: WEBHOOK,
    connectedAt: "2026-12-01T09:00:00.000Z",
    serverId: SERVER_ID,
    // parsed by the engine as a Discord webhook; posts go to DISCVAULT_DISCORD_API
    webhookUrl: `https://discord.com/api/webhooks/${WEBHOOK}/${TOKEN}`,
  };

  const server = http.createServer(async (req, res) => {
    state.requests++;
    const url = new URL(req.url ?? "/", "http://fake");
    const path = url.pathname;
    const body = await readBody(req);
    const send = (status, json) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(json === undefined ? "" : JSON.stringify(json));
    };
    try {
      // ---- test control
      if (path === "/__control" && req.method === "POST") {
        const c = JSON.parse(body.toString("utf8") || "{}");
        if (typeof c.pieceDelayMs === "number") state.pieceDelayMs = c.pieceDelayMs;
        return send(200, { ok: true });
      }
      if (path === "/__stats") return send(200, stats());

      // ---- DiscVault
      if (path === "/api/health") return send(200, { ok: true });
      if (path === "/api/auth/me") return send(200, USER);
      if (path === "/api/v2/vault") {
        return send(200, { vault, hasBotVault: false, username: USER.username, vaults: [vault] });
      }
      if (path === "/api/v2/servers" && req.method === "GET") {
        return send(200, {
          servers: [
            {
              id: SERVER_ID,
              guildId: GUILD,
              name: "CI vault",
              role: "owner",
              canUpload: true,
              memberCount: 1,
              fileCount: state.files.length,
              totalBytes: state.files.reduce((n, f) => n + f.manifest.size, 0),
            },
          ],
        });
      }
      if (path === "/api/v2/files" && req.method === "GET") return send(200, { files: liveFiles().map(fileJson) });
      if (path === "/api/v2/files" && req.method === "POST") {
        const b = JSON.parse(body.toString("utf8"));
        state.files.push({
          manifest: b.manifest,
          postedBy: "this-vault",
          canDelete: true,
          addedAt: new Date().toISOString(),
          serverId: SERVER_ID,
          folder: b.folder ?? "",
          uploader: { id: USER.userId, name: USER.username },
          webhookId: WEBHOOK,
          canEdit: true,
        });
        if (b.folder) ensure(b.folder);
        if (b.manifestMessageId) state.manifests.add(String(b.manifestMessageId));
        state.saved++;
        return send(200, { ok: true });
      }
      if (path === "/api/v2/uploads/batch" && req.method === "POST") {
        const b = JSON.parse(body.toString("utf8"));
        const parent = b.parentId ? state.folders.get(b.parentId) : null;
        if (b.parentId && (!parent || parent.trashedAt)) return send(404, { error: "Folder not found" });
        const full = (dir) => (parent ? (dir ? `${parent.path}/${dir}` : parent.path) : dir);
        const touched = new Map();
        const make = (dir) => {
          for (const { folder, created } of ensure(full(dir))) {
            if (parent && !under(folder.path, parent.path)) continue;
            if (parent && lower(folder.path) === lower(parent.path)) continue;
            const had = touched.get(folder.id);
            touched.set(folder.id, { id: folder.id, path: folder.path, created: created || (had?.created ?? false) });
          }
        };
        const files = (b.files ?? []).map((f) => {
          const i = f.path.lastIndexOf("/");
          const dir = i < 0 ? "" : f.path.slice(0, i);
          const name = f.path.slice(i + 1);
          if (dir) make(dir);
          const folder = full(dir);
          const there = liveFiles().find((x) => lower(x.folder) === lower(folder) && lower(x.manifest.title) === lower(name));
          return {
            path: f.path,
            name,
            folder,
            folderId: folder ? (folderAt(folder)?.id ?? null) : null,
            size: f.size,
            existing: there ? { fileId: there.manifest.fileId, size: there.manifest.size } : null,
          };
        });
        for (const d of b.folders ?? []) make(d);
        const folders = [...touched.values()].sort(byPath);
        return send(200, {
          serverId: b.serverId,
          parent: parent ? { id: parent.id, path: parent.path } : null,
          folders,
          files,
          totals: {
            files: files.length,
            bytes: files.reduce((n, f) => n + f.size, 0),
            folders: folders.length,
            newFolders: folders.filter((f) => f.created).length,
          },
        });
      }
      if (path === "/api/v2/folders" && req.method === "GET") {
        return send(200, { folders: liveFolders().sort(byPath).map(folderJson) });
      }
      if (path === "/api/v2/folders" && req.method === "POST") {
        const b = JSON.parse(body.toString("utf8"));
        const parent = b.parentId ? state.folders.get(b.parentId) : null;
        if (b.parentId && (!parent || parent.trashedAt)) return send(404, { error: "Folder not found" });
        const p = parent ? `${parent.path}/${b.name}` : b.name;
        const there = folderAt(p);
        if (there) return send(409, { error: "A folder with this name is already here", folder: folderJson(there) });
        const made = ensure(p).pop();
        return send(201, { folder: folderJson(made.folder) });
      }
      const folderPatch = path.match(/^\/api\/v2\/folders\/([^/]+)$/);
      if (folderPatch && req.method === "PATCH") {
        const f = state.folders.get(folderPatch[1]);
        if (!f || f.trashedAt) return send(404, { error: "Folder not found" });
        const b = JSON.parse(body.toString("utf8"));
        let parentPath = parentOf(f.path);
        if (b.parentId !== undefined) {
          const p = b.parentId ? state.folders.get(b.parentId) : null;
          if (b.parentId && (!p || p.trashedAt)) return send(404, { error: "Folder not found" });
          if (p && under(p.path, f.path)) return send(400, { error: "A folder can't go inside itself" });
          parentPath = p ? p.path : "";
        }
        const name = b.name ?? f.path.slice(f.path.lastIndexOf("/") + 1);
        const to = parentPath ? `${parentPath}/${name}` : name;
        const clash = folderAt(to);
        if (clash && clash.id !== f.id) return send(409, { error: "A folder with this name is already here" });
        const from = f.path;
        const moved = (p) => to + p.slice(from.length);
        for (const x of liveFolders()) if (under(x.path, from)) x.path = moved(x.path);
        let movedFiles = 0;
        for (const x of liveFiles()) {
          if (x.folder && under(x.folder, from)) {
            x.folder = moved(x.folder);
            movedFiles++;
          }
        }
        return send(200, { folder: folderJson(f), movedFiles });
      }
      const filePatch = path.match(/^\/api\/v2\/files\/([^/]+)$/);
      if (filePatch && req.method === "PATCH") {
        const f = fileById(filePatch[1]);
        if (!f || f.trashedAt) return send(404, { error: "File not found" });
        const b = JSON.parse(body.toString("utf8"));
        if (typeof b.title === "string") f.manifest.title = b.title.trim();
        if (b.folderId !== undefined) {
          const to = b.folderId ? state.folders.get(b.folderId) : null;
          if (b.folderId && (!to || to.trashedAt)) return send(404, { error: "Folder not found in this file's server" });
          f.folder = to ? to.path : "";
        } else if (typeof b.folder === "string") {
          f.folder = b.folder;
          if (b.folder) ensure(b.folder);
        }
        return send(200, { ok: true });
      }
      if (path === "/api/v2/stars" && req.method === "GET") {
        return send(200, {
          files: liveFiles().filter((f) => state.stars.has(`file:${f.manifest.fileId}`)).map(fileJson),
          folders: liveFolders().filter((f) => state.stars.has(`folder:${f.id}`)).map(folderJson),
        });
      }
      if (path === "/api/v2/stars" && req.method === "POST") {
        const b = JSON.parse(body.toString("utf8"));
        const on = b.on !== false;
        const refused = [];
        for (const id of b.files ?? []) {
          if (!fileById(id)) refused.push({ kind: "file", id, status: 404, error: "File not found" });
          else on ? state.stars.add(`file:${id}`) : state.stars.delete(`file:${id}`);
        }
        for (const id of b.folders ?? []) {
          if (!state.folders.get(id)) refused.push({ kind: "folder", id, status: 404, error: "Folder not found" });
          else on ? state.stars.add(`folder:${id}`) : state.stars.delete(`folder:${id}`);
        }
        return send(200, { on, refused });
      }
      if (path === "/api/v2/trash" && req.method === "GET") {
        return send(200, {
          files: state.files.filter((f) => f.trashedAt).map(fileJson),
          folders: [...state.folders.values()].filter((f) => f.trashedAt).sort(byPath).map(folderJson),
        });
      }
      if (path === "/api/v2/trash" && req.method === "POST") {
        const b = JSON.parse(body.toString("utf8"));
        const refused = [];
        const at = now();
        for (const id of b.files ?? []) {
          const f = fileById(id);
          if (!f || f.trashedAt) refused.push({ kind: "file", id, status: 404, error: "File not found" });
          else Object.assign(f, { trashedAt: at, trashedWith: null });
        }
        for (const id of b.folders ?? []) {
          const top = state.folders.get(id);
          if (!top || top.trashedAt) {
            refused.push({ kind: "folder", id, status: 404, error: "Folder not found" });
            continue;
          }
          for (const x of liveFolders()) if (under(x.path, top.path)) Object.assign(x, { trashedAt: at, trashedWith: top.id });
          for (const x of liveFiles()) if (x.folder && under(x.folder, top.path)) Object.assign(x, { trashedAt: at, trashedWith: top.id });
        }
        return send(200, { trashed: {}, refused });
      }
      if (path === "/api/v2/trash/restore" && req.method === "POST") {
        const b = JSON.parse(body.toString("utf8"));
        const refused = [];
        const folders = [];
        const files = [];
        for (const id of b.folders ?? []) {
          const top = state.folders.get(id);
          if (!top || !top.trashedAt) {
            refused.push({ kind: "folder", id, status: 404, error: "Folder not found" });
            continue;
          }
          for (const x of state.folders.values()) if (x.trashedWith === top.id) Object.assign(x, { trashedAt: null, trashedWith: null });
          for (const x of state.files) if (x.trashedWith === top.id) Object.assign(x, { trashedAt: null, trashedWith: null });
          folders.push(folderJson(top));
        }
        for (const id of b.files ?? []) {
          const f = fileById(id);
          if (!f) refused.push({ kind: "file", id, status: 404, error: "Not in Trash" });
          else {
            if (f.trashedAt && f.folder) ensure(f.folder);
            Object.assign(f, { trashedAt: null, trashedWith: null });
            files.push(id);
          }
        }
        return send(200, { restored: { files, folders }, refused });
      }
      if (path === "/api/v2/trash" && req.method === "DELETE") {
        const b = JSON.parse(body.toString("utf8"));
        const files = b.all ? state.files.filter((f) => f.trashedAt).map((f) => f.manifest.fileId) : (b.files ?? []);
        const folders = b.all ? [...state.folders.values()].filter((f) => f.trashedAt).map((f) => f.id) : (b.folders ?? []);
        const gone = new Set(files);
        for (const id of folders) for (const f of state.files) if (f.trashedWith === id) gone.add(f.manifest.fileId);
        state.files = state.files.filter((f) => !(f.trashedAt && gone.has(f.manifest.fileId)));
        for (const id of folders) for (const [k, f] of state.folders) if (f.trashedAt && (k === id || f.trashedWith === id)) state.folders.delete(k);
        return send(200, { deleted: { files: [...gone], folders }, removedByApp: [], failed: [], refused: [] });
      }
      if (path === "/api/v2/recents" && req.method === "GET") return send(200, { files: [] });
      if (path === `/api/v2/servers/${SERVER_ID}/members` && req.method === "GET") {
        return send(200, {
          members: [{ userId: USER.userId, name: USER.username, avatarUrl: null, role: "owner", canUpload: true, joinedAt: "2026-12-01T09:00:00.000Z" }],
        });
      }
      const invites = `/api/v2/servers/${SERVER_ID}/invites`;
      const inviteJson = ({ code: _c, ...rest }) => rest;
      if (path === invites && req.method === "GET") return send(200, { invites: state.invites.map(inviteJson) });
      if (path === invites && req.method === "POST") {
        const b = JSON.parse(body.toString("utf8"));
        const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
        let code = "";
        for (let i = 0; i < 12; i++) code += abc[Math.floor(Math.random() * abc.length)];
        const inv = {
          hint: code.slice(0, 4),
          code,
          createdAt: now(),
          expiresAt: b.expiresInDays ? new Date(Date.now() + b.expiresInDays * 86_400_000).toISOString() : null,
          maxUses: b.maxUses ?? null,
          uses: 0,
        };
        state.invites.push(inv);
        return send(200, { invite: { ...inviteJson(inv), code, url: `http://127.0.0.1:${server.address().port}/join/${code}` } });
      }
      // What an invite code leads to (the Join dialog's preview; a discvault://join/<code> link)
      const preview = path.match(/^\/api\/v2\/invites\/([^/]+)$/);
      if (preview && req.method === "GET") {
        const inv = state.invites.find((i) => i.code === decodeURIComponent(preview[1]));
        if (!inv) return send(404, { error: "This invite is invalid or has expired" });
        return send(200, { server: { name: "CI vault", ownerName: USER.username, memberCount: 1, fileCount: liveFiles().length } });
      }
      const revoke = path.match(new RegExp(`^${invites}/([^/]+)$`));
      if (revoke && req.method === "DELETE") {
        const before = state.invites.length;
        state.invites = state.invites.filter((i) => i.hint !== revoke[1]);
        return before === state.invites.length ? send(404, { error: "Invite not found" }) : send(200, { ok: true });
      }
      const hookDelete = path.match(/^\/api\/v2\/webhooks\/(\d+)\/messages\/delete$/);
      if (hookDelete && req.method === "POST") {
        const ids = JSON.parse(body.toString("utf8")).messageIds ?? [];
        for (const id of ids) state.deleted.add(String(id));
        return send(200, { deleted: ids.length, failed: [] });
      }

      // ---- Discord webhooks
      const post = path.match(/^\/webhooks\/(\d+)\/([^/]+)$/);
      if (post && req.method === "POST") {
        const size = attachmentSize(req.headers["content-type"] ?? "", body);
        await sleep(state.pieceDelayMs);
        const id = newId();
        const att = newId();
        state.posted.add(id);
        return send(200, {
          id,
          attachments: [{ id: att, size, url: `http://127.0.0.1:${server.address().port}/cdn/${att}` }],
        });
      }
      const msg = path.match(/^\/webhooks\/(\d+)\/([^/]+)\/messages\/(\d+)$/);
      if (msg && req.method === "DELETE") {
        state.deleted.add(msg[3]);
        res.writeHead(204);
        return res.end();
      }
      return send(404, { error: `fake server: no route for ${req.method} ${path}` });
    } catch (e) {
      return send(500, { error: String(e) });
    }
  });

  function stats() {
    // messages posted for files that were never saved, and not deleted either
    const kept = new Set(state.manifests);
    for (const f of state.files) for (const c of f.manifest.chunks ?? []) kept.add(c.discordMessageId);
    let orphans = 0;
    for (const id of state.posted) if (!kept.has(id) && !state.deleted.has(id)) orphans++;
    return {
      files: state.files.map((f) => f.manifest.title),
      /** "<folder>/<title>" of files saved into a folder. */
      inFolders: state.files.filter((f) => f.folder).map((f) => `${f.folder}/${f.manifest.title}`),
      saved: state.saved,
      posted: state.posted.size,
      deleted: state.deleted.size,
      orphans,
      requests: state.requests,
    };
  }

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    fixtureNames: fixtureLibrary().map((f) => f.manifest.title),
    setPieceDelay(ms) {
      state.pieceDelayMs = ms;
    },
    stats,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The byte length of the multipart part `files[0]` (the piece or manifest). */
function attachmentSize(contentType, body) {
  const m = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/);
  if (!m) return body.length;
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  let at = 0;
  for (;;) {
    const start = body.indexOf(boundary, at);
    if (start < 0) return 0;
    const headEnd = body.indexOf("\r\n\r\n", start);
    if (headEnd < 0) return 0;
    const head = body.subarray(start, headEnd).toString("utf8");
    const next = body.indexOf(Buffer.concat([Buffer.from("\r\n"), boundary]), headEnd + 4);
    if (next < 0) return 0;
    if (head.includes('name="files[0]"')) return next - (headEnd + 4);
    at = next + 2;
  }
}

// `node e2e/fake-server.mjs [port]`: run it on its own (the measurement job).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2] ?? 0);
  const s = await startFakeServer({ port });
  console.log(`fake server on ${s.url}`);
}
