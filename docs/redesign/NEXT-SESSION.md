# Next session: where the redesign stands (written 17 Dec 2026, ~04:30)

Read this first, then `docs/redesign/LOG.md` (every merge with its CI and live check) and `PLAN.md`.

## Owner's rules for this work
- **Helpers:** one at a time by default. On 17 Dec the owner asked for all of them at once, for that session only. Parallel helpers use a lot of the owner's quota.
- **Usage cap:** the owner shares a weekly Claude quota with other work. On 17 Dec: "don't spend over 65% of weekly". Ask for `/usage` before a long unattended run.
- **Merge without asking** once CI is green and the live check on the test account passes. Log every merge in `LOG.md`.
- **No heavy local runs.** CI (GitHub Actions) does builds and tests. Since #86, CI runs once per PR push (`pull_request`); `push` runs only on `main`.
- **Only the owner and 2 friends use DiscVault.** Until 0.2 ships, keep every `/api/*` route and response that desktop 0.1.4 uses unchanged.
- **Test account:** Discord saiyaan1013, drive "DV Share Test" `sp_JpNM9ZwFyWfZ`. The owner's rein1013 only for what's necessary (it signed in once on 17 Dec for the two-account check).
- **The look is "Pieces".** New UI uses the tokens and components in `packages/ui`.

## Done on 17 Dec (all on main and production, details in LOG.md)
- **Restyle checklist (step 0):** done. Found that no favicon was served; fixed in #84.
- **Website:** #56 (return path, `/codes`), #64 (native drop), #59 (accounts UI), #77 (download backpressure), #80 (per-server bot), #67 (Settings), #62 (folder download), #88 (status-line keys; "your device" wording).
- **Engine:** #57 (multiple accounts; #61 and #65 folded in) and #58 (whole folders; #60 and #63 folded in). Both had two independent reviews, and both passed their live drivers against production.
- **CI:**
  - #85: Postgres from ECR Public, because Docker Hub returned 429.
  - #86: one run per push.
  - #89: Next.js pinned to 15.5.29, because 15.5.31 broke `/join/<code>`. No lockfile is committed: worth adding one.
- **Owner's idle measure** of the Tauri preview, window open: CPU 0.104 %, memory 100.4 MiB (budget ≤ 0.5 %, ≤ 220 MB).

## The queue, in order

### 1. Desktop 0.2: #66 (T2 cut-over), then #68 (tray and transfers, stacked on it)
- **State:**
  - #66 `redesign/t2-cutover` at `ebbda63`, #68 at `b0683a9`. Both are based on main `fdfd40d`, so they need a rebase onto main `42cf01c` or later.
  - Desktop CI was green on both, including measure: open 0.36 %, hidden 0.10 %, tray 0.05 %.
  - Explorer drops are wired: a `walk_paths` shell command plus `fromPaths` in TauriBackend.
- **Still to wire into `TauriBackend`** (plan from the 17 Dec helper):
  1. **Accounts (#57's engine + #59's UI):**
     - `accounts()`, `addAccount`, `switchAccount`, `signOutAccount`, `allAccounts` (via `mergeAccounts`).
     - Map the engine's account events to `{type: "account", accountId}`.
     - Set `capabilities.multiAccount: true`.
     - Transfer buttons must call `send_to(account, …)`. A row that two accounts both hold is refused by plain `send`.
  2. **Settings (#67):**
     - `updates()`, `checkForUpdates()` and `installUpdate()` on the existing update commands.
     - `settings()`, `setSettings()` and `pickDownloadFolder()` need shell commands.
     - Leave the server-API parts (`channels`, bot servers, `renameDrive`) until the engine proxies them.
  3. **Folders (#58):** expose `Engine::folders(account)` to the UI for whole-folder upload and download.
  4. **DriveApp:** the desktop `App.tsx` is still the T1.4 preview and doesn't use `@discvault/screens` DriveApp yet. Move it over, with native `Pickers.files()` / `folder()`.
- **Release 0.2 only after:**
  - #66 and #68 are green and merged;
  - a fresh preview has been checked by the owner: run `measure-idle.ps1` with the window open, hidden and in the tray;
  - the 0.1.4 → 0.2 upgrade has been checked on a profile that has a real 0.1.x sign-in.
- Don't add to `crates/app`: the egui exe is 14.85 MB of its 15 MB budget.

### 2. Small follow-ups (each a short PR)
- The folder-download dialog says "1 files" (#62).
- A sign-in started on `/settings/<section>` returns to `/`. #56's return-path rules allow only `/settings` itself.
- Optional: record "sign-in ended" explicitly on a 401, instead of inferring it from a missing credential (accounts review, low).
- Optional: after a duplicate account is merged, its running transfers are lost (accounts review, design note).
- Not checked live: Firefox's one-by-one fallback for folder download (#62). Its unit tests cover it.
- Commit a pnpm lockfile, so CI and Render stop picking up new releases by surprise.

### 3. Later
- V1/V2 release notes.
- Render free hours: 354 of 750 used on 16 Dec, shared with ReelSharing-backend. Check around 24 Dec.
- Audit partials left on purpose (reasons in PR #70):
  - Recent including uploads;
  - rubber-band selection;
  - the top bar as a real text field;
  - every drive as a root in the rail;
  - Revoke undo.
- Speed kit and Telegram (shared-vaults ideas).
- The middle-cut file name keeps the ellipsis's own gap, up to one letter wide. Cosmetic.

## Housekeeping
- **Worktrees left in `.claude/worktrees/`:**
  - `agent-aa8e498…`: the desktop helper, detached at #66's head.
  - `agent-a0cdb6ff…`: an old copy of #68.
  - Remove both once #66 and #68 merge.
- **Helper agents can't be resumed** in a new session. Start a fresh one for step 1, and give it this file plus the PR numbers.
- **Browser:** chrome-devtools (profile `G:\CDriveOffload\chrome-devtools-profile`) is signed in to Discord and DiscVault as saiyaan1013. Leave pages on `about:blank`.
- **Live drivers:** `claude-workspace/e2e-accounts` and `claude-workspace/e2e-folders` hold a `browser.cmd` that writes sign-in URLs to `urls.txt`. Always set `DISCVAULT_PROFILE=e2e` and `DISCVAULT_DATA_DIR` (never empty). Delete `data/`, `work/` and `urls.txt` afterwards.
- **Website live checks without native dialogs:** point `window.showDirectoryPicker` at `navigator.storage.getDirectory()` (OPFS, stored on G:). Script: `claude-workspace/redesign/live/opfs-hash.js`.
