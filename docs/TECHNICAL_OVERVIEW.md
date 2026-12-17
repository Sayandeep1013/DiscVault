# DiscVault — Technical Overview
### A developer's walkthrough from problem to production

*Updated 17 Dec 2026. Sections 1-9 tell how the bot-based web app and CLI were built (May-Oct 2026), with the parts that have since changed brought up to date. Sections 10-12 cover what came after: vault channels without a bot, the Discord relay and the Windows app 0.1. Section 13 is the December redesign: DiscVault as a drive, one UI shared by the website and the Windows app 0.2. Its full design is in [`docs/redesign/ARCHITECTURE.md`](redesign/ARCHITECTURE.md), the plan in [`docs/redesign/PLAN.md`](redesign/PLAN.md), and every merge with its checks in [`docs/redesign/LOG.md`](redesign/LOG.md). The 0.1 desktop plan, with every check and its evidence, is in [`docs/desktop/PLAN.md`](desktop/PLAN.md).*

---

## 1. The Problem

I needed a way to store large files — primarily videos, 2GB to 30GB in size — and share them with a small group of friends, without paying for cloud storage or an external hard drive.

The key constraints were:
- **Free** — no monthly storage bill
- **Shareable** — friends can download files without manual file transfers
- **Reliable enough** — not production-grade, but not fragile either
- **Private** — files should not be publicly accessible

The observation: Discord already supports file attachments up to **10 MiB per message** on servers without boosts. If you could split a large file into 10MB pieces and upload each piece as a Discord message, the total storage is theoretically unlimited — bounded only by Discord's message history.

This is the core idea behind DiscVault.

---

## 2. Why This Works (and Why It's Non-Trivial)

The naive version of this idea is easy to describe but hard to implement correctly:

1. Split file → upload pieces → download pieces → join them back.

The real challenges are:

- **Integrity** — how do you know the file reconstructed correctly after thousands of network round-trips? A single corrupted byte in a video makes it unplayable.
- **Scale** — a 30GB video becomes ~3,400 chunks. Uploading 3,400 files sequentially would take hours. Too many parallel uploads hit Discord's rate limits.
- **Memory** — you cannot load a 30GB file into RAM, split it, and upload it. The system must work as a stream.
- **Manifest** — after uploading 3,400 chunks across multiple Discord channels, how do you remember where each one is?
- **Resume** — what happens when an upload fails at chunk 2,847? You can't restart from chunk 0.
- **Multi-user** — how do friends access files without sharing your bot token directly?

Each of these required deliberate design decisions.

---

## 3. Architecture Overview

The project is a **pnpm monorepo** with this structure:

```
DiscVault/
├── packages/
│   ├── core/              # Chunker, SHA-256 hashing, manifest schema, file rebuilder
│   ├── discord-adapter/   # Discord REST API client — upload and download chunks (bot path)
│   ├── ui/                # Design system "Pieces": tokens, components, Geist fonts, logo (section 13)
│   ├── drive/             # DriveBackend interface + WebBackend + FakeBackend (section 13)
│   └── screens/           # The drive's screens, shared by the website and the app (section 13)
├── apps/
│   ├── cli/               # Command-line tool: discvault upload / download / list
│   ├── web/               # Next.js website + API backend; serves packages/screens
│   ├── desktop/           # Windows app: Rust workspace (vault-core, engine, shell, app) + ui/ (sections 12-13)
│   └── discord-relay/     # Cloudflare Worker for the server's own Discord calls (section 11)
├── docs/                  # This overview; docs/redesign: plan, architecture, log; docs/desktop: the 0.1 app
└── render.yaml            # Deployment config for Render.com
```

The monorepo pattern means the core logic — chunking, hashing, manifests — is written once and shared across both the CLI and the web app. Since the redesign the same goes for the UI: the website and the Windows app 0.2 render the same React screens (section 13). The Rust app can't import TypeScript, so it reimplements the same manifest JSON, piece names and piece size, and its tests read the same sample manifests as the TypeScript tests (`packages/core/fixtures`): a file stored from any client opens in the others.

