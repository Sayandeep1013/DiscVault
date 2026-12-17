# DiscVault desktop app and bot-free setup: plan

> **This is the plan for the 0.1 app** (Rust and egui, released as 0.1.0 to 0.1.4). Its engine (`vault-core`) and its checks still hold. One of its principles changed in the December redesign: the window of 0.2 is a Tauri web view on the screens shared with the website, so "no web view" no longer holds. See [`docs/redesign/ARCHITECTURE.md`](../redesign/ARCHITECTURE.md) and [`docs/redesign/PLAN.md`](../redesign/PLAN.md).

Status: draft 2, 2026-12-14 (draft 1 reviewed blind, every finding answered in
section 11). Owner: Sayandeep. Built by Claude, checked by CI and a blind reviewer.
Evidence referred to below: `docs/desktop/evidence/2026-12-14-webhook-and-theme.md`.

## 1. Goal

A normal person installs a small app, signs in with Discord, picks a channel on
Discord's own screen, and drags files in. No bot, no developer portal, no tokens,
no permissions to set. Big files go straight from their PC to Discord, so our free
server never carries the bytes.

### Principles

1. **Nothing a normal user has to understand.** Bot, token, webhook, chunk and
   manifest never appear in the app. Files are "split into pieces"; the place they
   live is "your vault channel".
2. **Light.** No web view, no background service, no start-with-Windows. Idle means
   zero CPU. Budgets in section 9.
3. **Bytes never touch our server** on the desktop path.
4. **Same files everywhere.** Manifest format, piece names and piece size match the
   web app and CLI, so a file uploaded anywhere opens everywhere.
5. **Nothing silent.** Every failure says what happened and what to do.
6. **Secrets never appear in logs, errors or debug output.** Webhook links carry
   their secret in the path, so only `webhook_id` is ever logged.

## 2. Decisions

| # | Decision | Why | Rejected |
|---|---|---|---|
| D1 | A Discord **webhook** per vault, from OAuth scope `webhook.incoming`, replaces the bot for normal users | Evidence §1: upload, fresh-link fetch, byte-identical download and delete all worked through a webhook alone. The user picks the server and channel on Discord's own screen (evidence §4). Webhooks have their own rate-limit buckets (measured 5 per ~1 s per webhook), so a bot's limits and penalties don't apply. Webhook limits still apply and are handled (C3) | Official shared bot (its token never leaves our server, so every byte would cross Render); bring-your-own bot (kept as Advanced for existing vaults) |
| D2 | Desktop app in **Rust with egui/eframe 0.38** (glow renderer) | Repaints only on input or progress, so it's idle at zero CPU; small binary; custom drawing (grid paper, dimension lines) through its painter; `egui_kittest` renders screens to PNG in CI. Known limit: egui does no complex text shaping (Arabic, Indic scripts); Windows system fonts are loaded as fallbacks so names in CJK and emoji at least show | Tauri (Rust core, but a WebView2 UI and its separate browser processes), iced, Slint (attribution licence). Size and memory claims for these were not measured; the decision rests on idle repaint behaviour and CI screenshot testing |
| D3 | **Two skins, one layout**: Blueprint (default) and Discord (dark) | One layout halves UI and test work. The layout borrows Discord's structure (narrow rail, sidebar list, main panel), so the Discord skin reads as Discord once its colours, radius and font are applied (tokens in evidence §5) | Separate layouts per skin |
| D4 | Desktop signs in through the **system browser, loopback redirect and PKCE**, then holds a revocable device session | Reuses the registered redirect URI (the state carries the flow), so no developer-portal change | Embedded browser, device code (Discord has none) |
| D5 | Secrets on the PC live in **Windows Credential Manager** (`keyring` crate) | Encrypted by Windows per user | Plain config file |
| D6 | Piece size stays **9 MiB** | Under the 10 MiB webhook attachment limit on unboosted servers; same as web and CLI | Bigger pieces |
| D7 | A webhook vault is a row in the existing **`bot_configs`** table with `kind = 'webhook'` | Listing, sharing and download code already joins on `bot_configs.guild_id`; one table keeps those paths working | New `vaults` table |
| D8 | Every piece and manifest is posted with **`flags: 4096` (suppress notifications)** | A 50 GB file is ~5,700 messages; nobody's phone should buzz for each | Asking users to mute the channel (still suggested in setup) |
| D9 | Windows x64 first | Owner and first users are on Windows | All platforms at once |

