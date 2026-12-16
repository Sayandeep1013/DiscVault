# Next session: where the redesign stands (written 16 Dec 2026, end of day)

Read this first. Then `docs/redesign/LOG.md` (what merged and how it was checked) and `PLAN.md`.

## Owner's rules for this work
- **One helper agent at a time** (two at most if both are short). Parallel helpers used too much of the owner's usage. Finish, review and merge one piece before starting the next.
- **Merge without asking** once CI is green and the live check on the test account passes. Log every merge in `LOG.md` (a small docs PR).
- **No heavy local runs.** CI (GitHub Actions) does builds and tests. Read results with `gh pr checks` and `gh run view --log-failed`.
- **Only the owner and 2 friends use DiscVault.** Old UI may be scrapped. Until 0.2 ships, keep every `/api/*` route and response shape that desktop 0.1.4 uses unchanged.
- **Test account:** Discord saiyaan1013 (full permission), drive "DV Share Test" `sp_JpNM9ZwFyWfZ`. The main account rein1013 is only for what's necessary.
- **The look is "Pieces"** (R-D11), now live. New UI must use the Pieces tokens and components in `packages/ui`. `packages/ui/test/tokens.test.ts` checks contrast.

## Live on main and production (discvault.onrender.com)
| Commit | What |
|---|---|
| `ef5d7ff` | Website v2: the drive is the website (`packages/drive`, `packages/screens`) |
| `e582003` | #55: menus open at their button; the rail keeps All files |
| `f7c1e84` | #51: Tauri 2 shell preview `DiscVaultNext` (not released) |
| `03d08a7` | #70 (+ #72 #74 #76 #79 #81): UX audit fixes; 21 of 30 fixed, 8 partial, contrast done by the restyle. Live-checked |
| `ee91a8d` | #71 (+ #73 #75 #78): the Pieces restyle. Live: Geist font and monochrome tokens served. **Its live check is unfinished**, see step 0 |

## The queue, in order

### 0. Finish the restyle's live check (15 min)
As saiyaan1013, in a background browser page:
- [ ] Drive page in light and dark. The theme menu opens under its button.
- [ ] A long name on a 390 px phone viewport: the mid-cut has no gap before the ending (it had one before the restyle).
- [ ] `/login` signed out: the dither image shows, and is inverted in dark mode.
- [ ] Favicon and theme-color meta in light and dark.
- [ ] A slow load (throttle to Slow 4G): skeleton rows and shimmer, nothing jumps.

Then add the #71 row to `LOG.md`. That row is not written yet.

### 1. Website features: #56, #64, #59, #62, #67, #77, #80
All review fixes are on the branches. A reviewer agent read #56, #59, #62, #64 and #67; its findings were sent to the helper, which fixed nearly all of them.

| PR | Branch → base | Head | State |
|---|---|---|---|
| #56 return path + `/codes` | `web/return-path-and-codes` → main | `fcf6a0e` | Rebased on `ee91a8d`, fixes done. CI was pending at day's end |
| #64 native drop | `drive/native-drop` → main | `c7fa889` | Rebased, fixes done. CI pending |
| #59 accounts UI | `drive/accounts` → main | `36fff98` | Rebased (squashed), fixes done. CI pending |
| #62 web folder download | `web/folder-download` → `drive/accounts` | `8428956` | Rebased, **blocker fixed** (never overwrites; Cancel removes only files it created). CI had 2 failures at day's end, unread. Still open: each file adds a Recent entry (needs a server flag that 0.1.4 ignores) |
| #67 Settings | `drive/settings` → `drive/accounts` | `a3091f7` | Fixes 1, 2 and 4 done, but **not rebased**. A half-done rebase is on `wip/drive-settings-rebase` (`dbf56a8`), with conflict markers in `packages/screens/src/app/DriveApp.tsx` (5 hunks) and `apps/web/src/app/(drive)/DriveClient.tsx` (1). How to resolve each is in that commit's message and below |
| #77 download backpressure | `web/download-backpressure` → main | `640482b` | Green. Rebase onto main is clean |
| #80 bot-config per server | `web/bot-config-per-guild` → main | `0110250` | Green. Rebase onto main is clean |