---

## 4. The Core Protocol (`packages/core`)

### 4.1 Chunking

Files are read using a **Node.js async generator** that yields 9MB buffers:

```typescript
async function* chunkFile(filePath, chunkSize = 9MB): AsyncGenerator<Chunk> {
  const stream = createReadStream(filePath, { highWaterMark: chunkSize });
  let index = 0;
  for await (const data of stream) {
    yield { index: index++, data, sha256: hashBuffer(data) };
  }
}
```

The chunk size is **9MB** (not 10MB) to stay safely under Discord's 10MB attachment limit with room for HTTP headers.

Key decision: **no Base64 encoding**. Many tutorials encode chunks as Base64 text, which inflates file size by 33%. Discord supports binary file attachments directly, so chunks are uploaded as raw `.bin` files.

### 4.2 SHA-256 Verification

Every chunk gets a SHA-256 hash computed as it's read. The full file also gets a SHA-256 hash computed in the same streaming pass. These are stored in the manifest.

On download, every chunk's hash is verified before writing to disk. After the file is fully assembled, the full-file hash is verified against the original. If anything doesn't match — corruption during upload, a partially-downloaded chunk, a wrong file — it's caught deterministically.

```
Upload: file → SHA-256(file), SHA-256(each chunk) → store in manifest
Download: download chunk → verify SHA-256 → write → after all chunks: verify SHA-256(file)
```

### 4.3 The Manifest

The manifest is a JSON document — the "map" of the entire upload:

```json
{
  "version": 1,
  "fileId": "vv_jec3xKgmF5",
  "title": "Wedding Video",
  "originalFilename": "wedding.mp4",
  "size": 2415919104,
  "mimeType": "video/mp4",
  "chunkSize": 9437184,
  "totalChunks": 256,
  "fileSha256": "a3f8...",
  "createdAt": "2026-05-21T07:00:00.000Z",
  "chunks": [
    {
      "index": 0,
      "discordGuildId": "...",
      "discordChannelId": "...",
      "discordMessageId": "1506858873716347090",
      "attachmentName": "vv_jec3xKgmF5.part000000.bin",
      "chunkSha256": "b2e1...",
      "attachmentId": "1506858873590000000"
    },
    ...
  ]
}
```

After a successful upload, this manifest is posted as a JSON file attachment to Discord: to the dedicated `manifests` channel on the bot path, to the vault channel itself on the webhook path. On the bot path this makes it discoverable by anyone with bot access to the same server: the manifest channel is the shared library. A webhook can't read a channel, so for vault channels the server's database is the record that lists files, and the posted manifest is a human-readable backup.

`attachmentId` was added in Dec 2026 (optional, so old manifests still parse). With the channel, message and attachment ids, a fresh download link can be asked for without reading the message first.

### 4.4 File Rebuilder

The rebuilder takes a manifest and a `getChunkData(index)` function, writes chunks to an output file in order, then verifies the SHA-256:

```typescript
async function rebuildFile({ outputPath, manifest, getChunkData }) {
  const writer = createWriteStream(outputPath);
  for (let i = 0; i < manifest.totalChunks; i++) {
    const data = await getChunkData(i);
    await writeChunk(writer, data);
  }
  const actualHash = await hashFile(outputPath);
  if (actualHash !== manifest.fileSha256) throw new Error("SHA-256 mismatch");
}
```

This is tested with 12 unit tests covering: hash correctness, chunk count accuracy, last-chunk size, end-to-end reconstruct, and mismatch detection.

---

## 5. The Discord Adapter (`packages/discord-adapter`)

### 5.1 REST-only, no WebSocket

A common misconception: you need a running Discord bot (WebSocket connection) to upload files. You don't. Discord has a full REST API. All we need is a bot token and HTTP calls.

We use `@discordjs/rest` in pure REST mode — no gateway, no event handlers, no slash commands. The bot token is just an API key for making HTTP requests.

### 5.2 Uploading Chunks