## 3. Who can do what (credentials per action)

| File was posted by | List | Download (fresh link) | Delete pieces |
|---|---|---|---|
| The user's **current webhook** | server DB | desktop, via that webhook | desktop, via that webhook (saved delete queue) |
| An **older webhook** of the same user (after Change channel) | server DB | desktop asks the server; the server uses the old webhook's stored token | server, with the old webhook's token |
| A **bot** (web app, CLI, existing vaults) | server DB | server, via that server's bot config | server, via the bot (existing delete route) |
| Any, when the webhook was deleted in Discord | server DB | server refresher, from the stored attachment URL (V2; if V2 fails, not possible: app text says so) | not possible without the webhook; library marks it "Couldn't remove from Discord" |

Access rule (unchanged from today): a user sees and may fetch links for files whose
`guild_id` belongs to one of their `bot_configs` rows (bot or webhook). Only the
owner (`files.owner_id`) may delete. Sharing a webhook vault with friends is out of
scope for this plan; friends can still use bring-your-own-bot invites.

## 4. User flows

The words below are the words in the app.

### 4.1 First run

1. **Welcome.** Vault drawing, "Keep big files in your own Discord server",
   **Sign in with Discord**, "Opens your browser."
2. App pings `/api/health`. If the server is asleep (Render, up to ~60 s) the button
   shows "Waking up DiscVault…" and continues by itself, up to 90 s.
3. Browser opens `/api/auth/desktop/start`, which sets the sign-in cookie and goes on
   to Discord. User approves. Browser shows "You're signed in. You can close this
   tab." The app moves on by itself.
4. **Choose your vault channel** (only when the account has none):
   - "DiscVault keeps your files in a channel of a Discord server you own."
   - Step 1, with a picture: "In Discord, create a server (plus button, then Create
     My Own) and a channel called `discvault`. Mute it if you like. Already have one?
     Skip this." Button **Open Discord**.
   - Step 2: **Pick the channel**. Browser shows Discord's screen ("Add a webhook
     to", server and channel dropdowns). User picks `discvault`, presses Authorize.
   - App shows "Vault channel connected" and opens the library.
5. **Empty library:** "Nothing here yet. Drop files anywhere in this window, or press
   Upload files."

### 4.2 Same PC again
Opens straight to the cached library; refreshes in the background ("Updating…" in
the status line, never a blocking spinner).

### 4.3 New PC, same account
Steps 1-3; the account already has a vault, so step 4 is skipped.

### 4.4 Upload
1. Drop files, or **Upload files** (native picker, many files).
2. Each file appears in **Transfers**: name, size, progress line, speed, time left,
   **Pause**, **Cancel**.
3. **Pieces at once** (setting 1-3, default 2) applies to uploads and downloads alike
   and is the most webhook requests in flight for transfers. Each piece is hashed,
   posted with `flags: 4096`, and its message id, attachment id and size are checked.