**Resolving #67's conflicts:**
- **DriveApp `STORE_KEYS`:** keep both: main's `sort`, `singleKeys` and `readSorts()`, plus #67's `density`/`motion` and the `Look` interface.
- **Hotkeys:** keep main's `useKeys()`. `Ctrl+,` → `nav.go({ view: "settings" })` with `noDialog`.
- **Palette:** `set-details` uses `keys.details`. Replace `set-account` with `go-settings` plus `...settingCommands`, and add `settingCommands` to the useMemo deps.
- **StatusLine:** hide it on the settings view.
- **DriveClient:** use `webRoute(pathname, select)` and pass main's search `params` through.
- **Keyboard shortcuts section in Settings:** check that it matches main's key list and single-key toggle, not the old fixed Ctrl+ list.
- **Push and tidy up:** `git push --force-with-lease=drive/settings:a3091f7 origin HEAD:drive/settings`, then delete `wip/drive-settings-rebase`.

**Merge order:**
1. #56. Then add `codes: CODES_HREF` to `LINKS` in `DriveClient.tsx` and use `signInHrefFor` for `LINKS.signIn` (on #67).
2. #64.
3. #59. Then `gh pr edit 62 --base main` and `gh pr edit 67 --base main`.
4. #62, then #67.
5. #77 and #80, after rebasing them.

Whichever of two PRs touching the same file merges second needs a rebase. These are side-by-side additions, so keep both sides.

**Live checks on production, as saiyaan1013, after each merge:**
- #56: open a deep folder link while signed out, sign in, and land back there. An invite still returns to `/join/<code>`. `/codes` works with an old `DISCVAULT:` code.
- #62:
  - a real folder download in Chrome or Edge;
  - a folder that already exists becomes "Name (2)", and existing files are never touched;
  - Cancel in the middle of a file;
  - the one-by-one fallback in Firefox.
- #67:
  - `/settings` shows the `connect_error` notice: cancel the "Pick the channel" Discord screen to trigger it;
  - rename a drive;
  - edit and remove a bot server;
  - theme, row height and reduce motion stay after a reload;
  - signed out, `/settings` shows the sign-in.
- #77: a large download still works in desktop 0.1.4 (`claude-workspace/e2e` driver pattern) and in the browser.
- #80: edit a second bot server.

### 2. Engine: whole folders, #58 → #60 → #63 (stacked)
CI is green and the live driver passed against production on 16 Dec (`claude-workspace/redesign/live/e2e-folders-run1.log`: 9 files, re-upload skipped all, SHA-256 9/9, cleanup ok). **None of the review fixes have started.** These must be fixed before merge, each with a test that fails without it:
1. `pick_local` (`folders.rs:838-860`) can send two drive files to the same local path, and one is lost. Track names handed out per batch with NTFS case folding, and avoid an existing `<name>.part`.
2. Cancel after Stop, or of a batch with failed files, does nothing, and pieces stay in Discord forever. Also, `end_sign_in` wipes `folder-transfers/` without queueing their deletes.
3. Two batches resuming the same saved job: the file-id clash leads to `drop_job`, which deletes pieces a saved file uses. Refuse overlapping batches, and claim saved jobs exclusively.
4. `remove_empty_folder` (`folders.rs:359-377`) can purge files that arrive after its check. Read the trash response's moved count, and don't purge if it isn't zero.
5. The download skip compares size only. The spec wants SHA-256: when there's no whole-file hash, don't skip; keep both.
6. Nits:
   - `pick_local` past 999 must never return an existing name;
   - don't reuse a user's `.part` (use `.dvpart`);
   - at sign-out, a cancelled file's deletes go to the right account's queue;
   - a signed-out download stops the batch once;
   - the path limit includes the target folder;
   - `e2e_folders.rs:216` refuses an empty `DISCVAULT_PROFILE` or `DISCVAULT_DATA_DIR`.