**First approach (wrong):** Used `FormData` with `passThroughBody: true`:
```typescript
// This didn't work
formData.append("files[0]", new Blob([data]), filename);
rest.post(Routes.channelMessages(channelId), { body: formData, passThroughBody: true });
```

**Root cause:** `@discordjs/rest` v2 changed its file upload API. The `passThroughBody` approach was from older documentation.

**Fix:** The correct `@discordjs/rest` v2 file upload API:
```typescript
rest.post(Routes.channelMessages(channelId), {
  files: [{ data, name: filename, contentType: "application/octet-stream" }],
  body: { attachments: [{ id: "0", filename }] },
});
```

### 5.3 Rate Limiting

Discord enforces rate limits (~5 messages/second per channel). Uploading 3,400 chunks at full speed would result in sustained 429 responses.

Solution: `p-limit` with concurrency of 3, spread across multiple vault channels in round-robin. Rate limit 429 responses trigger exponential backoff using the `Retry-After` header.

### 5.4 Downloading

Downloads hit the Discord CDN directly via `fetch()`. CDN URLs are returned from reading the message. Each chunk is verified against its stored SHA-256 before being accepted.

Discord's attachment links expire (they carry a signature with an expiry time), so links are never stored: every client fetches a fresh one right before it reads a piece.

---

## 6. The CLI (`apps/cli`)

### 6.1 Commands

```bash
discvault init       # Interactive setup: bot token, guild ID, channel IDs
discvault upload <file> --title "Name"
discvault download <fileId> -o output.mp4
discvault list
discvault share <fileId>
```

### 6.2 Resumable Uploads

Every upload gets an `upload_state` table in SQLite tracking per-chunk status:

```sql
CREATE TABLE upload_state (
  file_id      TEXT,
  chunk_index  INTEGER,
  status       TEXT,   -- 'pending' | 'uploaded' | 'failed'
  message_id   TEXT,
  channel_id   TEXT,
  chunk_sha256 TEXT,
  PRIMARY KEY (file_id, chunk_index)
);
```

On upload start, all chunks are inserted as `pending`. As each uploads successfully, it's updated to `uploaded`. On re-run of the same upload, chunks already marked `uploaded` are skipped — the file is streamed again but those chunks' upload tasks are not pushed to the queue.

### 6.3 Critical Bug: camelCase vs snake_case

The most subtle bug in the entire project.

`better-sqlite3` returns column names exactly as they appear in the SQL schema (`snake_case`: `chunk_index`, `file_id`). The TypeScript interface used camelCase (`chunkIndex`, `fileId`).

```typescript
// Interface said this:
interface UploadStateRow { chunkIndex: number; ... }

// But SQLite returned this:
{ chunk_index: 2, file_id: "vv_..." }

// So this was always an empty set:
const pendingIndexes = new Set(rows.map(r => r.chunkIndex)); // Set([undefined])

// And this was always false:
pendingIndexes.has(0) // false — chunk skipped silently!
```

Every chunk was silently skipped. The upload appeared to run (no errors) but nothing was actually sent to Discord. The `upload_state` rows remained `pending`, so the final check `getPendingChunks()` found them all and reported failure.

Fix: rename the TypeScript interface fields to match the actual SQL column names (`chunk_index`, `file_id`, etc.).

---

## 7. The Web Dashboard (`apps/web`)

### 7.1 Stack

- **Next.js 15** with App Router — handles both the React frontend and the backend API routes in one deployment
- **The drive UI from `packages/screens`** since 16 Dec 2026 (section 13): the drive is a single-page app served from one catch-all route, in the monochrome "Pieces" look. The first look (navy blueprint with a dot grid, cyan and a monospace font) is gone
- **PostgreSQL (Neon)** — cloud database, free tier, no data expiry
- **Discord OAuth2** for user authentication

### 7.2 Streaming Upload

**Problem:** A browser can't load a 30GB file into memory. `fetch()` can stream a file body, but Next.js's `request.formData()` buffers the entire body before returning.

