// A fake DiscVault server and a fake Discord in one small HTTP server, for the
// e2e-ui job and the T1.5 measurements (ARCHITECTURE §6.2). The shell's CI
// build (cargo feature test-hooks) is pointed at it with DISCVAULT_SERVER and
// DISCVAULT_DISCORD_API, signed in with DISCVAULT_TEST_SESSION.
//
// It answers what the engine asks while signed in: health, me, vault, files,
// servers, saving a finished upload, deleting messages, a folder upload's plan
// and the drive's folders; and Discord's webhook posts (pieces and the
// manifest) and deletes. The library starts with the
// manifests in packages/core/fixtures/manifests.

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
    /** The drive's folders by path (a folder upload makes them). */
    folders: new Set(),
    requests: 0,
  };
  const newId = () => String(state.nextId++);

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
      if (path === "/api/v2/files" && req.method === "GET") return send(200, { files: state.files });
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
        if (b.manifestMessageId) state.manifests.add(String(b.manifestMessageId));
        state.saved++;
        return send(200, { ok: true });
      }
      if (path === "/api/v2/uploads/batch" && req.method === "POST") {
        const b = JSON.parse(body.toString("utf8"));
        const made = [];
        const ensure = (folder) => {
          for (let p = folder; p; p = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") {
            if (!state.folders.has(p)) {
              state.folders.add(p);
              made.push(p);
            }
          }
        };
        const files = (b.files ?? []).map((f) => {
          const i = f.path.lastIndexOf("/");
          const folder = i < 0 ? "" : f.path.slice(0, i);
          ensure(folder);
          return { path: f.path, name: f.path.slice(i + 1), folder, folderId: folder ? `fo:${folder}` : null, size: f.size, existing: null };
        });
        for (const d of b.folders ?? []) ensure(d);
        return send(200, {
          serverId: b.serverId,
          parent: null,
          folders: made.map((p) => ({ id: `fo:${p}`, path: p, created: true })),
          files,
          totals: { files: files.length, bytes: 0, folders: made.length, newFolders: made.length },
        });
      }
      if (path === "/api/v2/folders" && req.method === "GET") {
        return send(200, {
          folders: [...state.folders].map((p) => ({
            id: `fo:${p}`,
            serverId: SERVER_ID,
            parentId: null,
            name: p.slice(p.lastIndexOf("/") + 1),
            path: p,
          })),
        });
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
