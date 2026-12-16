# DiscVault redesign: a drive, not a Discord copy

Started 16 Dec 2026. Record of merges and checks: `docs/redesign/LOG.md` (made with the first merge). How the desktop app moves to the shared UI: `ARCHITECTURE.md` next to this file.

## Why

The owner, 16 Dec: the features work, but the UI has a lot of friction. It doesn't tell anyone what to do or where to go. The Discord look was a constraint, not a theme. Asked for:
- a new look and brand (name stays);
- settings people can change;
- several accounts;
- easy testing of each other's vaults;
- real folder trees, including uploading a whole folder of folders;
- search across everything (files and settings);
- "many more things a drive has".

The case to design for: a recorded series in five layers, `The Series / Book 1..5 / Session 1..8 / Act 1..8`. That's 320 files, uploaded in one go, found again in seconds, and shared with friends.

## Decisions

| # | Decision | By |
|---|---|---|
| R-D1 | Name stays **DiscVault**. Logo mark, colours, type and layout are new | Owner |
| R-D2 | **Look: "Pieces" with Drive's habits.** Chosen by the owner on 16 Dec from 3 clickable mockups (`design/index.html`). Pieces gives the identity: a disc cut into eight pieces, ultramarine `#2B2BC4`, marigold `#FFB627`, ink `#14123B`, Bahnschrift for headings and numbers, and every file showing its 9 MB pieces. Drive's habits add a prominent Upload button and row checkboxes; Explorer's add the keyboard layer (Alt+D, key hints). Tokens and components: `design/NOTES.md` | Owner |
| R-D3 | The desktop UI moves to **Tauri 2 with React screens shared with the website**. The Rust engine (`vault-core`, worker logic) stays | Owner |
| R-D4 | Multiple accounts, all three: switch accounts, see all accounts' files together, easy two-account testing | Owner |
| R-D5 | "Servers" become **drives** in the UI: My drive (each of your Discord servers), and drives shared with you. The word "server" remains only where Discord is meant | Claude |
| R-D6 | Folders become real rows, so empty folders exist, and a folder can be renamed, moved, deleted or downloaded as one thing. Files keep `folder` (path) for old clients | Claude |
| R-D7 | Delete goes to **Trash** for 30 days (restorable); pieces leave Discord when Trash is emptied or the 30 days pass | Claude |
| R-D8 | Updates must never look stuck: time limits, a visible percentage, Retry (shipped in 0.1.4) | Claude |
| R-D9 | **Polish is a requirement, not a finish.** The owner: today's app "feels like I made it on a weekend". Every screen needs consistent spacing and type, hover, pressed and focus states, purposeful motion (with reduced-motion respected), skeletons instead of spinners, designed empty states, keyboard shortcuts. A screen isn't done until it passes a design review against the chosen mockup | Owner |
| R-D10 | **The server should feel always on.** The relay Worker pings it every 10 min, except 02:30-06:30 IST (Render's free hours are shared with ReelSharing-backend). The app starts waking the server when it opens, and shows cached files at once, with a small "Connecting…" instead of a blocking screen | Owner |
- **R-D11** (16 Dec) The look changes to **Pieces**: monochrome after the owner's reference tastecode.dev, Geist and Geist Mono, flat with small radii, quiet motion, and the piece reel strip as the one signature. The indigo Pieces look of G1 is replaced. Usability follows a UX audit (Nielsen, WCAG 2.2 AA, WAI-ARIA APG, Drive/OneDrive/Explorer conventions).

## What a drive needs (feature list)

Must have, for the first redesigned release (0.2):
- **Orientation.** First-run guide: sign in, connect a channel, upload a first file, with each step's status. Every empty view says what to do next, with a button for it.
- **Navigation.** A folder tree in the sidebar, breadcrumbs, back and forward (also with mouse buttons), list and grid views, sorting by name, size, date and type.
- **Folders.**
  - New folder; upload a folder (any depth), by drag-and-drop or picker, with a confirm step that shows the tree, the file count and the total size.
  - Rename, move, delete and download a whole folder; downloading recreates the tree on disk.
- **Files.**
  - Multi-select (Ctrl, Shift, rubber band) and bulk actions; a right-click menu.
  - A details panel: size, pieces, uploader, drive, folder, date, SHA-256.
  - Copy link; previews of images and video thumbnails, made locally.
- **Starred, Recent, Shared with me, Trash.**
- **Search everything (Ctrl+K).** Finds:
  - files and folders, in any drive and any account;
  - settings ("dark mode" jumps to the switch);
  - actions (Invite people, Sign out, Check for updates).

  Filters: type, drive, uploader, date and size.
- **Settings, searchable.**
  - Appearance: light, dark or system.
  - Downloads: default folder, or ask every time.
  - Transfers: parallel uploads, speed limit, pause on metered networks.
  - Notifications; start with Windows; close to tray.
  - Updates: version, check, progress, Retry.
  - Accounts; connection (which Discord channel, test it); storage used; advanced (log folder, reset).
- **Accounts.**
  - Several Discord accounts signed in at once, with a switcher.
  - An "All accounts" view.
  - Per-account transfer queues.
  - "Open as…" to see a drive the way another of your accounts sees it, for testing sharing.
- **Sharing.**
  - Invite (link with expiry), Join (paste a link, or `discvault://` links), Members (remove, leave).
  - Who can upload, download, move and delete is said in words, where the buttons are.
- **Transfers.**
  - A queue grouped by folder upload; pause, resume and cancel per file or per group.
  - Speed and time left; Retry failed items.
  - Duplicate check: the same SHA-256 already in this folder → Skip, Keep both or Replace.
- **Storage.** Space used per drive and per account. Discord has no quota, but the count still helps.

Later (0.3+): sharing a single file or folder by link, version history, comments, offline sync folder, mobile.

## Data and API (server)

New, all additive. Old clients (0.1.x) keep working: they read and write `files.folder` as before.

| Change | Detail |
|---|---|
| `folders` table | `id, space_id, parent_id, name, created_by, created_at, trashed_at`. Unique `(space_id, parent_id, lower(name))` among live rows. A file's `folder` path stays in step with it (written in the same transaction) |
| Backfill | One folder row for every distinct path prefix in `files.folder`, per space. Safe to run again |
| `files.trashed_at`, `files.trashed_by` | Trash. `GET` lists hide trashed files unless `?trash=1`; a purge job deletes pieces (relay or the uploader's app) after 30 days |
| `stars (user_id, item_kind, item_id)` | Starred |
| `recents (user_id, file_id, opened_at)` | Recent (downloads and opens), the last 200 per user |
| `POST /api/v2/folders` | Create; `PATCH` rename or move (moves the subtree's file paths); `DELETE` sends the subtree to Trash |
| `POST /api/v2/uploads/batch` | Announce a folder upload: the tree plus file names and sizes. Creates the folders and returns where each file goes |
| `GET /api/v2/search?q=` | Files and folders across your drives: name, path, uploader, type, size and date filters. Postgres `pg_trgm` index on `title` and `folder` |
| Multi-account | Unchanged on the server: each account has its own session. The app holds several sessions |

## Work items

Each item is one PR with CI green, plus the live check named. The merge and release rule is the same as for shared servers: merge once CI is green and the live check passes, then record it in `LOG.md`.

### Now
- [x] **U1** 0.1.4: updates can't hang (#38). Check: CI, then the installed copy updates to 0.1.4 by itself.
- [x] **U2** Keep-awake: relay cron and wake-on-open (#38). Check: after the Worker deploy, the Worker's cron log shows 200s; `/api/health` answers in under 1 s at random times of day for 2 days; Render's free hours stay on course (under 750 by 31 Dec).

### Design
- [x] **G1** Three clickable mockups → the owner picked Pieces + Drive habits (16 Dec). Reference: `design/pieces.html`, screenshots in `design/shots/`.
- [x] **G2** Design tokens and a component library in `packages/ui` (colours, type, spacing, icons; button, menu, dialog, tree, list, toast). Check: Vitest + Testing Library, a Storybook-like gallery page, light and dark.
- [x] **G3** Logo mark and app icon in the chosen direction (SVG, .ico, favicon).

### Server
- [x] **F1** `folders` table + backfill + create, rename, move, delete API. Check: Postgres integration tests (CI), then live on DV Share Test.
- [x] **F2** (server side; client use in T3) Batch upload API (folder trees). Check: integration test with the 5-layer series tree (320 files).
- [x] **F3** Trash (`trashed_at`, restore, empty, 30-day purge). Check: tests; live trash → restore → purge leaves no pieces in Discord.
- [x] **F4** Stars and Recent. Check: tests.
- [x] **F5** Search API with `pg_trgm`. Check: tests; under 200 ms on 10,000 files.

### Desktop on the shared UI (order and detail: ARCHITECTURE.md)
- [ ] **T1** Tauri shell, a vertical slice: sign in, the file list from the shared UI, one upload through the Rust engine. Check: CI build; the e2e driver against it.
- [ ] **T2** Transfers, tray, single instance, close to tray, Velopack updates from 0.1.x. Check: a 0.1.4 install updates to the Tauri build and stays signed in.
- [ ] **T3** Folder upload, drag-and-drop from Explorer, folder download recreating the tree. Check: the live driver uploads and downloads the series tree; the SHA-256 of every file matches.
- [ ] **T4** Multi-account: several sessions in Credential Manager, a switcher, All accounts, Open as. Check: live with rein1013 and saiyaan1013 signed in together.
- [ ] **T5** Settings page and search everything (Ctrl+K). Check: component tests; every setting can be found by a word in its label.

### Website on the shared UI
- [x] **W1** The website uses `packages/ui` screens: drive view, folders, trash, search, settings. Check: Playwright on the preview; live on discvault.onrender.com. Done 16 Dec (#50, #52, #53): v2 is the whole website; the old web UI is deleted (owner: no outside users).

### Release
- [ ] **V1** 0.2.0: release notes, user guide rewritten around the new screens with new screenshots.
- [ ] **V2** The owner looks at it on their PC (the one check only they can do).