**First solution:** Send the file as a raw binary body (`Content-Type: application/octet-stream`) with filename/title as request headers. Read `request.body` as a `ReadableStream<Uint8Array>` on the server, re-chunk it in 9MB pieces with a custom rechunker:

```typescript
async function* rechunk(stream, chunkSize = 9MB) {
  const reader = stream.getReader();
  let buffer = Buffer.alloc(0);
  while (true) {
    const { done, value } = await reader.read();
    if (done) { if (buffer.length > 0) yield buffer; break; }
    buffer = Buffer.concat([buffer, Buffer.from(value)]);
    while (buffer.length >= chunkSize) {
      yield Buffer.from(buffer.subarray(0, chunkSize));
      buffer = Buffer.from(buffer.subarray(chunkSize));
    }
  }
}
```

Server RAM usage: O(chunk_size) = ~9MB regardless of file size.

Progress is streamed back to the browser as **Server-Sent Events** in the same response body.

**Today:** the one long streamed request failed in browsers with `ERR_HTTP2_PROTOCOL_ERROR`, so since May 2026 the browser does the cutting. `File.slice()` reads one 9 MB window at a time (it never loads the file), WebCrypto hashes it, and each piece is its own `POST /api/upload/chunk`, three in flight at once. A failed piece is retried on its own (network errors, 5xx and 429 only). When every piece is up, `POST /api/upload/finalize` saves the manifest. The server still holds at most one piece per request in memory.

### 7.3 Streaming Download — The Crash

**Problem:** Initial download implementation:
```typescript
// Buffered everything in server RAM:
const combined = Buffer.concat(chunkBuffers); // 2.3 GB in RAM
return new NextResponse(combined, ...);       // sent all at once
// Browser then loaded 2.3 GB as a Blob
// Total: ~4.6 GB RAM → browser crash
```

**Fix:** Stream chunks one at a time from Discord CDN directly into the browser's download stream:

```typescript
const stream = new ReadableStream({
  async start(controller) {
    for (const chunk of manifest.chunks) {
      const data = await downloadChunkFromDiscord(chunk);
      controller.enqueue(data); // 9 MB at a time
    }
    controller.close();
  }
});
return new Response(stream, { headers: { "Content-Disposition": ... } });
```

On the client: instead of `fetch()` + `blob()`, use a plain anchor tag click (since Dec 2026, after a quick `?check=1` request, below):
```typescript
const a = document.createElement("a");
a.href = `/api/download/${fileId}`;
a.click();
```

This hands control to the browser's native download manager, which streams to disk without any JavaScript memory allocation.

**Failing before the download starts (Dec 2026).** Once the browser's download manager has the response, a failure can only show as a broken download. So the route now reaches the first piece before it answers, and the library button first asks `/api/download/<id>?check=1`. If Discord refuses, the card says why ("Discord is turning away DiscVault's server for a short while… Try again in about 24 minutes") and no download starts.

### 7.4 Filename Encoding Bug

Downloaded files had names like `%E0%A6%BE%E0%A6%A8%E0%A7%8D...` instead of the actual Bengali characters.

**Root cause:** `Content-Disposition: attachment; filename="${encodeURIComponent(name)}"` — the browser treats the value as literal text, not URL-encoded. It displays the `%XX` sequences as-is.

**Fix:** RFC 5987 encoding:
```
Content-Disposition: attachment; filename="fallback.mp4"; filename*=UTF-8''%E0%A6%BE...
```

The `filename*=UTF-8''` prefix tells the browser this is UTF-8 URL-encoded, which it decodes correctly.

### 7.5 Authentication

**Architecture:** Discord OAuth2 ("Sign in with Discord") for identity. Each user stores their own bot configuration (token, server ID, channel IDs) server-side encrypted.

**Two separate Discord applications:**
- **OAuth2 App** (DiscVaultAuth) — used for login, reads only the user's Discord username. Created once by the service developer.
- **Bot** — used for uploading/downloading chunks. Created by each user for their own Discord server.

