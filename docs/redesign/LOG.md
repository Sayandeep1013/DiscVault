# Redesign: merge and release log

What was merged or released for the redesign (`PLAN.md`), how each was checked, and what is still open.

| Date | What | Commit | CI | Live check |
|---|---|---|---|---|
| 16 Dec | **#38** Desktop 0.1.4: the updater can't hang (45 s check limit, 90 s stall limit, 10 min per request, `releases/latest/download` feed instead of the GitHub API); the server starts waking when the app opens (signed out); the relay Worker pings `/api/health` every 10 min except 02:30-06:30 IST | `1f35598` | Desktop 49744659406, CI 49744654612 | The feed and the 9.8 MB package resolve through GitHub's latest links (curl). The schedule was tested with a fake clock: 6 times, plus a 503 reported as a failure |
| 16 Dec | **Relay Worker deployed** (owner's OK): `discvault-discord-relay` version `1a9aedf2`, cron `*/10 * * * *` | — | — | Without the key the relay still answers 403. The server was asleep at deploy (13.5 s to answer). After 25 idle minutes it answered in 1.3 s, then 0.38 s |
| 16 Dec | **Released desktop 0.1.4** (tag `desktop-v0.1.4`, Latest) | `1f35598` | Release 49747173582 | The new release step "Check installed copies can see this version" passed |
| 16 Dec | **G1** The owner picked Pieces + Drive habits | — | — | — |
| 16 Dec | **#40** T1.1-T1.2: new crate `crates/engine` (worker, store, platform and data types; no egui). The worker repaints through a `Waker` callback. No user-facing change, so no release | `59856ce` | Desktop 49748851348, 49748844869 (193 tests, the same as before) | Live driver from this PR's build: ALL ok (30 MB upload in 15 s, download with the same SHA-256 `faf806bf…`, delete, cancel with cleanup, sign-out) |

| 16 Dec | **#41-#45** Drive on the server (stacked, squashed as one): F1 folders, F3 Trash with the 30-day purge, F4 Starred and Recent, F5 search (pg_trgm with an ILIKE fallback), F2 folder upload announcement. One independent review found 2 should-fix issues (a restore racing Empty Trash; an empty body emptying all of Trash) and 5 nits, all fixed with tests | `7342ff6` | CI 49754686302 (Postgres: drive 23, db 13, upload-batch 6 and search tests) | All passed: `evidence/2026-12-16-live-F1-F5.md` (existing files unchanged; folders, rename, search, stars, recent, same SHA-256, permissions, trash, restore, empty Trash removing the pieces from Discord) |

| 16 Dec | **#47** G2-G3 design system `packages/ui`. Tokens; 30 components (FileList virtualised, Tree, Dialog with focus return, ContextMenu, PiecesStrip, and more); a gallery; the disc logo; the app icon and favicons generated in CI | `777a4f8` | CI 49756267140 (`ui` job: typecheck, 62 tests incl. axe, build, gallery, screenshots, brand check) | No live use yet. Checked by eye: the gallery's composed screen matches `design/pieces.html` in light and dark. Render deployed it in 1 min 31 s; health 200 and home 200 afterwards. Fonts: only Barlow (OFL, licence included); Bahnschrift is not bundled |

Exe size is 14.85 MB against the 15 MB budget: only 0.15 MB of headroom until the Tauri app replaces the egui exe (T2). Don't add to the egui app meanwhile.

Render's free hours on 16 Dec: 354.1 of 750 used, shared with ReelSharing-backend. Check again around 24 Dec that the month stays under 750.
