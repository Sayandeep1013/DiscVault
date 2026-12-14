# Live checks, 2026-12-15 (spare account, ReinD Experimental)

No secrets in this file. Tokens and webhook links were never printed or saved.

## What went live

| Step | Result |
|---|---|
| Relay `discvault-discord-relay` deployed (owner approved) | version `13d4dff0`, on the owner's Cloudflare account. Adds `GET /api/v10/webhooks/{id}/{token}` to the allowlist. `RELAY_KEY` untouched |
| #17 merged into `main` | `b4eecba` (squash) |
| #18 rebased onto the new `main` (its own 8 commits), CI green, merged | `3c65dc4` (squash). CI 49385155913, 49385167815, Desktop 49385155971 |
| Render deployed `3c65dc4` | about 100 s after the merge. `/api/health` ok |

## S8: PASS

`POST /api/upload/slot` and `POST /api/upload/commit` both answer **404** live. Before the deploy, `slot` answered 401.

## E1, second run of the app's worker: ALL ok

Driver from Desktop CI run 49349151169 (`f4469fc`, the code merged in #17). Same setup as on 14 Dec: profile `e2e`, its own data folder, `DISCVAULT_BROWSER` writing links to a file. The sign-in saved on 14 Dec was still valid, so no browser was needed.

| Step | Result |
|---|---|
| Open | Ready (saved sign-in from 14 Dec) |
| Upload 30,000,000 random bytes | `vv_Z4dHCaZnco`, 4 pieces in 15 s |
| Download | 5 s |
| Same bytes | SHA-256 98a13c05…44cc39b5 on both sides |
| Delete | ok: the server checked the webhook through the relay, then the app's queue removed every piece from Discord |
| Delete queue file | clear |
| Cancel an upload part way | row gone, not in the library |
| Cancel cleanup | the pieces already sent were removed |
| Sign out | welcome screen |
| Sign-in removed | Credential Manager has no session. `cmdkey /list` shows no DiscVault entry |

The delete step is also the live check of the relay change. The new delete route asks Discord whether the webhook still exists before it hides the file. With the old relay, that request would have been refused and the delete answered 409 "webhook gone".

## Website and channel checks (later on 15 Dec)

The chrome-devtools MCP didn't connect, so its profile (spare account saiyaan1013, signed in to Discord and to the site) was driven headless by a small Playwright script (`claude-workspace/recipes/run.mjs`, git-ignored). No window was shown.

| Check | Result |
|---|---|
| **E1 channel** | `#dv-webhook-test` holds 3 messages: the two "DiscVault is connected" notes from 14 Dec and the one piece of `S5 live check.bin`, still in the library. Nothing from the 14 and 15 Dec driver runs. **PASS** |
| **S6 download** of a webhook file, library Download button | `e2e-30mb.bin` (`vv_YnBzIOd3v-`), 10 s, SHA-256 cbf91c45…0bad3f, identical to 14 Dec. **PASS** |
| **S6 delete**, library Delete button | confirm text as in plan 4.6; `{"ok":true,"messages":5}` (4 pieces + manifest); gone from the list. Removed 14 Dec's leftover. **PASS** |
| **S7 links**, webhook file | `vv_GCJ6D3uPiO`: 1 link, piece hash matches |
| **S7 links**, bot file | `vv_MpeHp78` (116 MB, 13 pieces): 10 links (the most per call), all 10 piece hashes match. **PASS** |
| **W1** | Settings: "Your vault channel", Connected 14 Dec, **Change channel**; bot servers under "Advanced". Setup: **Pick the channel** first, "Advanced: use your own bot" below. **PASS** |
| **W2 upload**, bot path | 20 MB uploaded through the Upload window, 3 pieces (`vv_REndUfI`). This account has a bot server, so the website keeps using the bot (by design), and the 100 MB cap (webhook vaults only) doesn't apply. Its download check is still to do (below). The 150 MB refusal can only be seen on a webhook-only account |

### Found and fixed: the bot told to wait (#20)

Discord rate-limited the spare server's bot twice (`scope=user`, 1830 s, later 54 minutes). The first one started before any of these checks. Every bot call then failed without saying why: links answered a bare 502, a website download started streaming and broke off, and a website upload was retried four times and showed only "Failed".

#20 maps the bot client's `RateLimitError` to the existing busy message, answers 503, and reaches the first piece before a download starts. The library button asks first and shows the reason on the card. Live after the deploy:

- `GET /api/download/vv_62ZwGO8yLI?check=1` → 503 "Discord is turning away DiscVault's server for a short while. Your account is fine. Try again in about 6 minutes."
- Library card: "Could not download: …Try again in about 6 minutes." No broken download started.
- Upload window: "Failed. Discord is turning away DiscVault's server for a short while. Your account is fine. Try again in about 54 minutes."
- Download button, webhook file, in a clean browser: SHA-256 identical, 1.2 s.

### Two legacy files have lost their pieces

`vv_iytGmF3` (Aug 2026) and `vv_62ZwGO8yLI` (May 2026), both bot files: their piece messages exist but carry no attachment any more ("A piece's message has no attachment"). The data is gone from Discord. No code change can bring it back.

## Limits (plan R4): 8/8

`limits` driver from Desktop CI 49395524008, profile `e2e`, pieces at once 2, signed in through Discord's consent screen in the headless spare browser. Every case's files were deleted and their pieces removed (delete queue clear).

| Case | Result |
|---|---|
| empty (0 bytes) | accepted: 0 pieces, downloaded identical (0 bytes) |
| one byte | 1 piece, up 2.0 s, down 1.1 s, identical, name kept |
| exactly one piece (9,437,184 bytes) | 1 piece, up 7.2 s, down 1.8 s, identical |
| one piece plus a byte | 2 pieces, up 6.8 s, down 1.8 s, identical |
| non-ASCII name `résumé 日本語 🎵 (copy) ….txt` | identical, name kept |
| 200-character name | identical, name kept (200 chars) |
| 25 files at once (23.1 MiB) | all listed, all identical; up 43 s, down 9 s; 9 rate-limit waits (11.2 s) handled by the app, none shown to the user |
| 1 GiB file | 114 pieces. Upload 338 s (3.0 MiB/s), **peak working set 44 MiB**, CPU 12.7 s (≈4 % of one core). Download 144 s (7.1 MiB/s), peak 61 MiB, CPU 14.7 s. Idle 24 MiB |

Budgets (section 9): memory during a big upload ≤ 150 MB (44 MiB: memory doesn't grow with file size); CPU during a 2-at-once upload ≤ 15 % of one core (≈4 %). Release exe 10.93 MB (≤ 15 MB).

## W2 round trip on the bot path (after the bot's wait ended, 04:40)

| Step | Result |
|---|---|
| `?check=1` on bot file `vv_MpeHp78` | 200 `{"ok":true}`: the bot is let in again |
| Upload 20,000,000 bytes, Upload window | `vv_t5zuun2`, 3 pieces |
| Download, library button | 7.8 s, SHA-256 `e3abb1f1…bc510466e`, identical |
| Delete, library button | confirm text as in 4.6; `{"ok":true,"messages":4}`; gone from the list |

The spare profile's own headless browser started crashing on long pages ("Target crashed") on 15 Dec. A clean headless browser given only the site's cookie downloads and uploads normally, so this is the old profile, not the website. Later jobs ran that way (`claude-workspace/recipes/fresh-run.mjs`).

## Release, install and in-app update (plans R1, R3)

The repository's `v0.1.0` tag is the CLI on npm, so desktop releases are tagged `desktop-vX.Y.Z` (#23).

| Step | Result |
|---|---|
| `desktop-v0.1.0` | Release run 49409707776, every step green. Assets: `DiscVault-win-Setup.exe` (15.6 MB), `DiscVault-win-Portable.zip`, `DiscVault-0.1.0-full.nupkg`, `releases.win.json`, `SHA256SUMS.txt`. Exe 10.93 MB |
| Download Setup.exe from the release link | SHA-256 `b5b5d099…bc19f60`, the same as the release's list |
| Install, owner's PC: `--silent --installto D:\Apps\DiscVault` | exit 0, no admin prompt. Program in `D:\Apps\DiscVault`; app data in `%APPDATA%\DiscVault`, a junction to `G:\CDriveOffload\DiscVault` made before the first start |
| Start menu | `Programs\DiscVault.lnk` → `D:\Apps\DiscVault\current\DiscVault.exe`, with the app's icon. `Get-StartApps` lists "DiscVault" (`velopack.DiscVault`): Windows search finds it |
| Uninstall entry | "DiscVault 0.1.0" in Settings → Apps, at `D:\Apps\DiscVault` |
| `desktop-v0.1.1` (version bump only, #25) | Release run 49413360190 green. It also publishes a 0.5 MB delta package |
| **Update** | Installed 0.1.0 opened from the Start menu shortcut, minimised. Within 5 s it had downloaded `DiscVault-0.1.1-full.nupkg` in the background. Closed it and opened it again: `current\DiscVault.exe` is 0.1.1, the running process is 0.1.1, the uninstall entry says 0.1.1. **PASS** |

Setup also made `%LOCALAPPDATA%\velopack` (empty, for Velopack's log). It was replaced by a junction to `G:\CDriveOffload\velopack-Local`; the update wrote its log there.

## Budgets on the installed exe (E3, part)

| Measure | Budget | Measured |
|---|---|---|
| Exe size | ≤ 15 MB | 10.93 MB |
| CPU idle, window open (minimised), 30 s | 0 % | 0.00 % |
| Memory idle | ≤ 80 MB working set | **163 MiB: over** |

The extra is the graphics driver, not DiscVault. This laptop's AMD driver loads `atio6axx.dll` (OpenGL, 69 MB) and `amdxc64.dll` (shader compiler, 70 MB) into any process that draws with the GPU. Without a window (the `limits` driver) the same engine idles at 24 MiB and peaks at 61 MiB during a 1 GiB download. Owner decision: count only DiscVault's own memory (and keep 80 MB), or try a different renderer and measure again. E3 stays open.

## Still to do

- The 150 MB website refusal on a webhook-only account (unit-tested; not seen live).
- A5 and A7 steps on the installed release exe (they need a person at the window: drop, picker, save dialog, quit prompt).
- E3: the memory budget (above), the warm launch time and CPU during a 2-at-once upload measured on the windowed app.