This separation means DiscVault never needs admin access to your server. Your bot lives in your server under your control.

**Since Dec 2026 most people need no bot at all** (section 10): signing in can also ask Discord for a webhook to one channel the user picks. The bot stays as "Advanced" for existing vaults, the CLI and sharing with friends.

**Sessions** are random 32-byte tokens, stored **hashed** (SHA-256) since Dec 2026, so a database leak doesn't hand out live sign-ins. The Windows app signs in through the system browser with a loopback redirect and PKCE (section 12) and gets a 90-day device session that renews on use.

**Bot token encryption:** AES-256-GCM. Each token gets a unique 96-bit IV. The 128-bit GCM auth tag is stored alongside to detect tampering. The decryption key lives only in the server's `ENCRYPTION_KEY` environment variable.

### 7.6 OAuth2 Cookie Bug

**Problem:** After Discord redirected back to the callback, the session cookie wasn't reaching the browser.

**Root cause:** A `307 Temporary Redirect` response with `Set-Cookie` headers. Some browsers don't reliably process `Set-Cookie` on redirect responses before following the redirect — especially when the redirect chain crosses domains (Discord → our server).

**Fix:** Return a `200` response with a tiny HTML page that sets the cookie in the initial response body, then uses `window.location.replace()` for the navigation. The browser processes the cookie from the 200 response before any navigation occurs.

```typescript
const html = `<script>window.location.replace("${redirectTo}");</script>`;
const res = new NextResponse(html, { status: 200, headers: { "Content-Type": "text/html" } });
res.cookies.set("dv_session", sessionToken, { httpOnly: true, sameSite: "lax", ... });
return res;
```

---

## 8. Database Design

### 8.1 SQLite → PostgreSQL

Started with `better-sqlite3` (synchronous, local file). Works perfectly for the CLI on a single machine.

For production deployment on a cloud server (Render.com), local file storage resets on every restart. Migrated to **PostgreSQL** (Neon — free, serverless, never resets).

The migration required:
- Replacing all synchronous DB calls with async/await
- Changing parameter placeholders from `?` to `$1, $2, ...`
- Updating `INSERT OR IGNORE/REPLACE` to `ON CONFLICT DO NOTHING/UPDATE`

### 8.2 Schema

```sql
users         -- Discord user ID, username, avatar
sessions      -- Random 32-byte hex token, user_id, expiry, source (web/cli)
bot_configs   -- Per-user vault: kind 'bot' (encrypted bot token, guild ID, channel IDs)
              --   or kind 'webhook' (webhook id, encrypted webhook token, active flag)
files         -- Manifests (for vault channels, the only list), webhook_id of the poster
upload_state  -- Per-chunk upload progress (for resume)
login_codes   -- One-time codes for the desktop sign-in (2 minutes)
spaces, space_members, space_invites
              -- Shared drives: one per Discord server, its members and invite links (Dec 2026)
folders       -- The drive's folder tree (files.folder points into it)
stars, recents
              -- Per-user Starred and Recent
```

Trash is columns on `files` (`trashed_at`, `trashed_by`, `trashed_with`); a purge job deletes the pieces from Discord after 30 days (`purge_next_at`, `purge_attempts`).

A webhook vault is a row in `bot_configs` with `kind = 'webhook'`, not a new table: listing, sharing and download code already joined on `bot_configs.guild_id`, so they kept working. After **Change channel** the old webhook stays, marked inactive, so files in the old channel stay downloadable and deletable.

---

## 9. Deployment

### 9.1 Render.com

Render hosts the Next.js app as a Node.js web service. The monorepo build command:

```bash
npm install -g pnpm && \
pnpm install && \
pnpm --filter @discvault/core build && \
pnpm --filter @discvault/discord-adapter build && \
pnpm --filter @discvault/web build
```

Pushing to `main` deploys. CI (GitHub Actions) builds the web app and runs its tests on every pull request.

