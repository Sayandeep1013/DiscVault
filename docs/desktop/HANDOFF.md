# Handoff: where the desktop app and the webhook-vault website stand

> **Superseded (17 Dec 2026).** This file is the record of the 0.1 app up to 16 Dec. Since then the website and the app have been redesigned as a drive with one shared UI. Current state: [`docs/redesign/NEXT-SESSION.md`](../redesign/NEXT-SESSION.md) and [`docs/redesign/LOG.md`](../redesign/LOG.md); design: [`docs/redesign/ARCHITECTURE.md`](../redesign/ARCHITECTURE.md).

Last updated 15 Dec 2026 (evening). Read this first, then `PLAN.md` (the list with check lines) and `evidence/` (what was tested live, with numbers).

## Update, 16 Dec 2026: shared servers, desktop 0.1.3 released

- Friends can join your DiscVault server by invite link, browse its catalogue (folders, uploader, search) and download. Plan, checks and record: `docs/sharing/PLAN.md`, `docs/sharing/LOG.md`, `docs/sharing/evidence/2026-12-16-live-L1.md`.
- Merged: #30, #32, #33, #34 (server and website), #31 (desktop), #35 and #36 (docs, 0.1.3). Released `desktop-v0.1.3`.
- The live two-account check passed: spare account saiyaan1013 owns the throwaway server "DV Share Test"; the owner's account rein1013 joined, downloaded (same SHA-256), and was removed.
- The 15 Dec (evening) note below said "next: merge looks PR, push tag". That was done on 15 Dec (#29, `desktop-v0.1.2`).
- Open:
  - A look at the 0.1.3 window on the owner's PC (with A5, A7 and E3 from before).
  - Speed kit runs (`feat/sharing-spikes`).
  - Telegram, parked.

## Update, 15 Dec 2026 (evening): flicker fixed, #28 merged, four looks for 0.1.2

- **Flicker: fixed.** In the owner's tour, Vulkan did not flicker and Direct3D 12 did. 0.1.2 draws with Vulkan on AMD graphics (`graphics.rs` `choose`), which also ends the idle CPU spin of AMD's Direct3D 12 driver.
- **PR #28 merged** as `fa82597`. Old branches deleted; the spare test builds, the flicker kit and the AMD `HKIDs` registry entries pointing at them were removed.
- **Four looks** (branch `feat/desktop-looks`): **Graphite** (new default) copies the charcoal Windows 11 look that File Pilot and Argus share: colours measured from File Pilot's window, Argus's dark tokens, and files as a details list. **Midnight** is the website's first look (commit `6b6760e`: navy, dot grid, cyan, monospace). Blueprint and Discord are unchanged. `skin.rs` describes a look by what it does (`form`, `paper`, `rules`, `brackets`); screens branch on those.
- **Next:** merge the looks PR once its snapshots have been reviewed, then push the tag `desktop-v0.1.2` (the owner OK'd the release once the looks are in). The installed copy in `D:\Apps\DiscVault` then updates itself (Settings, About, Restart to update).
- Friends' guide: `USER-GUIDE.md` (rewritten for people setting up from nothing).

## Update, 15 Dec 2026 (afternoon): 0.1.2 in PR #28 (since merged)

- **PR #28** (`fix/desktop-flicker-dx12`, open, CI green at `1050f76`): wgpu instead of OpenGL, tray icon and close-to-tray, single instance, unfinished downloads saved in `downloads.json` and resumed after a restart, right speed after a resume, Settings switch "Quit DiscVault when the window closes", flicker test switches and `graphics.txt`.
- **Drawing:** Vulkan on AMD graphics, Direct3D 12 on the rest (`graphics.rs` `choose`). AMD's Direct3D 12 driver kept a CPU core at 100% whenever the app was idle, even in the tray; Vulkan idles at 0.
- **Tested live on the owner's PC:** close to tray, tray menu, second start brings back the first, a 3 GB download closed, quit at 81%, resumed, SHA-256 identical to the original.
- **Flicker: not solved yet.** Owner: Direct3D 12 on demand flickers (once the whole screen went black); steady 60 fps did not. Next: the owner watches `claude-workspace\discvault-flicker-kit\tour.bat` (Vulkan on demand / 20 fps / 60 fps / Direct3D 12) and names the numbers that flicker. If Vulkan on demand still flickers, the likely fix is a steady low frame rate only while the window is in front.
- **Not to do without the owner:** merge #28, push the `desktop-v0.1.2` tag.
- Full log: `evidence/2026-12-15-flicker-tray-resume.md`.

## Update, 15 Dec 2026 (night): released, installed, updates itself

- **Merged:** #20 (website says "Discord is busy" when the bot is told to wait), #21 (limits driver), #22 (installer, Start menu, in-app updates), #23 (desktop tags `desktop-vX.Y.Z`; `vX.Y.Z` is the CLI's), #24 (evidence), #25 (0.1.1).
- **Released:** `desktop-v0.1.0` and `desktop-v0.1.1` on GitHub Releases. Push a `desktop-vX.Y.Z` tag matching `apps/desktop/Cargo.toml` (and add `docs/desktop/release-notes/vX.Y.Z.md`) to release; `release.yml` does the rest.
- **On the owner's PC:** installed in `D:\Apps\DiscVault`, data in `G:\CDriveOffload\DiscVault` (junction from `%APPDATA%\DiscVault`), Start menu entry, found by Windows search. It updated itself 0.1.0 → 0.1.1. Not signed in (the owner signs in on first use).
- **Ticked:** E1, S6, W1, R1, R3. W2's 20 MB round trip passed on the bot path. Limits (R4) 8/8 on the desktop; the website's 100 MB cap still needs a webhook-only account.
- **Open:** A5, A7 (need a person at the window), E2, E3 (idle memory 163 MiB against 80 MB, almost all the AMD graphics driver: owner decision), R2, W2's 150 MB refusal.
- Details and numbers: `evidence/2026-12-15-live-checks.md`.
- **README and docs refreshed** (15 Dec): new screenshots in `screenshots/readme/` (website pages taken live; library and upload pictures use sample files, the same as the desktop screen tests), `docs/TECHNICAL_OVERVIEW.md` sections 10-12 (vault channels, relay, Windows app).
- **CLI releases:** publish them with `gh release create ... --latest=false`. The README and the user guide link to `releases/latest` for the Windows installer, so the newest release marked Latest must stay a desktop one.

## Update, 15 Dec 2026: merged and live

- The owner approved the relay deploy. `discvault-discord-relay` version `13d4dff0` is live with the webhook-check line.
- **#17 is merged** (`b4eecba`). **#18 was rebased onto main and merged** (`3c65dc4`). Both were squashed, and CI was green on the rebased head. Render has deployed `3c65dc4`.
- **The live driver run passed: ALL ok.** Upload, download with identical SHA-256, delete (pieces removed), cancel with cleanup, sign-out, and the Credential Manager entry removed. Details in `evidence/2026-12-15-live-checks.md`.
- Ticked: **S8** (both spike routes 404) and **A6**.
- The driver signed out, so the `e2e` profile now has no saved sign-in. The next run will need the browser sign-in (step 4 below).

### Next steps now

1. Open `dv-webhook-test` in the spare account's browser (chrome-devtools). Confirm no messages are left from the 15 Dec run, then tick **E1**.
2. Delete yesterday's leftover `vv_YnBzIOd3v-` from the spare account's library.
3. Live checks in the signed-in browser: **S6**, **S7** (links for a bot file and a webhook file), **W1** and **W2** (20 MB round trip, 150 MB refused). Then tick them.
4. **A5** and **A7**: steps on the release exe (drop, picker, save dialog, delete confirm; `powercfg /requests` and the quit prompt during an upload).
5. **E2** and **E3**, then **R1/R2** (GitHub Release).

The rest of this file is the 14 Dec state, kept for its details. Its "Branches" and "Next steps" sections are done up to the driver run.

## In one paragraph (14 Dec)


The Rust desktop app (`apps/desktop`) is built, wired to the engine, and green in CI. Its own worker code passed a live test against the real server and Discord: sign-in, a 30 MB upload, and a download with identical SHA-256. Two independent code reviews found real bugs in the desktop worker and in the website. All of them are fixed and green in CI. **Nothing from this session is merged yet.** The owner paused before the last step. Before the merge, the Discord relay (Cloudflare Worker) needs a one-line allowlist change deployed. The owner said "not now", so that waits for their go-ahead. After the relay change and the merge, the live delete, cancel and sign-out checks run. Then the plan's E1 is done.

## Branches and pull requests

| PR | Branch | Into | State | CI |
|---|---|---|---|---|
| #17 | `feat/desktop-app` (head `6aea328`) | `main` | open, mergeable | Desktop 49346461566 green, CI 49346461700 green |
| #18 | `feat/web-webhook-vaults` (head `e0272eb`) | `feat/desktop-app` (stacked) | open | 49347958190 (push) and 49347976901 (PR) green: web 163/163, core 16/16, build |

Merging order when approved: **#17 into main first**. Then retarget #18 to `main` (`gh pr edit 18 --base main`) and merge it. Both touch `apps/web`. #18 was cut from an older `feat/desktop-app` commit, so check it still merges cleanly. Render deploys `main` on its own (service `srv-d87autojo89c739hgq00`).

Merge only together with the relay deploy, done just before (see "Next steps"). With the new code live and the old relay, every delete of a webhook-vault file would be refused as "webhook gone".

## What this session did

### Desktop app (`apps/desktop`, PR #17)

- **Motion pass (plan A9).** New `crates/app/src/motion.rs`: eased fades, slides, the sliding sidebar highlight, button press and hover, a progress bar that follows, staggered tiles, and a page transition. It repaints only while something moves; idle uses no CPU. **Reduce motion** is a switch in Settings; on first run it follows Windows' animation setting. Snapshot tests freeze motion. New `switch` widget (Blueprint: outlined; Discord: green track, white knob).
- **Wiring the screens to the engine (plan A5-A8).**
  - `worker.rs`: a tokio runtime with 2 threads. It takes commands from the window and sends events back. It covers sign-in, Pick the channel, upload, download, delete with its queue, pause, resume, cancel, Try again, sign-out and the update check.
  - `store.rs`: settings, library cache and data folder in `%APPDATA%\DiscVault`.
  - `platform.rs`:
    - the sign-in is kept in Windows Credential Manager;
    - keep-awake uses SetThreadExecutionState;
    - it reads Windows' animation setting.
  - `app.rs`:
    - file picker, save dialog and folder dialog (rfd);
    - dropping files onto the window, with its drop zone;
    - the quit prompt while an upload runs;
    - a daily update check (`vault-core/src/update.rs`, GitHub Releases, 8 wiremock tests).
- **Test hooks.**
  - `DISCVAULT_PROFILE` gives a separate Credential Manager entry (`DiscVault/session/<p>`).
  - `DISCVAULT_DATA_DIR` sets the data folder.
  - `DISCVAULT_BROWSER` names the program that opens sign-in links.
  - Together they let a second profile run on one PC (plan E2) and let the live test run without touching the real sign-in.
- **Headless live-test driver** `crates/engine/examples/e2e.rs`. CI builds it as the `e2e-driver` artifact. Steps: sign-in, choose channel if needed, upload, download, compare SHA-256, delete, wait until the pieces are removed, cancel an upload part way and check its cleanup, sign out, check the sign-in was removed. It prints `STEP <name> ok|FAIL <detail>` and stops at the first failure.
- **Fixes from the worker review (`6aea328`).** No deadlocks or FFI mistakes were found. These were fixed:
  1. **Delete queue.** It now marks the file that actually failed and goes on past a refused one. A network error marks every waiting file "Couldn't remove" with Try again. Try again loads the queue if it wasn't loaded.
  2. **Sign-in ended by the server.** This now stops every transfer the way Sign out does. The running list is kept until those tasks stop, so nothing restarts meanwhile. Replies that arrive after a sign-in ended are dropped (an epoch counter), so an old library is never written back.
  3. **Upload jobs record their account** (`UploadJob.owner`). At launch only that account's jobs come back. A job whose only remaining step is saving to the library finishes by itself (plan section 5). A file-id conflict on save means Try again starts over.
  4. **Upload, Try again and Cancel claim the row before touching the job.** A double click, or Cancel racing Resume, can no longer upload twice or leave pieces behind.
  5. **Cancel during the finish, or after an error,** now throws the upload away and removes what reached Discord.
  6. **Deleting a file** first stops a download of it. A download of a file that's no longer listed clears its row and `.part` file.
- **Plan ticks this session:** C1-C8, A1-A4, A9 (and A8, whose check is the wiremock test).

### Website (`apps/web`, PR #18, done by a helper agent and reviewed)

- **S6:** webhook vaults in every existing path: listing, `auth/me`, sign-in callback, delete, download, `/api/debug` (redacted).
- **S8:** the spike routes `/api/upload/slot` and `/api/upload/commit` are removed.
- **W1:**
  - Settings shows "Your vault channel" with Change channel.
  - Setup offers **Pick the channel** first; the bot setup moved under "Advanced: use your own bot".
- **W2:** website upload into a webhook vault, through the server. The token never reaches the browser. Files over 100 MiB are refused with "Use the desktop app for files over 100 MB".
- **Pieces:** "message already gone" (10008, counted as removed) is now told apart from "webhook gone" (10015, stop and say so).
- **Fixes from the website review (`26ef0a5`, `e0272eb`):**
  1. **Blocker, file-id takeover.** In a shared server, finalize could overwrite another person's file record. A later delete by the victim would then remove a different file's pieces. Now:
     - `saveFile` only updates a row with the same owner that isn't deleted and isn't a webhook file;
     - finalize returns 409 before posting anything;
     - the bot path checks the file-id format.
  2. **Webhook GET and DELETE** wait out Discord's 429s (`webhookFetch`). Deletes through a webhook run one at a time.
  3. **A file is never hidden before its pieces can be reached.** Both delete routes check first, including that the webhook still exists (`GET /webhooks/{id}/{token}`). A 409 says why. The v2 `removedBy: "app"` reply that the desktop app uses is unchanged.
  4. **Chunk route:** refuses a body over one piece before reading it. The upload window no longer retries 4xx answers.
- **Relay** `apps/discord-relay/worker.js`: one allowlist line added, `GET /api/v10/webhooks/{id}/{token}` (does the webhook still exist). **Committed, not deployed.**

### Live test (plan E1, part 1), 14 Dec 2026

Full table in `evidence/2026-12-14-live-checks.md`. Results:

| Step | Result |
|---|---|
| Sign-in | through the browser |
| Upload, 30,000,000 random bytes | 4 pieces in 14 s |
| Download | 5 s |
| SHA-256 | identical (`cbf91c45…0bad3f`) |
| Delete | 404, expected: S7 isn't on `main` yet |

## Next steps, in order

1. **Ask the owner** to approve the relay deploy. Show them the diff (one line):

   ```sh
   cd apps/discord-relay
   XDG_CONFIG_HOME=D:\Tools\wrangler-discvault WRANGLER_SEND_METRICS=false \
     D:\Tools\wrangler-discvault\cli\node_modules\.bin\wrangler.cmd deploy
   ```

   - Use the owner's Cloudflare account (sayandeepmondal1013), never the Picaku login.
   - The secret `RELAY_KEY` is already set; don't touch it.
   - Check it: `/api/debug` on the live site shows the webhook check as ok.
2. **Merge #17, then #18** (approved by the owner on 14 Dec, "yeah go ahead"; it was held only for the relay). Wait for Render to deploy. Check that `/api/health` answers.
3. **Live run of the driver** (see "How to run the live test" below). Expect every step ok, `ALL ok`.
   - For E1 also check that the channel `dv-webhook-test` has no DiscVault messages left from the run.
   - Then tick S7, A5-A8 (with their steps on the release exe), E1.
4. **Live checks** of S6, S8 (both spike routes 404), W1 and W2 on the spare account. Then tick them.
5. **E2** (second profile, cold server, killed and resumed upload, web library shows the desktop file) and **E3** (budgets on the release exe, section 9).
6. **R1/R2:** GitHub Release with the exe, SHA-256 and the user guide; record the owner's decisions in section 10.

## How to run the live test (no window, nothing comes to the front)

1. Download the newest driver: `gh run download <desktop run id> -n e2e-driver -D claude-workspace/e2e`. The one from run 49346461566 has the cancel step.
2. Make a test file: `python -c "import os;open('claude-workspace/e2e/e2e-30mb.bin','wb').write(os.urandom(30_000_000))"`.
3. Run it in the background with:
   - `DISCVAULT_PROFILE=e2e`
   - `DISCVAULT_DATA_DIR=D:\Projects\DiscValut\claude-workspace\e2e\data`
   - `DISCVAULT_BROWSER=D:\Projects\DiscValut\claude-workspace\e2e\browser.cmd` (that script appends each link to `urls.txt`)
   - `TEMP` and `TMP` set to `G:\CDriveOffload\tmp`
   - arguments: `e2e.exe <file> <downloads folder>`
4. If a sign-in link appears in `urls.txt`, open it in the **chrome-devtools** browser, which holds the spare Discord account saiyaan1013. Open it with `background: true`. Scroll the consent box to the bottom (Discord keeps Authorize disabled until then) and press Authorize. The e2e profile is still signed in (see "Left on this PC"), so the next run should skip this.
5. Read `run*.log`.

## Left on this PC and in Discord (clean up when done)

- **Credential Manager `DiscVault/session/e2e`:** a live sign-in of the spare account, made by the test. Keep it for the next run; remove it after with the driver's sign-out step or `cmdkey /delete:DiscVault/session/e2e`.
- **`claude-workspace/e2e/`:** `browser.cmd`, `run1.log` and the e2e data folder. The old driver, the test file and the downloaded copy were removed.
- **Test file `vv_YnBzIOd3v-`** (`e2e-30mb.bin`, 4 pieces plus manifest) in the spare vault channel `dv-webhook-test`. The driver's delete step removes it once S7 is live. Otherwise delete it from the library.
- **Older leftovers:**
  - a test piece in vault-001;
  - 4 legacy files the website can't delete;
  - a Vercel CLI leftover.
- Both browsers are on `about:blank`. No processes from this session are running.

## Owner decisions this session

- "do it when actually works": merge #17 only once the app really signs in, uploads and downloads end to end. Sign-in, upload and download now pass live.
- "use multiple subagents to get the end goal": subagents are allowed. Two reviewed the code and two wrote code.
- "yeah go ahead": merge #17 and #18 once CI is green, then run the live tests on the real site.
- "no not now" to the relay redeploy. So the merge waits too, because the new code needs the relay change.
- Standing rules: CI only, no local builds; nothing on C:; no artifacts without asking; never print secrets.

## Known gaps, not blocking

- **Website, bot path:** finalize still accepts client message ids for a *new* file id. A later delete only works on messages that the user's own bot posted.
- **Website, no retry for leftover pieces:** a file whose pieces couldn't all be removed is only logged. Plan section 3 wants a "Couldn't remove from Discord" row with Try again, which needs a migration (`files.discord_cleanup`).
- **Website, upload window:** files dropped while an upload is running are listed but never start (`UploadModal.tsx`, the `phase === "pick"` check).
- **Desktop, sign-out:** it cancels transfers, which removes their pieces. Plan 4.8 says "pause". Decide which one is wanted.
- **Desktop, Resume while a pause is still finishing:** it's ignored, and a second press works.