4. When all pieces are up, the manifest is posted to the channel too, then saved to
   the server. For webhook vaults the server database is the record that lists files
   (a webhook can't list a channel); the posted manifest is a human-readable backup
   that the Advanced bot sync can import.
5. Quitting mid-upload asks "1 upload is still running. Quit anyway? It continues
   next time." Next launch: "1 upload was interrupted. **Resume**." Resume first
   checks the file's size, modified time and first-piece hash; if the file changed:
   "*name* changed since the upload started. **Start over**."
6. The PC is kept awake while transfers run (setting, on by default).

### 4.5 Download
1. **Download** opens a save dialog (Downloads preselected).
2. Pieces come down N at a time (the same setting). For each, a fresh link is
   fetched right before use (current webhook, else the server), the piece is
   checked against its hash, and written into `name.part`, which is renamed when
   complete. The whole-file hash is checked when the manifest has one (web uploads
   store none; per-piece hashes still apply).
3. Interrupted downloads resume from the last verified piece.

### 4.6 Delete
**Delete** asks "Delete *name*? It is removed from Discord too. This cannot be
undone." The server hides the file at once and removes pieces it is responsible for
(section 3). The desktop removes current-webhook pieces through a saved queue that
survives restarts; Transfers shows "Removing *name* from Discord (40%)". Failures
end in "Couldn't remove 3 pieces from Discord. **Try again**."

### 4.7 Settings
Look (**Blueprint** / **Discord**), Downloads folder, Pieces at once (1/2/3), Keep
this PC awake during transfers, Vault channel (**Change channel**: old files stay
downloadable), @account and **Sign out of this PC**, About (version, **Check for
updates**).

### 4.8 Sign out
Pauses transfers, ends the device session on the server, removes the app's secrets
from Credential Manager, clears the cached library.

## 5. Recheck: the flows against what goes wrong

### Pass 1: each step

| Situation | What happens |
|---|---|
| Server asleep (Render) or database asleep (Neon) | Health ping first, "Waking up DiscVault…", up to 90 s, then "DiscVault's server isn't answering. Try again in a minute." 503 is treated the same |
| User owns no server | Step 4.1.4 shows how to make one; Discord's screen would otherwise offer no server |
| No Manage Server permission | Discord doesn't list that server; setup text says "a server you own" |
| Browser tab closed before approving | Times out after 5 minutes: "Sign-in wasn't finished. Try again." |
| Loopback port busy | A free port is picked each time (1024-65535, host 127.0.0.1 only) |
| Webhook deleted in Discord (404 / 10015) | Uploads stop: "Your vault channel was disconnected in Discord. **Pick the channel again**." Old files: section 3, last row |
| Channel deleted | Its files are gone with it. Setup and the delete confirm say so; the library marks unreachable files |
| 429 | Wait `retry_after`, retry, "Discord asked us to slow down, continuing in N s" |
| 40005 (too large) | Can't happen at 9 MiB; if it does, stop with a clear message |
| Network drops | Back off 1, 2, 4, 8, 16 s, then pause: "No connection. **Resume**" |
| Disk full on download | Stop, keep `.part`: "Not enough space on D:. Free some space and press Resume." |
| Same name twice | Allowed; different file IDs; both shown with dates |
| 50 GB file (~5,700 pieces) | Manifest ~1.5 MB; time left shown; state saved after each piece; notifications suppressed |
| Two PCs upload at once | Independent file IDs |
| Crash mid-upload | Local state per upload survives; resume as in 4.4.5 |
| Finalize fails after pieces are up | Queued and retried; file shows "Saving to your library…" |
| Session expired (90 days idle) | 401: "Please sign in again"; vault and files unchanged |

### Pass 2: new and unproven parts, against the web app and CLI

- A webhook fetches and deletes only its own messages. This is answered by section 3
  and by storing `files.webhook_id`.
- Old webhooks after Change channel are kept, with their tokens encrypted, marked
  inactive. The server uses them for links and deletes.
- Refreshing a link without the webhook needs the attachment URL, which needs the
  attachment id. `ChunkMeta` gains an optional `attachmentId`, written by every
  uploader (S2). Old manifests without it fall back to a bot, or are unreachable
  if no bot exists.
- Browsers can't call webhooks (evidence §2), so website uploads for webhook vaults
  are relayed by the server, capped at 100 MB per file (W2).
- Fresh links expire, so links are never stored and are always fetched just before
  use.
- Session tokens are stored in plain text today. They get hashed in place (S1).
- `saveFile` overwrites on conflict and trusts the client's guild. The new endpoint
  derives guild and channel from the caller's vault and refuses another owner's
  file ID (S5).
- Webhook links are secrets. The redaction rule (principle 6) is tested in C3 and S5.

## 6. Architecture

```
apps/desktop/                 Cargo workspace
  crates/vault-core/          no UI: manifest (serde, same JSON as packages/core),
                              piece naming, SHA-256, redacting webhook client with
                              rate limits, API client, upload/download/delete engines
  crates/app/                 eframe app: screens, two skins, painter widgets
                              (grid paper, dimension line, sheet), settings, secrets
```

- UI thread only draws. A tokio runtime with 2 workers runs network and file work,
  sends progress over a channel and requests at most 10 repaints a second while
  something moves. Idle: no repaints.
- Local data in `%APPDATA%\DiscVault`: `settings.json`, `library-cache.json` (full
  manifests), `transfers/<fileId>.json`, `deletes.json`, `logs/` (5 x 1 MB, redacted).
- Crates: eframe/egui 0.38 (glow), egui_kittest 0.38 (wgpu, tests only), rfd 0.18,
  tokio 1, reqwest 0.13 (rustls), serde, sha2 0.11, keyring 4, directories 6,
  open, nanoid, thiserror, tracing; wiremock 0.6 for tests.
- Fonts embedded (OFL): Barlow, Barlow Condensed, IBM Plex Mono, Noto Sans. Windows
  fonts (Segoe UI, Segoe UI Emoji, Yu Gothic, Nirmala UI) loaded at runtime as fallbacks.

### Server additions (apps/web)

| Endpoint | Auth | Does |
|---|---|---|
| `GET /api/auth/desktop/start?port&state&challenge` | none | Validates port, stores the pending sign-in (cleaning expired rows), sets the `dv_oauth_state` cookie, redirects to Discord (`identify`) |
| `/api/auth/callback` (existing) | cookie state | Desktop state: one-time code (2 min) and redirect to `http://127.0.0.1:<port>/callback` |
| `POST /api/auth/desktop/token` | code + verifier | Device session (90 days, renewed on use), stored hashed |
| `POST /api/vault/connect/start` | session | One-time link; opening it sets the cookie and redirects to Discord (`identify webhook.incoming`) |
| `/api/auth/callback`, connect state | cookie state | Checks the Discord user matches, stores the webhook encrypted as a `bot_configs` row with `kind='webhook'`, redirects to the loopback or the web settings page |
| `GET /api/v2/vault` | session | Active webhook link (desktop sessions only) and channel/guild ids |
| `GET /api/v2/files` | session | Library with poster kind per file |
| `POST /api/v2/files` | session | Save a finished upload; guild and channel from the caller's vault; 409 if the ID belongs to someone else |
| `DELETE /api/v2/files/:id` | session (owner) | Hide; delete pieces the server is responsible for (section 3) |
| `GET /api/v2/files/:id/links?from&count` | session (access rule) | Fresh links for pieces the desktop can't fetch itself |

Database: `bot_configs.kind`, `bot_configs.webhook_id`, `bot_configs.webhook_token_encrypted`,
`bot_configs.active`; `files.webhook_id`; `sessions` token hashed in place;
`login_codes` (expired rows deleted on every write). The pending sign-in rides in the OAuth `state` plus the
matching `dv_oauth_state` cookie, so no `pending_logins` table is needed.

## 7. Task list

Done only when the Check passes. `[ ]` open, `[x]` done.

### M0 Plan
- [x] P1 Blind review of draft 1. *Check: every finding has an answer in section 11.*

### M1 Groundwork
- [x] S0 Vitest in `apps/web` with a CI step. *Check: CI runs ≥1 web test and is green.*
- [x] A0 Discord reference: 3 screenshots of the Discord client (server list + channel list, a channel with attachments, a settings page) in `claude-workspace/desktop-ref/` (git-ignored: they show the test account), tokens already in evidence §5. *Check: files present; A1 compares against them.*
- [ ] V2 `POST /attachments/refresh-urls` with a bot that is **not** in the server, against a URL built from stored ids. *Check: refreshed link returns 200 and the right bytes. Needs a bot outside the server: the owner creates one (Discord developer terms), or the old "DiscVault" bot is removed from Experimental for the test. If it fails, section 3's last row becomes "not possible" and the app says so.*

### M2 Server (apps/web)
- [x] S1 Hash session tokens in place (one SQL update), look up by hash. *Check: vitest for lookup; live: existing web sign-in still works after deploy.*
- [x] S2 `ChunkMeta.attachmentId` (optional) in `packages/core`; written by web finalize and CLI; parse stays compatible. *Check: core tests for old and new manifests.*
- [x] S3 Desktop sign-in (start with cookie, callback branch, token with PKCE, code expiry, port validation, cleanup). *Check: vitest for PKCE, expiry, port range; live: curl drives start → Discord → loopback stub receives a code → token works on `/api/auth/me`.*
- [x] S4 Vault connect (`webhook.incoming`), `bot_configs.kind='webhook'`, old webhooks kept inactive. This is V1: first live run on the spare account, owner presses Authorize once. *Check: row stored, webhook link decrypts, a test message posts through it; response shape recorded in evidence (no secrets).*
- [x] S5 `GET /api/v2/vault`, `GET/POST /api/v2/files` with trust rules, redaction of webhook links in errors. *Check: vitest: foreign guild refused, foreign file ID 409, no token in error text; live calls with a device session.*
- [x] S6 Webhook vaults in existing paths: listing join, `auth/me`, callback routing (no bot no longer means /setup when a webhook vault exists), web delete, web download, `/api/debug` redaction. *Check: live on the spare account: web library lists a webhook file, downloads it identical, deletes it.* Done 15 Dec (`evidence/2026-12-15-live-checks.md`).
- [ ] S7 `DELETE /api/v2/files/:id` and `GET .../links` per section 3. *Check: live: links for a bot file and a webhook file both download; delete of an old-webhook file empties it from the channel.*
- [x] S8 Remove the spike routes `/api/upload/slot` and `/api/upload/commit`. *Check: both 404 live.* Done 15 Dec: both 404 (`evidence/2026-12-15-live-checks.md`).

### M3 Desktop core (`vault-core`)
- [x] C1 Workspace and `desktop.yml`: fmt, clippy -D warnings, tests, Windows release build, exe artifact with size in the job summary. *Check: CI green, artifact present.*
- [x] C2 Manifest types; piece naming; SHA-256; `attachmentId`. *Check: golden tests on fixtures from `packages/core`: CLI-made, web-made (empty file hash), new with attachment ids.*
- [x] C3 Redacting webhook client: post (multipart, `wait=true`, `flags: 4096`), get, delete; `X-RateLimit-*` and 429; at most N in flight. *Check: wiremock tests for 429, 5xx, 404/10015, flag present; a test that no token appears in logs or errors after each.*
- [x] C4 API client with 90 s wake-up. *Check: wiremock tests for 503-then-200 and timeout.*
- [x] C5 Upload engine: streamed pieces, state file, resume with change check, finalize queue. *Check: test kills the engine at piece 3 of 6 and resumes to identical results; test with a changed file asks to start over; test asserts at most N+1 piece buffers alive (counted allocator wrapper).*
- [x] C6 Download engine: fresh link per piece, verify, `.part` + rename, resume, disk-full, empty file hash. *Check: tests incl. a corrupted piece rejected and a web-made manifest downloaded.*
- [x] C7 Browser flows: sign-in and Pick the channel through the loopback, PKCE, 5-minute timeout, cancel. *Check: tests with a fake server.*
- [x] C8 Delete engine with saved queue. *Check: test kills it midway, resumes, all pieces deleted once.*

### M4 Desktop app (`app`)
Screenshots: egui_kittest with wgpu on `windows-latest` (WARP, Windows' software
renderer), so the pictures use the same Windows fonts users see. The first CI run writes them with `UPDATE_SNAPSHOTS=force` and uploads them.
Claude reviews them and commits them as baselines. After that, CI fails on any
difference, and a deliberate change is re-baselined the same way.
- [x] A1 Shell: two skins, fonts with fallbacks, rail + sidebar + main layout, repaint on demand. *Check: baselines of the empty library in both skins, compared against A0.*
- [x] A2 Welcome, waking up, waiting for browser, choose vault channel. *Check: baselines per state.*
- [x] A3 Library: sheets (Blueprint), cards (Discord), search, kind filter. *Check: baselines with 0, 1 and 12 files, incl. names in Japanese, Hindi and with emoji.*
- [x] A4 Transfers: running, paused, failed, deleting. *Check: baselines per state.*
- [ ] A5 Drag and drop, picker, save dialog, delete confirm. *Check (steps on the release exe): drop 2 files → both listed in Transfers; Upload files → picker opens; Download → save dialog shows Downloads; Delete → confirm text as in 4.6.*
- [x] A6 Settings, sign out, Credential Manager. *Check: baseline of Settings; steps: sign out → `cmdkey /list` shows no DiscVault entry.* Done 15 Dec: baselines `blueprint_settings`, `discord_settings`; live sign-out left no entry (`evidence/2026-12-15-live-checks.md`).
- [ ] A7 Keep awake and quit prompt. *Check (steps): during an upload `powercfg /requests` lists DiscVault; closing the window shows the quit prompt; after the upload it is gone.*
- [x] A8 Update check (GitHub Releases, once a day, no auto-install). *Check: wiremock test.*
- [x] A9 Motion (owner, 14 Dec: "nothing should feel stiff"). All of it in `app/src/motion.rs`, ease-out, repaints only while something moves:
  - hover and focus fade in 120 ms; a held button shrinks 3 %;
  - a new page or sign-in step fades in and settles 10-12 px upward (220 ms);
  - the kind filter's highlight slides between rows (240 ms);
  - tiles come in 25 ms apart after a kind change (at most 150 ms);
  - the Discord rail icon rounds into a squircle and its pill grows;
  - the transfers badge grows in;
  - progress lines glide between engine updates;
  - a moving dash while waking or waiting for the browser;
  - switching looks rises out of the new look's background (280 ms).

  "Reduce motion" in Settings starts from Windows' Animation effects: positions jump, colours fade in 60 ms and the dash stands still. Snapshots freeze all motion.

  *Check: screen tests green with the new waking, waiting and settings baselines; on the release exe, Task Manager shows 0 % CPU when idle and the owner judges the feel.*

### M5 End to end (spare account, Experimental, `dv-webhook-test`)
- [x] E1 Fresh install: sign in, connect, upload 30 MB, download, delete. *Check: SHA-256 equal; channel has no DiscVault messages afterwards.* Done 15 Dec (`evidence/2026-12-15-live-checks.md`).
- [ ] E2 Second PC (separate credential target), cold server, killed and resumed upload, web library shows the desktop file. *Check: each step's expected result as in 4.2-4.4 observed, written in `docs/desktop/evidence/`.*
- [ ] E3 Budgets on the release exe (section 9). *Check: each number within budget, measured as stated there.*

### M6 Website follows
- [x] W1 Web setup offers **Pick the channel** first; bot setup moves under Advanced. *Check: live on spare account.* Done 15 Dec (`evidence/2026-12-15-live-checks.md`).
- [ ] W2 Web upload for webhook vaults through the server, refused over 100 MB per file with "Use the desktop app for files over 100 MB". *Check: live: 20 MB round trip works, 150 MB refused.*

### M7 Release
- [x] R1 GitHub Release: exe, SHA-256, user guide with the SmartScreen "More info → Run anyway" step until signing exists. *Check: link downloads, checksum matches.* Done 15 Dec (`evidence/2026-12-15-live-checks.md`).
- [ ] R2 Owner decisions in section 10 recorded here.
- [x] R3 Installer, Start menu and in-app updates (owner, 15 Dec 2026: "findable via search", "proper updates inside the app"). Velopack: `DiscVault-win-Setup.exe` installs per user (no admin), adds a Start menu entry and an uninstall entry; the app checks GitHub Releases once a day, downloads in the background, installs on the next start or with **Restart to update**. `release.yml` publishes on a `desktop-v*` tag (plain `v*` is the CLI). *Check: install from the release, found by Windows search; publish the next version; the installed app updates itself to it.* Done 15 Dec (`evidence/2026-12-15-live-checks.md`).
- [ ] R4 Limits (owner, 15 Dec 2026: "do limit testing too"). *Check: `limits` driver live: empty and 1-byte files, exactly one piece and one piece plus a byte, non-ASCII and long names, 25 files at once, one 1 GB file with peak memory; website 100 MB cap; every case cleaned up in Discord.* 15 Dec: all 8 desktop cases pass; the website cap is still to see on a webhook-only account (`evidence/2026-12-15-live-checks.md`).

## 8. Checker and reviewer

**Checker, automatic on every push:** `ci.yml` (web build, core tests, web vitest)
and `desktop.yml` (fmt, clippy, tests, screenshot comparison, Windows build). Nothing
heavy runs on the owner's laptop; Claude reads CI results and artifacts.

**Checker, live:** M2, M5 and M6 checks run on the spare account in the Experimental
server only.

**Reviewer:** the `critical-reviewer` agent, given only the request, the plan or
diff and the evidence. Full review of this plan (done), quick reviews of M2+M3 and
M4, full review at M5. A milestone is merged only after its findings are fixed or
answered in section 11.

## 9. Budgets (release exe, Windows 11, measured with `typeperf` / Task Manager values)

| Measure | Budget |
|---|---|
| Exe size | ≤ 15 MB |
| Window usable after launch (warm) | ≤ 1 s |
| CPU idle, 60 s with the window open and untouched | average 0 % |
| CPU during a 2-pieces-at-once upload | ≤ 15 % of one core (hashing ~9 MiB per piece) |
| Memory idle | ≤ 80 MB working set |
| Memory during a 10 GB upload | ≤ 150 MB working set |

## 10. Owner decisions (not blocking M1-M5)

1. **Encryption.** Anyone with a piece's link can open it. The desktop could encrypt
   pieces before upload; losing the key would lose the files. Recommend a later,
   opt-in milestone.
2. **Code signing.** Unsigned: SmartScreen warning (covered in R1's guide). Free for
   open source (SignPath Foundation) or about $10/month (Azure Trusted Signing).
3. **Refresher bot (V2).** A DiscVault-owned bot in no user's server; creating it
   means accepting Discord's developer terms, so it is the owner's click.

## 11. Review log

Draft 1 blind review (critical-reviewer, 5/10, accept with fixes). Answers:

| Finding | Answer |
|---|---|
| Deleted-webhook fallback has no data (no attachment id) | S2 adds `ChunkMeta.attachmentId`; V2 tests against URLs built from stored ids; section 3 says what is impossible without them |
| Desktop can't delete pieces of bot or old-webhook files; delete not resumable | Section 3 table; server deletes those (S7); desktop delete queue (C8) |
| `POST /api/v2/files` trusts client guild and overwrites | S5 trust rules + tests |
| Webhook tokens leak into logs | Principle 6; redaction tests in C3, S5, S6 |
| No Discord references | Evidence §5 tokens (read from Discord's CSS); A0 screenshots; A1 compares |
| V1 not executable as written | V1 is now S4's live run through the real callback with cookie state; secret stays in Render; owner clicks Authorize once |
| Each piece notifies phones | D8 `flags: 4096`; C3 tests it; setup suggests muting |
| Web app bot-centric paths and sharing model | D7 (`bot_configs.kind`), S6 covers listing, auth/me, callback, delete, download, debug; section 3 states access and sharing |
| Web manifests have empty file hash | C2 fixture, C6 handles it, 4.5 says so |
| Posted manifest unreadable for webhook vaults | 4.4.4: DB is the record; posted copy is for the Advanced bot sync |
| Concurrency contradictions | One setting, "Pieces at once" 1-3, for both directions (4.4.3) |
| Resume doesn't detect a changed file | 4.4.5 and C5 |
| Non-Latin names | D2 fallbacks; A3 baselines with Japanese, Hindi, emoji; shaping limit recorded |
| Screenshot testing under-specified | M4 header: wgpu (WARP on the Windows runner), baselines committed, comparison fails CI |
| No web test runner | S0 |
| Checks that prove nothing | P1, A5, A6, A7, C5, E2, E3 rewritten with steps and expected values |
| Desktop side of Pick the channel missing | C7 covers both browser flows |
| Unauthenticated tables grow; port unchecked | S3: cleanup on write, port 1024-65535, host 127.0.0.1 |
| Web relay vs Render bandwidth | W2 hard cap 100 MB per file |
| "Penalties no longer apply" unproven; evidence only in memory | D1 softened; evidence file in the repo |
| No CPU budget during transfers | Section 9 |
| SmartScreen for normal users | R1 guide |
| Nit: legacy plaintext sessions over-built | S1 hashes in place |
| Nit: `guilds` scope only for a name | Dropped; the app says "your vault channel" |
| Nit: unsourced Tauri/iced numbers | Removed from D2 |
| Nit: too many full reviews | Quick reviews for M2+M3 and M4 |

### Changes while building (14 Dec 2026)

- **S4 Authorize click.** The owner allowed Claude to use the spare test account, so Claude pressed Authorize
  for S3 and S4 there; no owner click was needed.
- **Pending sign-ins.** The `dv_oauth_state` cookie carries the state, so `pending_logins` was dropped (section 6).
- **Discord blocks Render's shared IP.** S4/S5's live run failed with Discord's "You are being blocked from
  accessing our API temporarily due to exceeding global rate limits": Render's outgoing IP is shared with other
  apps, and Discord blocks it for about an hour at a time. An earlier note blamed DiscVault's bot; that was
  wrong. The owner approved the relay: `apps/discord-relay` is deployed on their
  Cloudflare account and Render uses it, and S4/S5 passed through it (evidence file). A 429 now reads "Discord
  is turning away DiscVault's server ... try again in about N minutes" on the website and in the app (#16).
- **Snapshot renderer.** Windows WARP instead of Ubuntu lavapipe (M4 header).

### M3 quick review (critical-reviewer, blind, 4/10, reject). Answers:

| Finding | Answer |
|---|---|
| No finalize queue; a failed save re-posts the manifest | Job file records the posted manifest (`posted`) and stays until the library has the file; a posted job is not posted again (test) |
| Pausing while a resumed upload re-reads its pieces posted a manifest with a partial hash | Any early stop returns Paused; test pauses during the re-read |
| Download resume trusted any `.part` prefix | Kept pieces are checked against their hashes; bad tail dropped; `.part` deleted after a whole-file mismatch; test with another file's `.part` |
| C5 and C8 "kill" tests only paused | Both now abort the running task mid-request and resume from disk; slots free only after a piece is recorded, deletes save after every message |
| C5 "counting allocator" | Replaced by the engine's own buffer count: the fake Discord shares the test process and holds every posted byte, so a process-wide allocator count can't isolate the engine. E3 measures real memory on the release exe |
| C6 disk-full untested | Not testable on the CI runner without a full volume; the mapping (`StorageFull` → "not enough disk space", `.part` kept) is checked by reading, and E3/E1 cover it by hand if possible |
| Delete queue blocked by one bad file | Permanent failures park the file (Try again un-parks); other vaults' files are left for the server |
| 409 meant both "no vault" and "id taken" | `NoVault` told apart by the server's message; test |
| Piece fetch retried 3 times in 1.5 s | 6 tries, 1-16 s apart; damaged pieces 3 tries |
| Server 5xx after wake not retried | 502-504 repeat twice after waking again; test |
| `pick_channel` without `uid` | `uid` required |
| Stalled loopback connection blocks Cancel 5 s | 1 s read limit |
| `Callback` derives Debug with the code | Removed |
| No test that the session token stays out of errors | Added (echoed by the server, and connection failures) |
| Unchecked library manifests can panic the download | `check()` first, which now also checks piece count against size |
| Posts retried after a timeout, or cut off by a kill, leave unreferenced copies | Known limit, written in `upload.rs`: Discord can't find an unanswered post, so the copy stays. Harmless to the files; the channel holds a stray piece |
| Pushed while CI was red | Fixed process: each push is read before the next task starts |