**Node.js version issue:** Render's default Node.js 26.2.0 is too new for `better-sqlite3` (used by the CLI package) — the V8 API changed and the native binding wouldn't compile. Fixed by adding `.nvmrc` pinning Node to `20` (LTS), which has prebuilt binaries.

### 9.2 Free tier constraints

| Concern | Reality |
|---|---|
| RAM | Fine — we stream 9MB chunks, not whole files |
| Spin-down | Mitigated by UptimeRobot pinging `/api/health` every 5 minutes |
| Bandwidth | 100GB/month free — fine for small groups |
| Database | Neon free Postgres — 512MB, no data expiry |
| Shared IP addresses | Discord sometimes blocks Render's shared outgoing addresses. The server's own Discord calls go through a relay (section 11) |
| Cold start | The Windows app pings `/api/health` first and shows "Waking up DiscVault…" for up to 90 s |

---

## 10. Vault Channels Without a Bot (Dec 2026)

Making your own bot meant the Discord developer portal, a token, permissions and channel IDs: too much for most people. Discord's OAuth2 has a scope, `webhook.incoming`, that shows the user Discord's own screen: pick a server and a channel, press Authorize. DiscVault gets back a webhook for that one channel.

A webhook can post, fetch and delete **its own** messages in that channel, and nothing else. A live test (`docs/desktop/evidence/2026-12-14-webhook-and-theme.md`) showed upload, fresh link, byte-identical download and delete all work through a webhook alone. Webhooks also have their own rate-limit buckets, so a bot's limits and penalties don't apply.

What changed because of it:

- **Who does what.** A file records which webhook posted it. The current webhook's files are fetched and deleted by the Windows app directly. Files from an older webhook (after Change channel) or from a bot go through the server, which holds those credentials.
- **Website uploads.** Browsers can't call Discord webhooks (CORS), so the website relays vault-channel uploads through the server, one piece per request, capped at 100 MB per file to protect the free server. The Windows app posts straight to Discord with no cap.
- **Quiet posts.** Pieces go out with `flags: 4096` (suppress notifications): a 50 GB file is about 5,700 messages.
- **Secrets.** A webhook link carries its token in the path, so only the webhook id is ever logged, and tests check that errors never contain the token.

## 11. The Discord Relay (`apps/discord-relay`)

Discord sometimes refuses requests from Render's shared outgoing IP addresses, which made sign-in fail now and then.

The fix is a tiny Cloudflare Worker. The server sends its own few Discord calls (OAuth code exchange, who signed in, webhook note, link and delete) to the Worker with a shared secret header, and the Worker forwards them. Only listed routes pass; nothing is stored or logged; file bytes never go through it. Without `DISCORD_RELAY_URL` set, the server calls Discord directly.

The bot path doesn't use the relay, which surfaced a second lesson: when Discord rate-limits a bot (`scope: user`, sometimes for most of an hour), `@discordjs/rest` throws a `RateLimitError` instead of answering 429. Every bot call then failed with a bare 502 and no reason. The server now maps that error to the same message as everywhere else: "Discord is turning away DiscVault's server for a short while. Your account is fine. Try again in about N minutes."

## 12. The Windows App (`apps/desktop`)

*This section describes 0.1.x, the released app (egui, `crates/app`). Version 0.2 replaces its window with a Tauri app on the shared screens and keeps the engine; see section 13.*

The browser is the wrong place for a 30 GB file: tabs get closed, laptops sleep, and the website must relay vault-channel uploads. The Windows app posts pieces straight from the PC to Discord through the user's webhook, so DiscVault's server only ever sees manifests.

### 12.1 Why Rust and egui