Then rebase onto main, re-run the live driver (artifact `e2e-folders-driver`; how to run it is in the PR #63 body), merge bottom-up, and retarget each base to main as the one below lands.

### 3. Engine: multiple accounts, #57 → #61 → #65 (stacked)
CI is green. **The review fixes have barely started:** the helper's local commits were saved to `wip/t4-accounts-store-fixes` (`b3600d6`), which is #57 rebased onto `87ff9cb` plus a profile-data-dir change. Check that branch before starting. Must fix, each with a test:
1. A failed read or parse of `accounts.json` (Defender lock, corrupt file) leads to re-adopting 0.1.x, saving over the file, and `sweep` deleting every account folder. Fix: tell "missing" apart from "unreadable", never save or sweep after an error, write atomically, keep a `.bak`, and sweep only proven orphans.
2. An expired 0.1.x sign-in leaves a ghost `0.1.x` account that stays active. Signing in again must replace it, `settle_active` must move off a signed-out account, and "already signed in here" must not fire for it. **This affects the 3 real users. Test exactly this path.**
3. Pause, Cancel and Retry can reach the wrong account when both accounts have the row `down:<fileId>`. Fix: account-prefixed row ids, or route by the row's owner.
4. A profile without its own data folder shares the real account's files (`accounts.rs:260-263`). An empty `DISCVAULT_DATA_DIR=` counts as unset.
5. Nits:
   - `e2e.rs:143` refuses empty env values;
   - in `learn`, delete the duplicate's credential before saving the list;
   - `open_as` waits for the drives list;
   - `MemoryCredentials` must not print tokens through `Debug`.

The live check is the two-account driver `e2e --accounts`. It needs both rein1013 and saiyaan1013 signed in to Discord in the browser, so arrange it with the owner.

### 4. Desktop 0.2: #66 (T2 cut-over) and #68 (tray and transfers, stacked on #66)
- **CI:** 2 jobs fail on each. Read them with `gh run view --log-failed`.
- **#66 includes the idle-CPU fixes:**
  - Tauri `hide()` now calls `SetIsVisible(false)`;
  - no spinner on background refresh;
  - identical events are deduplicated;
  - an `events.log` at `%APPDATA%\DiscVault\profiles\next\events.log`;
  - the e2e-ui "owner's state" check;
  - an "after-upload" measure state.
- **The owner measured** 11.7–12.3 % CPU and 130–138 MiB with the old preview, against a budget of ≤ 0.5 % with the window open.
- **Next:**
  1. Get #66 green.
  2. Put the new preview exe in `claude-workspace/preview/`.
  3. Ask the owner to run `powershell -ExecutionPolicy Bypass -File D:/Projects/DiscValut/claude-workspace/preview/measure-idle.ps1` (forward slashes; backslashes break in their `!` shell) and paste the output plus the tail of `events.log`.
- **Rebase onto main.** The desktop UI now gets the UX and Pieces changes through `packages/screens`, and needs the new optional `DriveBackend` methods from #59, #62, #64 and #67 wired into `TauriBackend`. `fromPaths` is required when `onNativeDrop` is present.
- **Release 0.2 only after** steps 2 and 3 have merged and the owner's measurement passes. The egui exe is 14.85 MB against its 15 MB budget, so don't add to `crates/app`.

### 5. Later
- V1/V2 release notes.
- Render free hours: 354 of 750 used on 16 Dec, shared with ReelSharing-backend. Check around 24 Dec.
- Audit partials left on purpose (the reasons are in PR #70):
  - Recent including uploads (needs a server change);
  - rubber-band selection;
  - the top bar as a real text field;
  - every drive as a root in the rail;
  - Revoke undo.
- Speed kit and Telegram (shared-vaults ideas) are still open.

## Housekeeping
- **Worktrees** in `.claude/worktrees/`, one per helper. Remove each once its PRs merge (`git worktree remove`, then delete the branch):

  | Worktree | Branch |
  |---|---|
  | `agent-a0cdb6ff…` | #68 |
  | `agent-a1526d2e…` | old #56 |
  | `agent-a4046a9f…` | #80 |
  | `agent-a4d41919…` | #63 |
  | `agent-a72fbf0c…` | #77 |
  | `agent-a818b10f…` | old #62 |
  | `agent-adff5c61…` | #57 |

  Branches marked "old" are pre-rebase local copies, and the remote is newer, so don't push from them.
- **Helper agents from this session can't be resumed** in a new session. Start a fresh helper per step, and give it this file plus the PR numbers.
- **Browser:** chrome-devtools is signed into Discord as saiyaan1013. Leave pages on `about:blank`, and open pages in the background (never take focus).
- **Local e2e runs** use `claude-workspace/e2e*/browser.cmd`, which writes sign-in URLs to `urls.txt`. Open the URL in chrome-devtools; Discord's authorize dialog needs scrolling before Authorize is enabled. Always set `DISCVAULT_PROFILE=e2e` and `DISCVAULT_DATA_DIR` (never empty). Delete `data/`, `work/` and `urls.txt` afterwards.