The plan called for an app that is idle at zero CPU, small, and testable in CI. egui (eframe 0.38) repaints only on input or progress; the release exe is 10.9 MB (0.1.1). From 0.1.2 it draws with `wgpu` on the power-saving GPU: through Vulkan when that GPU is AMD's, Direct3D 12 otherwise (`graphics.rs` `choose`). 0.1.0 and 0.1.1 used OpenGL. On a 144 Hz Radeon laptop the whole screen flickered while the app was open, with OpenGL and with Direct3D 12 when the app idled; AMD's Direct3D 12 driver also kept a CPU core at 100% while the app was idle, even in the tray. Through Vulkan neither happens (README, "Known issues"; log in `docs/desktop/evidence/2026-12-15-flicker-tray-resume.md`). Test switches, read once at start: `DISCVAULT_GPU` (`low`, `high`, `software` for WARP), `DISCVAULT_COMPOSED=1` (a DirectComposition swap chain with a transparent window, which keeps Windows from flipping the window straight to the screen), `DISCVAULT_STEADY_FPS=N` (redraw N times a second instead of on demand). `WGPU_BACKEND`, `WGPU_POWER_PREF` and `WGPU_DX12_PRESENTATION_SYSTEM` still apply. Each start writes what it used, and the GPUs it saw, to `graphics.txt` in the data folder. Tauri was rejected at first because its WebView2 UI brings its own browser processes. The redesign reversed that (section 13): sharing one UI with the website was worth it, and a measured Tauri build stays well inside the budgets. A known limit: egui does no complex text shaping (Arabic, Indic scripts), so Windows' own fonts are loaded as fallbacks to at least show CJK and emoji.

### 12.2 Structure

```
apps/desktop/crates/
  vault-core/   no UI: manifest (same JSON as packages/core), piece names, SHA-256,
                a webhook client that redacts its token and follows Discord's rate limits,
                the API client, and the upload / download / delete engines
  app/          eframe app: screens, four looks (Graphite, Blueprint, Midnight, Discord), settings,
                Windows Credential Manager, keep-awake, updates
```

The UI thread only draws. A tokio runtime with two workers does network and file work and sends progress back over a channel, asking for at most 10 repaints a second while something moves.

### 12.3 Sign-in without an embedded browser

The app opens the system browser at `/api/auth/desktop/start` with a free loopback port, a random state and a PKCE challenge. After Discord, the server redirects to `http://127.0.0.1:<port>/callback` with a one-time code; the app trades it, with the PKCE verifier, for a device session. The session lives in Windows Credential Manager, never in a file.

### 12.4 Transfers that survive

- **Resume.** Each upload's state is saved after every piece (`transfers/<fileId>.json`). After a crash or a quit, the app checks the file's size, modified time and first-piece hash; if the file changed it offers Start over instead.
- **Downloads** write `name.part`, verify each piece, and rename at the end; they resume from the last verified piece.
- **Deletes** go into a saved queue (`deletes.json`) so a delete cut short by a quit finishes next time. Pieces already gone count as done.
- **Rate limits.** The client waits `retry_after` and carries on; in a live run of 25 files it waited 9 times (11 s in all) without showing an error.

### 12.5 Testing

- `vault-core` is tested against a fake Discord and a fake DiscVault server (wiremock): rate limits, expired links, a killed delete resuming, secrets never appearing in errors.
- Every screen is rendered to PNG in CI with `egui_kittest`, in both looks, and compared with reviewed baselines (`crates/app/tests/snapshots`).
- Two drivers run the real engine against the real site: `e2e` (sign in, upload, download, compare SHA-256, delete, cancel, sign out) and `limits` (edge sizes, odd names, 25 files at once, a 1 GiB file with memory and CPU measured). Results are in `docs/desktop/evidence/`.

### 12.6 Install and updates

Velopack packs the app on each `desktop-vX.Y.Z` tag (`.github/workflows/release.yml`): `DiscVault-win-Setup.exe` installs per user without admin rights, adds a Start menu entry (so Windows search finds it) and an uninstall entry. Once a day the app reads GitHub Releases, downloads a newer version in the background, and installs it on the next start or at **Restart to update**. Plain `vX.Y.Z` tags belong to the CLI, so the app only looks at `desktop-v` releases.

### 12.7 Measured (15 Dec 2026)

| | |
|---|---|
| Exe size | 10.9 MB |
| CPU, idle | 0 % |
| 1 GiB upload | 3.0 MiB/s, at most 44 MiB of memory, about 4 % of one core |
| 1 GiB download | 7.1 MiB/s, at most 61 MiB |
| Memory, idle, with the window | 163 MiB, of which about 139 MB is the GPU driver's OpenGL and shader compiler DLLs; the engine alone idles at 24 MiB (0.1.1, OpenGL; not yet measured with Direct3D 12) |

---

## 13. The Redesign: One Drive, Two Front Ends (Dec 2026)

In December DiscVault became a drive: folders, Starred, Recent, Trash, search, shared drives and several accounts, in one monochrome look ("Pieces": Geist and Geist Mono, the reel of pieces as the one signature, a dithered disc on the first screen). The full design, with the reasons, is in [`docs/redesign/ARCHITECTURE.md`](redesign/ARCHITECTURE.md). In short:

- **Three packages carry the UI.** `packages/ui` is the design system, `packages/drive` defines `DriveBackend` (accounts, listings, changes, transfers, events) and `packages/screens` is the whole drive as React screens that reach data only through that interface.
- **The website** (`apps/web`) renders the screens with `WebBackend`, which calls `/api/v2/*`. Uploads still go through the server, one piece per request.
- **The Windows app 0.2** renders the same screens with a Tauri backend. `crates/engine` (worker, store, accounts, whole folders with resume; no UI) does the work, `crates/shell` is the Tauri 2 app (commands, one event channel, tray, window, `discvault://` links, updates) and `apps/desktop/ui` is its web view. Velopack stays, with the same package id, so installed 0.1.4 copies will update to 0.2 in place. 0.2 is in PR #66 and not released yet.
- **One set of demo data.** `FakeBackend` drives the screens gallery, the component tests and CI's screenshots of every screen, so screen work needs no Rust and no Discord.
- **Checked twice.** Each merge ran CI and a live check against production; the record is [`docs/redesign/LOG.md`](redesign/LOG.md).

## 14. What Was Intentionally Left Out (for now)

- **Encryption at upload time** — planned: AES-256-GCM per file, key kept on the user's side, opt-in (losing the key loses the files)
- **Code signing** for the Windows app — until then Windows shows a SmartScreen warning on first install
- **Mac and Linux builds** of the desktop app — the engine has no Windows-only code; the app shell does
- **Mobile app** — for browsing and smaller downloads
- **Redundancy/parity** — if a Discord message is deleted, the chunk is gone forever; Reed-Solomon parity chunks would fix this

Done since the first version of this document: the CLI on npm (`npx discvault`), the desktop app (section 12), bot-free setup (section 10), sharing a drive with friends by invite link, and folders, Trash and search (section 13).

---

## 15. Key Takeaways

1. **Streaming is non-negotiable for large files.** Any approach that buffers the entire file — client-side, server-side, or in the Discord API call — will OOM crash at scale. Every layer of the pipeline must stream.

2. **Integrity verification is the feature.** Without SHA-256 at both the chunk and file level, you're just hoping things worked. With it, you have a guarantee.

3. **The manifest IS the system.** Lose the manifest, lose the file. Storing the manifest on Discord itself (in the manifests channel) is what makes the system self-contained — the storage layer also holds its own index.

4. **Discord is an experimental backend.** It works, but it's not designed for this. Rate limits, CDN URL expiry, message deletion, and potential ToS changes are all real risks. The architecture abstracts Discord behind a storage adapter interface so it can be swapped out.

5. **Browser APIs have surprising limits.** A 2.3GB `Blob` in JavaScript crashes Chrome. The solution — letting the browser's native download manager handle the stream — is not intuitive but is the right architectural choice.

6. **Say why it failed.** The worst bugs of Dec 2026 weren't crashes but silence: an upload that showed only "Failed", a download that broke off with no reason. Every failure now says what happened and what to do.

7. **Test against the real thing too.** Fakes caught most bugs, but only live runs against Discord found the webhook check the relay refused, rate limits that last an hour, and two old files whose pieces Discord no longer has.
