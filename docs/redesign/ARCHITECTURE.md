# DiscVault redesign: architecture of the shared UI and the Tauri desktop app

Written 16 Dec 2026 as an architecture spike: research and a plan, no code. It covers decision R-D3 in `PLAN.md` ("the desktop UI moves to Tauri 2 with React screens shared with the website; the Rust engine stays"). It gives the order and detail for work items T1-T5, G2 and W1 there.

Sources:
- The code at `7aca436` (desktop 0.1.4).
- The Tauri 2, Tauri plugins, Velopack and Playwright docs, read through Context7 on 16 Dec 2026.

Anything not confirmed in those docs is marked **(unverified)** and listed in section 10.

---

## 0. Summary

| Question | Answer |
|---|---|
| Layout | `packages/ui` (tokens + components, client-only React), `packages/screens` (the drive's screens on `packages/ui`; split out in T3.1 so the design system stays free of data), `packages/drive` (the `DriveBackend` interface, types, `WebBackend`, `FakeBackend`). `apps/web` (Next.js) and a new `apps/desktop/ui` (Vite + React SPA) both render the same screens. |
| Rust | `crates/vault-core` unchanged. New `crates/engine`, built from `worker.rs`, `store.rs`, `platform.rs` and the data half of `model.rs`, with no UI dependency. New `crates/shell` (Tauri 2): thin commands, one event channel, tray, window, updates. `crates/app` (egui) is deleted when the Tauri app reaches parity. |
| Updates | **Keep Velopack.** Same `packId DiscVault`, same `DiscVault.exe`, same feed (`releases/latest/download`). Add `--framework webview2`. The Tauri updater is not used. |
| Size | Exe about 7-10 MB, against 10.93 MB today. Setup.exe about 15-18 MB (17.4 MB today). New budget: exe ≤ 12 MB, Setup ≤ 20 MB. |
| Memory | The WebView2 process tree costs about 100-200 MB while the window is open (estimate). The window's webview is destroyed when the app goes to the tray, so the tray idles at about the engine's own 24 MiB. |
| First step | T1: the Tauri shell + shared UI file list + one upload through the engine, built and tested in CI next to the egui app. It doesn't ship yet. |

---

## 1. Monorepo layout

### 1.1 Folders

```
apps/
  web/                         Next.js site + API. The drive (packages/screens) is the site, at / and /drive/...
  desktop/
    Cargo.toml                 Rust workspace: vault-core, engine, shell (+ app until T2 is done)
    crates/
      vault-core/              unchanged: API client, pieces, manifests, webhooks, update check
      engine/                  NEW: the worker, store and platform code, with no UI (section 2)
      shell/                   NEW: the Tauri 2 app, bin "DiscVault" (section 2.4)
        tauri.conf.json
        capabilities/main.json
        icons/
        src/{main.rs, commands/*.rs, bridge.rs, window.rs, tray.rs, deeplink.rs, updates.rs}
      app/                     egui app: frozen (bug fixes only) and deleted at step T2.5
    ui/                        NEW: @discvault/desktop-ui, a Vite + React SPA (the desktop frontend)
      src/{main.tsx, TauriBackend.ts, nativeDrop.ts}
      e2e/                     Playwright over CDP against the built exe (section 6)
  cli/, discord-relay/         unchanged
packages/
  core/, discord-adapter/      unchanged
  ui/                          NEW: @discvault/ui, the design system (no data, no backend)
    src/tokens/                tokens.css (CSS variables, light + dark), tailwind-preset.ts, tokens.ts
    src/components/            Button, Menu, Dialog, Tree, FileList/Grid, Toast, ProgressBar, Icon...
    gallery/                   every component in light and dark (G2)
  screens/                     NEW: @discvault/screens, the drive's screens (built in T3.1)
    src/app/DriveApp.tsx       the whole drive as one client component; routes come in as a DriveNav
    src/shell/, src/views/     rail, top bar, folder view, Starred/Recent/Shared with me/Trash, first run
    src/dialogs/, src/parts/   Move, Upload a folder, Search everything (Ctrl+K), People, Invite...;
                               details and transfers panels
    gallery/                   a Vite page that renders every screen state with FakeBackend (tests, shots)
  drive/                       NEW: @discvault/drive
    src/backend.ts             the DriveBackend interface + capabilities
    src/types.ts               Account, DriveItem, Folder, Transfer, DriveEvent... (some generated from Rust)
    src/generated/             TS types generated from the engine's DTOs (step T1.3)
    src/web/WebBackend.ts      fetch against /api/v2/* with the session cookie
    src/fake/FakeBackend.ts    in-memory, scripted: tests, the gallery, screen work without Rust
    src/contract.test.ts       one test suite every backend must pass
```

Changes to `pnpm-workspace.yaml`: add `apps/desktop/ui` (today only `apps/*` and `packages/*` are listed).

### 1.2 Rules that keep the screens shareable

- **`packages/ui` is client-only React.** No `next/*` imports, no `fetch`, no `@tauri-apps/*`. Every module starts with `"use client"`, so Next can import it. Vite/Rollup prints a "module level directive" warning for this, which is harmless; silence it in `vite.config.ts` `onwarn`.
- **Screens reach data only through `useDrive()`** (a React context holding a `DriveBackend`). They navigate only through `useDriveNav()`, the drive's own router.
- **One router for both apps.** The drive is a single-page app inside the website too. Next serves it from one catch-all route, `apps/web/src/app/drive/[[...path]]/page.tsx`, which renders `<DriveApp backend={webBackend} nav={nextNav} />`. `nextNav` maps the drive's routes to `next/navigation`, so web URLs stay real and shareable. The desktop uses an in-memory router with history, which gives back/forward and the mouse's back/forward buttons. These pages stay Next pages: marketing, login, setup and join (`/join/[code]`, it holds a secret).
- **Styling.** The tokens are CSS variables in `packages/ui/src/tokens/tokens.css`. A Tailwind preset maps names to those variables. Both apps use the preset and add `../../packages/ui/src/**/*.{ts,tsx}` to Tailwind `content`. Fonts ship as woff2 inside `packages/ui`. There's no CDN: the desktop CSP blocks it, and the app must work offline.
- **Next consumes the packages from source** through `transpilePackages: ["@discvault/ui", "@discvault/drive"]` in `next.config.ts`. That avoids a build step in the packages and keeps CI and the laptop light.
- **The website's current look and pages stay until W1.** The drive lives at `/drive` behind a flag until it replaces `/`.

### 1.3 The platform adapter: `DriveBackend`

The same screens call HTTP on the web and Tauri commands on the desktop. Uploads run in the browser (through the server) on the web, and in the Rust engine on the desktop.

```ts
// packages/drive/src/backend.ts (sketch; names follow PLAN.md: drives, folders, trash)
export type AccountId = string;                    // Discord user id
export type Scope = { account: AccountId } | { all: true };
export type ItemRef = { account: AccountId; driveId: string; id: string };  // id: fileId or folderId

export interface Capabilities {
  localPaths: boolean;        // desktop: real paths (drop from Explorer, pickers, recreate trees on disk)
  background: boolean;        // transfers survive closing the window (tray)
  multiAccount: boolean;      // several sessions at once
  maxUploadBytes: number | null;   // web: 100 MiB through the server; desktop: null
  updates: boolean;           // the app updates itself (Settings > Updates)
  startWithWindows: boolean;
}

export type UploadSource =
  | { kind: "paths"; paths: string[] }            // desktop: files and folders, walked in Rust
  | { kind: "files"; files: File[]; relativePaths?: string[] };  // web: <input webkitdirectory> / drop entries

export interface DriveBackend {
  readonly kind: "web" | "desktop";
  readonly capabilities: Capabilities;

  // accounts
  accounts(): Promise<Account[]>;
  addAccount(): Promise<Account>;               // desktop: loopback OAuth; web: redirect to /api/auth/login
  signOut(account: AccountId): Promise<void>;

  // catalogue (cached + refreshed; "all" merges accounts, section 7)
  drives(scope: Scope): Promise<Drive[]>;
  list(scope: Scope, at: { driveId?: string; folderId?: string; view?: "recent" | "starred" | "trash" | "shared" }): Promise<Listing>;
  search(scope: Scope, q: SearchQuery): Promise<SearchHit[]>;
  details(item: ItemRef): Promise<ItemDetails>;

  // changes
  createFolder(parent: ItemRef | DriveRef, name: string): Promise<Folder>;
  rename(item: ItemRef, name: string): Promise<void>;
  move(items: ItemRef[], to: ItemRef | DriveRef): Promise<void>;
  star(items: ItemRef[], on: boolean): Promise<void>;
  trash(items: ItemRef[]): Promise<void>;
  restore(items: ItemRef[]): Promise<void>;
  emptyTrash(scope: Scope): Promise<void>;

  // sharing
  members(drive: DriveRef): Promise<Member[]>;  invites(drive: DriveRef): Promise<Invite[]>;
  makeInvite(drive: DriveRef, days: number | null): Promise<string>;  revokeInvite(...); removeMember(...); leave(...);
  previewInvite(code: string): Promise<JoinPreview>;  acceptInvite(account: AccountId, code: string): Promise<Drive>;

  // transfers
  upload(account: AccountId, to: DriveRef | ItemRef, source: UploadSource): Promise<BatchId>;
  download(items: ItemRef[], dest?: string): Promise<BatchId>;   // dest: desktop only
  pause(id: TransferId | BatchId): Promise<void>;  resume(...); cancel(...); retry(...);

  // native bits, present only when the capability says so
  pickFiles?(): Promise<string[] | null>;  pickFolders?(): Promise<string[] | null>;  pickSaveFolder?(): Promise<string | null>;
  onNativeDrop?(handler: (e: NativeDrop) => void): () => void;  // desktop: Explorer drops with paths

  // settings (one source of truth: settings.json on desktop, the server and localStorage on web)
  settings(): Promise<Settings>;  setSettings(patch: Partial<Settings>): Promise<void>;

  // push: transfers, catalogue changes, gate and status, updates
  subscribe(listener: (e: DriveEvent) => void): () => void;
}
```

- **`WebBackend`** (`packages/drive/src/web`) calls the existing routes with the cookie. It reads from `/api/v2/files`, `/api/v2/servers`, invites and members. It uploads through `/api/upload/chunk` and `/api/upload/finalize`, and later through `/api/v2/uploads/batch` (F2). It uses the new folders, trash and search routes (F1-F5) as they land. Its `subscribe` is local: browser upload progress, plus a refetch when the tab regains focus.
- **`TauriBackend`** (`apps/desktop/ui/src`) is one `invoke` per method and one `Channel` for `subscribe` (section 2.3). It lives in the desktop app, so `@tauri-apps/api` never enters the website bundle.
- **The session token never reaches JavaScript on the desktop.** Every request to DiscVault or Discord is made by the engine. The web keeps its httpOnly cookie.
- **`FakeBackend`** drives the component tests, the gallery and the screenshot tests. It also lets screen work happen in a normal browser without building Rust (section 6.4).

---

## 2. Rust side

### 2.1 What happens to each file in `crates/app`

| File | Lines | Fate |
|---|---|---|
| `worker.rs` | 3154 | **Survives**, moves to `crates/engine`, split by topic: `engine/src/{lib.rs, session.rs, catalogue.rs, uploads.rs, downloads.rs, deletes.rs, servers.rs, updates.rs, events.rs}`. Its tests go with it. |
| `store.rs` | 207 | **Survives** in `engine/src/store.rs`. `data_dir()` stays exactly as it is (`%APPDATA%\DiscVault`, `DISCVAULT_DATA_DIR`), so 0.1.x data is found (section 4.3). Per-account folders are added (section 7). |
| `platform.rs` | 237 | **Survives** in `engine/src/platform.rs`: Credential Manager (extended for several accounts), keep-awake, `device_name`, `single_instance` (section 3.3). `windows_animates` feeds the UI's reduced-motion default. |
| `model.rs` | 1052 | **Split.** The data types survive as engine DTOs with `Serialize`, in camelCase: `FileRow`, `TransferRow`, `TransferState`, `Gate`, `Step`, `Account`, `ServerTile`→`Drive`, `MemberRow`, `InviteRow`, `JoinPreview`, `Secret`, `AppUpdate`, `Status`, `Prefs`. The view state is deleted: `Page`, `Dialog`, search, selection, `Action`, `Kind` labels (moves to TS). |
| `tray.rs` | 127 | **Rewritten** on Tauri's tray (`shell/src/tray.rs`). Its `tooltip(active)` and the Open/Quit behaviour carry over. |
| `app.rs` | 511 | **Its logic moves to `shell`; the egui loop is deleted.** What moves: the daily update cadence, keep-awake on/off as transfers start and stop, the quit prompt while an upload runs, close to tray, the second-launch "show window". |
| `view.rs`, `widgets.rs`, `skin.rs`, `motion.rs`, `graphics.rs` | 4041 | **Deleted**, along with `tests/screens.rs` and `tests/snapshots/`. |
| `main.rs`, `build.rs` | | Replaced by `shell/src/main.rs` and Tauri's `build.rs` (`tauri_build::build()`; it also embeds the icon and version resource, so `winresource` goes). |
| `examples/e2e.rs`, `examples/limits.rs` | | **Kept**, moved to `crates/engine/examples/`. They no longer pull in eframe (section 2.2). |
| `assets/fonts/*` | | Move to `packages/ui` as woff2, if the chosen design keeps Barlow and IBM Plex Mono. |
| `assets/icon/*` | | `discvault.ico` and `discvault.png` feed `tauri icon`. `window-64.rgba` goes. |

Dependencies that leave: `eframe`, `wgpu`, `rfd`, `egui_kittest`, `egui_system_font_provider`, `tray-icon` (Tauri has its own) and `winresource`. Dependencies that stay: `vault-core`, `tokio`, `serde`, `velopack`, `windows-sys`, `open`.

### 2.2 First refactor: cut the worker loose from egui (before any Tauri code)

The worker touches egui in one place only. `Hands { ctx: egui::Context }` calls `ctx.request_repaint()` after each event (`worker.rs:330`). The examples pass `egui::Context::default()`.

1. Replace it with `Waker = Arc<dyn Fn() + Send + Sync>` (egui: `move || ctx.request_repaint()`; tests and examples: `|| {}`).
2. Move the code to `crates/engine`. `crates/app` keeps working on top of it, so 0.1.x can still ship fixes.
3. Add `#[derive(Serialize)]` and `#[serde(rename_all = "camelCase")]` to the DTOs. Generate their TS types into `packages/drive/src/generated/` with `ts-rs` **(unverified: crate choice; `tauri-specta` is an alternative that also types the commands, check its Tauri 2 status first)**. CI fails if the generated files differ from what's committed.

### 2.3 Commands, events, cancellation, queues

**Commands.** Today the window sends a `Cmd` and reads `Event`s. In Tauri, queries return values and changes return `Result`. State changes are still pushed as events. The engine gets an async API, and the shell's commands stay one-liners:

```rust
// crates/shell/src/commands/transfers.rs (sketch)
#[tauri::command]
async fn upload(engine: State<'_, Arc<Engine>>, account: AccountId, to: Target, paths: Vec<PathBuf>) -> Result<BatchId, CmdError> {
    engine.upload(&account, to, paths).await.map_err(CmdError::from)
}
#[tauri::command] async fn cancel(engine: State<'_, Arc<Engine>>, id: String) -> Result<(), CmdError> { ... }
#[tauri::command] async fn list(engine: State<'_, Arc<Engine>>, scope: Scope, at: At) -> Result<Listing, CmdError> { ... }
```

`CmdError` serialises to `{ code, message }`. The engine's user-facing sentences stay (they're good, and tested). The UI may swap in its own copy by `code`, so web and desktop say the same thing.

**Events.** Push events go through a Tauri `ipc::Channel` rather than global `emit`. The Tauri docs recommend channels for streaming, and a channel is ordered. At startup the frontend calls `subscribe(channel)`.
- `crates/shell/src/bridge.rs` holds the live channels and forwards the engine's events, a serde-tagged `DriveEvent` (`#[serde(tag = "event", content = "data")]`).
- The engine publishes on a `tokio::sync::broadcast`. A send error on a channel (window gone) drops that subscriber.

**Coalescing progress.** The engine sends a transfer row on every piece and byte change. The bridge keeps only the newest state per row and flushes at most every 100 ms (≤ 10 Hz). Starts, finishes, errors and catalogue changes go out at once. A 320-file folder upload therefore costs a handful of messages per second, not thousands.

**Folder batches.** A folder upload is one `TransferBatch` (label, file count, bytes, state, and how many are done or failed), plus per-file rows. The UI asks for a batch's rows with `transfer_items(batch, range)` when the group is expanded. They aren't streamed.

**Cancellation and pause.** `Control { pause, cancel, done }` (`worker.rs:207`) stays as it is: an atomic per running row, read by `UploadEngine::run` and `DownloadEngine::run`. A batch has its own `Control`. Cancelling a batch cancels the running files and drops the waiting ones. The rules from the 14 Dec review stay:
- claim the row before touching the job;
- Cancel during the finish removes what reached Discord;
- an epoch counter drops replies that arrive after a sign-out.

**Queue persistence.** What exists stays, in the same formats, because 0.2 must resume 0.1.x work:
- `transfers/<fileId>.json` (`UploadJob`, `vault-core::upload::saved_jobs`);
- `downloads.json` (`SavedDownload` with `owner`);
- `deletes.json` (`DeleteQueue`).

New, per account:
- `accounts/<userId>/queue.json` lists the batches: id, target drive and folder, root paths, the remaining entries or a walk cursor, and state.
- Files are prepared (hashed into an `UploadJob`) **lazily**, when their turn comes. Enqueueing 320 files is then instant, and a restart doesn't re-hash anything.
- A file that changed since it was queued (size or modified time) is prepared again. That rule already exists for single uploads.

**Runtime.** Today the engine builds its own 2-thread tokio runtime (`Worker::start`). In the shell, the engine takes a `tokio::runtime::Handle` and runs on Tauri's async runtime, or on its own runtime registered with `tauri::async_runtime::set` **(unverified: check the exact API)**.

**Keep-awake.** `SetThreadExecutionState` belongs to the calling thread. Today that is the egui thread. In the engine, a small dedicated `power` thread holds the state and takes on/off messages.

### 2.4 The shell crate (`crates/shell`)

- **`main.rs`**: `velopack::VelopackApp::build()...run();` stays the first line (section 4). After it: single instance (section 3.3), then `tauri::Builder` with the plugins `dialog`, and later `autostart`, `deep-link` and `opener`, plus the commands, the tray and the window.
- **Window**: one `main` webview window. It's created in code with `WebviewWindowBuilder` rather than in `tauri.conf.json`, so the shell controls:
  - `data_directory(store::data_dir().join("webview"))`, which keeps WebView2's cache with DiscVault's data rather than Tauri's default under `%LOCALAPPDATA%\<identifier>`. On the owner's PC that is the folder junctioned to `G:`.
  - its destruction and recreation for the tray (section 5).
- **`tauri.conf.json`**:
  - `identifier: "app.discvault.desktop"` (used by Tauri only; DiscVault's own data dir is unaffected);
  - `build.frontendDist: "../../ui/dist"` and `devUrl: "http://localhost:5173"`;
  - `bundle.active: false`, because Velopack packs;
  - a strict CSP: `default-src 'self'`, Tauri's IPC origins, `img-src 'self' data: blob:`, no remote scripts;
  - `build.removeUnusedCommands: true` (Tauri ≥ 2.4).
- **Capabilities** (`capabilities/main.json`): `core:default`, `dialog:allow-open` and `dialog:allow-save`, and the app's own commands. No `fs`, `shell` or `http` plugin: the webview can't read disk or reach the network by itself.
- **Bin names** (since the T2 cut-over): `crates/shell` is a library with two small bins. `DiscVault` (`src/main.rs`) is the released app, with 0.1.x's identity. `DiscVaultNext` (`src/next.rs`) is the same app as profile `next`, for trying a CI build next to an installed copy. The egui bin is `DiscVaultClassic` until `crates/app` is deleted, because two bins named `DiscVault` would overwrite each other in `target/release`. Only the shell's `DiscVault.exe` is released.

---

## 3. Windows specifics

### 3.1 WebView2

- **Availability.** Tauri's docs say WebView2 ships as part of Windows 10 (April 2018 release or later) and Windows 11, as the Evergreen runtime. It can be missing on stripped or LTSC images.
- **Installing it.** Tauri's own bootstrapper options (`downloadBootstrapper` 0 MB, `embedBootstrapper` ~1.8 MB, `offlineInstaller` ~127 MB, `fixedVersion` ~180 MB, `skip`) belong to Tauri's NSIS/MSI bundler, which we don't use. With Velopack, the equivalent is **`vpk pack --framework webview2`**. Velopack's docs say listed dependencies are downloaded and installed before the app installs. Velopack also checks them before applying an update and prompts the user if one is missing, which covers 0.1.x → 0.2 on a PC without WebView2.
- **Belt and braces.** If the webview can't be created at startup, the shell shows a native message box with the WebView2 download link instead of dying silently.
- **Not chosen.** A fixed runtime (~180 MB) breaks every size budget. Evergreen is updated by Windows.

### 3.2 Tray, close to tray, quit prompt, start with Windows

- **Tray.** Built with Tauri's `TrayIconBuilder` (Context7: `menu`, `show_menu_on_left_click(false)`, `on_menu_event`, `on_tray_icon_event`). The menu is Open DiscVault / Quit DiscVault, as today. A left click opens the window. The tooltip comes from `tray::tooltip(active)`.
- **Close to tray.** In `on_window_event`, `CloseRequested` checks `prefs.close_quits`:
  - Off: hide the window, and after 60 s hidden destroy it (section 5).
  - On, with an upload running: prevent the close and show the quit prompt, a dialog in the UI.

  When the window is destroyed, `RunEvent::ExitRequested` is prevented while the tray exists. Quit from the tray exits for real. The JS `onCloseRequested` exists too, but the decision stays in Rust, so it works when no webview is alive.
- **Start with Windows.** A new setting. It uses `tauri-plugin-autostart`, whose Windows backend writes, and on disable removes, the current user's `Run` value (Context7, plugin source). The value is the exe path plus `--hidden`, so DiscVault starts in the tray. Velopack keeps the running exe at `<install>\current\DiscVault.exe` across updates **(unverified: check the path on a real install)**. The Run value is removed in Velopack's uninstall hook.

### 3.3 Single instance and deep links

- **Today**: `platform::single_instance` uses a named mutex `Local\DiscVault.running{.profile}` plus an event `Local\DiscVault.show{.profile}`. It's per `DISCVAULT_PROFILE`, so a test profile runs next to the real one.
- **The plugin**: `tauri-plugin-single-instance` hands the second instance's argv and cwd to the first and exits before `Builder::run`. With its `deep-link` feature, it forwards URLs to the deep-link plugin. I couldn't confirm that its Windows identity can be set per profile **(unverified)**.
- **Recommendation: keep our own `single_instance`**, with the same names, so a 0.1.x and a 0.2 copy never run together. Add one thing: a named pipe `\\.\pipe\DiscVault.args{.profile}` through which the second launch passes its argv (a `discvault://` link). That's about 60 lines in `engine/src/platform.rs`, and it keeps the profile switch that E2-style checks need. Revisit if the plugin proves profile-aware.
- **Deep links** (`discvault://join/<code>`, and later `discvault://open/<drive>/<path>`):
  - Windows starts the app with the URL as its argument (Context7, deep-link plugin docs).
  - NSIS registers the scheme for Tauri apps, but Velopack's Setup won't. So the shell registers `HKCU\Software\Classes\discvault` itself. It does that in Velopack's after-install hook and again at each start, which repairs it after a move. It's removed in the before-uninstall hook.
  - The deep-link plugin's `register` and `register_all` do the same at runtime, so either the plugin or 30 lines of `windows-sys` registry code works.
  - The website's `/join/[code]` page gets an "Open in DiscVault" button.
  - Invite codes are secrets (D9). A code in argv is visible to other processes of the same user for a moment. That's acceptable; `Secret` keeps it out of logs.
- **As built (T5.2, `shell/src/links.rs`):**
  - Links: `discvault://join/<code>` opens the drive's Join dialog on that code, already looked up (joining still takes the Join button); `discvault://drive/<drive>[/<folder>/…][?file=<id>]` opens that drive or folder with the file selected, the same shape as the website's `/drive/…`. Anything else is ignored. Rust tests cover the parsing.
  - Registered under `HKCU\Software\Classes\discvault` (`"<exe>" "%1"`) at every start, so a moved, portable or preview exe takes the links over, and in Velopack's after-install hook; the before-uninstall hook removes it if it still opens that exe. A copy started with a `DISCVAULT_PROFILE` of its own (tests, live drivers) doesn't register: a clicked link would start the exe without that profile. CI's e2e asks for it with `DISCVAULT_REGISTER_LINKS=1` (test-hooks builds only).
  - Hand-over: instead of the named pipe, a launch with a link writes it to `link-inbox.txt` in the profile's data folder (a temporary file renamed over it) *before* asking for single-instance, so the copy that runs takes it when it is asked to show its window, or at its own start. A link older than two minutes is dropped. `platform::single_instance` is unchanged (the egui app uses it too).
  - The link waits in the shell until the drive is on screen: the page is told (`discvault-link`) and takes it once with `take_link`; before sign-in it keeps waiting. The website's `/join/<code>` has a quiet "Open in the DiscVault app" link.
- **Sign-in stays on the loopback redirect + PKCE** (`vault-core/src/browser.rs`, `apps/web/src/lib/desktop-auth.ts`). It works, it's RFC 8252, and the server needs no change. A custom scheme for the OAuth callback would be weaker: any app can register `discvault://`. "Add account" runs the same flow again. Discord must let the user pick a different Discord account in the browser. Check whether the authorize URL needs `prompt=consent` for the "Not you?" switch **(unverified)**.

### 3.4 Credential Manager (several accounts)

- **Today**: one generic credential, target `DiscVault/session` (or `DiscVault/session/<profile>`), user `DiscVault`, blob = the device session token, persisted on the local machine.
- **Proposal**:
  - Each account has its own credential.
  - The **existing** `DiscVault/session` target stays the first account's credential, unchanged and never moved, so an update can't lose the sign-in, and a 0.1.x copy would still find it.
  - New accounts get `DiscVault/account/<discordUserId>` (with a profile: `DiscVault/<profile>/account/<id>`). This avoids clashing with the `DiscVault/session/<profile>` names that are already in use.
  - `accounts.json` in the data dir lists the accounts and holds no secrets: user id, name, avatar, credential target, added at, last used.
  - On the first 0.2 start, the legacy token is read and `me` gives its user id. The entry `{ id, target: "DiscVault/session" }` is written to `accounts.json`.
  - Signing out removes that account's credential and folder.
- **As built (T4, `engine/src/accounts.rs`)**:
  - The 0.1.x account is adopted **in place**: its files stay in the data folder's root (`library-cache.json`, `transfers\`, `downloads.json`, `deletes.json`), where 0.1.x keeps them, so nothing is moved. Each account added since 0.2 has the same files in `accounts\<userId>\`. One worker per account, each with its own folder, so no file is shared between accounts.
  - Until the server confirms who the 0.1.x account is (its first `me`), it is listed as `0.1.x`; then its entry takes the real user id. Adoption runs at every launch and is idempotent: a legacy credential that no entry uses is adopted; one that was signed out is gone and isn't.
  - If the adopted 0.1.x sign-in had ended (the server refused it, so its credential is gone) before it was confirmed, the next sign-in takes its place: its credential `DiscVault/session` and the data folder's root, as 0.1.x did. When that account is listed already, the stand-in entry just goes.
  - The active account moves off a signed-out one when another is signed in, and a sign-in made while the active account is signed out becomes the active one.
  - `accounts.json` is written whole (a temporary file renamed over it); the list before each save is kept as `accounts.json.bak`. A list that can't be read (another program holds it, after five tries) is never saved over: that run uses the backup, and nothing is saved. A damaged list is kept as `accounts.json.broken-<time>` and the list starts again from the backup. In both cases nothing is swept that run, and the sweep only ever removes a folder under `accounts\` that no entry owns and whose account's credential is gone too.
  - Only "Windows has no such credential" (`ERROR_NOT_FOUND`) counts as signed out. Any other failed read of Credential Manager is "can't tell": nothing is replaced, swept or switched away from on it, and a worker that can't read its sign-in keeps its unfinished uploads and delete list.
  - A list restored from its backup (or started afresh) gets back every account added since: each `DiscVault/account/<id>` credential (`CredEnumerateW`) that no entry uses brings its entry back, with its usual folder.
  - Files are written whole: a temporary file, flushed to disk (`sync_all`), then renamed over the old one, tried five times 100 ms apart while another program has the old one open.
  - A profile without a data folder of its own keeps its 0.1.x sign-in's files in `profiles\p\`, never in the real account's root. An empty or blank `DISCVAULT_DATA_DIR` counts as unset.
  - With `DISCVAULT_PROFILE=p`, the credentials are `DiscVault/session/p` and `DiscVault/p/account/<id>`. `accounts.json` and `accounts\` sit in `profiles\p\` of the shared data folder, or straight in the data folder when `DISCVAULT_DATA_DIR` gives the profile its own (the Tauri preview's `next`: `%APPDATA%\DiscVault\profiles\next\accounts.json`, its existing `DiscVault/session/next` sign-in adopted in place).
  - Credential Manager is behind the `CredentialStore` trait (`platform.rs`); tests use `MemoryCredentials`.
  - `migratedFrom: "0.1.x"` is written to `accounts.json`, not `settings.json`.

### 3.5 Drag and drop from Explorer, pickers

- **Full paths, folders included: confirmed.**
  - Tauri's `DragDropEvent::Drop { paths: Vec<PathBuf>, position }` comes from the OS drop data.
  - Tauri's own handler loops over the dropped paths and calls `allow_file` when `path.is_file()` and `allow_directory(path, true)` otherwise. So dropped folders arrive as directory paths.
  - The JS side gets `{ type: 'drop', paths: string[] }` through `getCurrentWebview().onDragDropEvent` (also on `getCurrentWindow()`).
  - The shell walks the folders in Rust (`std::fs::read_dir`, recursive, links not followed). It builds the tree confirmation that PLAN.md asks for: tree, file count, total size.
- **The catch on Windows (Tauri docs):** while `dragDropEnabled` is true (it must be, for paths), Tauri replaces WebView2's drop handler, and **HTML5 drag and drop inside the page doesn't work**. Dragging files onto folders, reordering and the like must use a pointer-event library (for example dnd-kit, which doesn't use the HTML5 DnD API), not native `draggable`. The shared `DropZone` takes Explorer drops from `backend.onNativeDrop` on desktop, and from DOM `drop` with `webkitGetAsEntry()` on web.
- **Pickers**: `@tauri-apps/plugin-dialog`'s `open({ multiple: true })` for files, `open({ directory: true, multiple: true })` for folders, and `save()` / folder pick for download targets. These are native dialogs that return full paths. They replace `rfd`.

---

## 4. Updates

### 4.1 Recommendation: keep Velopack

| | Velopack (keep) | Tauri updater plugin |
|---|---|---|
| Existing installs | Already polling `releases/latest/download/releases.win.json`. 0.2 arrives as a normal update. | Can't reach them. A bridge 0.1.x release would be needed that downloads and runs an NSIS installer. |
| Install location | Stays wherever the user installed it (`D:\Apps\DiscVault` on the owner's PC). | NSIS installs to its own per-user folder. Migrating means a reinstall and moving data. |
| Mechanism | `UpdateManager` + `HttpSource`, with the 0.1.4 time limits (`UPDATE_REQUEST_LIMIT`, check 45 s, stall 90 s), `wait_exit_then_apply_updates`. | Downloads the NSIS or MSI installer, verifies a minisign signature (`pubkey`), runs it with `/P` or `/S` and `/UPDATE`, then exits (Context7, plugin source). It needs the Tauri bundler and a signing key pair. |
| Deltas | Yes: 0.1.3's delta is 2.7 MB against a 9.9 MB full package. | Full installer each time. |
| CI | `release.yml` works today (pack, upload, latest-feed check). | A new pipeline and new secrets. |

**Choice: Velopack.** The Tauri updater would only win if the app also went to macOS or Linux and we wanted Tauri's bundles there. Velopack covers those too.

### 4.2 How Velopack and Tauri fit together

- **`main.rs`**: `VelopackApp::build()` stays first, before Tauri. It adds the fast hooks: after install, register `discvault://`; before uninstall, remove the scheme and the `Run` value. Those names are confirmed in the Velopack Python and C++ references; check the Rust crate's names **(unverified)**.
- **The update code moves from `worker.rs` to `engine/src/updates.rs` unchanged.** The UI only shows `AppUpdate` states and calls `check_for_updates` and `restart_to_update`.
- **Building**: `pnpm --filter @discvault/desktop-ui build`, then plain `cargo build --release -p discvault-shell`. No Tauri CLI: the shell's default feature `custom-protocol` turns on Tauri's production asset protocol, which the CLI would otherwise add (confirmed in T1.4, section 10). Tauri embeds the frontend in the exe, and WebView2's loader is linked statically, so `publish/` still holds one file, `DiscVault.exe` (confirmed with `dumpbin /dependents`).
- **`release.yml` changes**:
  - `--framework webview2` is added;
  - Node and pnpm setup come before the build;
  - the size step points at the new exe.

  `--packId DiscVault`, `--mainExe DiscVault.exe`, the icon, `--shortcuts StartMenuRoot`, the tag scheme `desktop-vX.Y.Z`, the delta download and the latest-feed check are unchanged.

### 4.3 Migrating 0.1.x (egui) → 0.2 (Tauri)

What must not change, and why:

| Thing | Value | Why |
|---|---|---|
| Velopack `packId` | `DiscVault` | Installed copies only update within the same id |
| Main exe | `DiscVault.exe` | `--mainExe`, the Start menu shortcut, the Run value |
| Feed | `https://github.com/Sayandeep1013/DiscVault/releases/latest/download` | Hard-coded in 0.1.x (`UPDATE_FEED`) |
| Data dir | `%APPDATA%\DiscVault` (`store::data_dir`) | Settings, library cache, `transfers/`, `downloads.json`, `deletes.json` |
| Credential target | `DiscVault/session` | Stays signed in (section 3.4) |
| Single-instance names | `Local\DiscVault.running`, `Local\DiscVault.show` | A portable 0.1.x copy and 0.2 never run together |
| `settings.json` | `Prefs` with `#[serde(default)]`; nothing uses `deny_unknown_fields` | 0.2 reads 0.1.x files; `skin` and `reduce_motion` are read and then superseded by UI prefs |

The first 0.2 start does a one-time migration:
1. Create `accounts.json` from the legacy credential.
2. Move the root `library-cache.json` and `deletes.json` into `accounts/<id>/`. Leave `transfers/` and `downloads.json` where they are: both already record `owner`.
3. Write `migratedFrom: "0.1.x"` into `settings.json`.

The migration is idempotent, and it never deletes the legacy credential.

**No downgrade.** Velopack doesn't roll back. A bad 0.2.0 is fixed forward with 0.2.1. The egui code stays reachable at the `desktop-v0.1.4` tag in case a 0.1.5 is ever needed before 0.2 ships.

**Rehearsal in CI** (step T2.4): the `migration` job in `desktop.yml`, on every desktop run:
1. Download the released 0.1.4 `DiscVault-win-Setup.exe` and install it with `--silent` (Setup's flag, from Velopack's CLI reference).
2. Seed a `DiscVault/session` credential (generic, UTF-8 blob, as `platform.rs` writes it) and `%APPDATA%\DiscVault\settings.json`.
3. `vpk pack` this build as `0.2.0-ci.<run>` with `release.yml`'s arguments (`--framework webview2`).
4. Apply it with the installed `Update.exe apply --silent --norestart --package <full.nupkg>`. That is the same step an update from the feed ends in, without a test-only feed setting in the exe.
5. Run `current\DiscVault.exe --self-check <file>`. It writes what this copy would load and exits before any window: version, edition, data folder, whether settings and a sign-in were found. Then assert:
   - `current\DiscVault.exe` is this build;
   - the edition is `release` and the data folder is `%APPDATA%\DiscVault`;
   - the settings and the `DiscVault/session` sign-in are read;
   - the Start menu shortcut is still there.

An unfinished upload carried across is not checked yet: the engine reads `transfers/` the same way in both, and T4.1's account migration extends this job anyway.

---

## 5. Size and performance

### 5.1 Measured today (0.1.x)

- Exe: 10.93 MB (budget 15 MB).
- Release assets, 0.1.3: full nupkg 9.87 MB; Setup.exe 17.44 MB, so Velopack's Setup costs about 7.6 MB on top; delta 2.75 MB.
- Memory (`evidence/2026-12-15-live-checks.md`): idle 163 MiB with the window, almost all of it the AMD graphics driver. The engine alone (`limits` driver) idles at 24 MiB and peaks at 61 MiB during a 1 GiB download. Upload CPU is about 4% of one core.

### 5.2 Expected with Tauri (estimates, to be measured in T1.5)

| | Estimate | Reasoning |
|---|---|---|
| Exe | **7-10 MB** | Drops wgpu with dx12, vulkan and naga, egui, accesskit and fonts. Adds wry, tao, webview2-com and muda. reqwest, tokio, velopack and serde stay. The frontend is embedded compressed: React + the UI is about 200-400 KB of JS/CSS, plus about 300-500 KB of woff2 fonts. The profile already uses `lto`, `codegen-units = 1`, `strip` and `panic = "abort"`, as Tauri's size guide recommends. `removeUnusedCommands` trims more. |
| Setup.exe | **15-18 MB** | Exe + 7.6 MB of Velopack. `--framework webview2` downloads WebView2 only when it's missing (Velopack docs). |
| Memory, window open, idle | **100-200 MB across the process tree** | WebView2 runs browser, GPU, renderer and utility processes. DiscVault.exe itself is about 30-40 MB. |
| Memory, in the tray | **≈ 25-40 MB** | The webview is destroyed after 60 s hidden, which ends its processes; the engine alone is 24 MiB. While hidden but not yet destroyed, a low memory target is set on WebView2: wry has `set_memory_usage_level` since 0.35; how Tauri exposes it is **(unverified)**. |
| Idle CPU | 0% | Nothing animates when idle. The UI must not run timers or polling while idle: transfers push events and the catalogue refreshes on focus. WebView2 draws with Direct3D 11 in its own GPU process, so the AMD Direct3D 12 idle spin seen with wgpu shouldn't apply. Measure it on the owner's AMD laptop anyway. |
| Transfer CPU | ≤ 15% of one core | Unchanged engine. Progress capped at 10 Hz across IPC. |

### 5.3 Proposed budgets (replacing section 9 of `docs/desktop/PLAN.md` for 0.2)

| Budget | Limit | Where checked |
|---|---|---|
| `DiscVault.exe` | ≤ 12 MB (fail CI) | `desktop.yml` and `release.yml` size steps |
| Setup.exe | ≤ 20 MB | `release.yml` |
| Desktop UI bundle (`apps/desktop/ui/dist`, JS + CSS, before compression) | ≤ 1.5 MB, fonts ≤ 600 KB | `desktop.yml` |
| Memory, window open, idle 30 s, whole tree, **private working set** | ≤ 220 MB | `desktop.yml` `measure`, then the owner's PC (`measure-idle.ps1`) |
| Memory, tray, 2 min after close, whole tree, private working set | ≤ 60 MB | same |
| Memory, 1 GiB upload, DiscVault.exe | ≤ 150 MB (unchanged) | e2e or limits driver |
| CPU idle, 30 s: window open / hidden (before the destroy) / tray | ≤ 0.5% / ≤ 0.3% / ≤ 0.1% | same |
| First window to file list, warm | ≤ 1.0 s | Playwright CDP timing on `windows-latest` (trend only) |

**Measured in T1.5 on `windows-latest`** (`evidence/2026-12-16-t15-measurements.md`):
- Exe 8.99 MB. Bundle 326 KB, plus 410 KB of fonts.
- Window open, idle: 64.8 MiB private working set for the whole tree. Summed working sets read 326 MiB, because each of WebView2's seven processes counts the shared Chromium pages again. Memory budgets are read as the private working set.
- Tray: 18.9 MiB, one process.
- Idle CPU: 0 % in the tray. 0.21-0.36 % with the window open (two runs), all of it from WebView2's browser and renderer processes. Our process and the page are at 0 %; no requests, no running animations.
- Verdict: **go for T2**.
- Budgets changed on 16 Dec 2026 (decided with the coordinator):
  - Idle CPU is ≤ 0.5 % with the window open, ≤ 0.3 % hidden, and ≤ 0.1 % in the tray. The CI VM has no GPU, so WebView2 renders in software, and our exe is at 0 % in every state. All of it is WebView2's browser and renderer processes, and the app can't remove it.
  - Memory is measured as the private working set. Summed working sets are recorded for reference only.
- Next: re-measure on the owner's AMD laptop during the preview run (`apps/desktop/ui/e2e/measure-idle.ps1`).

---

## 6. Testing and CI

### 6.1 What replaces what

| Today | 0.2 |
|---|---|
| egui snapshot tests (`crates/app/tests/screens.rs`, `egui_kittest`) | **Component tests**: Vitest + Testing Library on `packages/ui` with `FakeBackend`, covering every screen state (empty, loading, error, 320-file tree, multi-account, offline). **Screenshot tests**: Playwright `toHaveScreenshot` on the `packages/ui/gallery` page (FakeBackend, fonts bundled), light and dark, on `ubuntu-latest` for stable pixels. Pictures are reviewed as artifacts, as now. |
| `model.rs` and `worker.rs` unit tests, wiremock | Moved with the code to `crates/engine`, unchanged. |
| (none) | **Contract tests**: `packages/drive/src/contract.test.ts` runs the same suite against `FakeBackend`, `WebBackend` (fetch stubbed with recorded `/api/v2` replies) and `TauriBackend` (`mockIPC` from `@tauri-apps/api/mocks`, Context7). That keeps the three in step. |
| `e2e` and `limits` drivers (headless engine vs the real server) | **Kept**, in `crates/engine/examples`. Still built as artifacts. Still the live check (E1-style) for uploads, downloads, deletes, cancel and sign-out, plus the T3 series-tree run. |
| (none) | **Desktop UI end-to-end**: Playwright drives the **real built exe** over CDP (section 6.2). |

### 6.2 Playwright against the Tauri app

- Playwright's WebView2 guide (Context7) does this:
  1. Start the app with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>` and `WEBVIEW2_USER_DATA_FOLDER=<temp>`.
  2. `chromium.connectOverCDP("http://127.0.0.1:<port>")`, then use `contexts()[0].pages()[0]`.
  3. Kill the process tree with `taskkill /T /F`.

  Whether the env var mixes cleanly with wry's own `additionalBrowserArgs` default (`--disable-features=msWebOOUI,...`) is **(unverified)**. The fallback is the official route: `tauri-driver` + `msedgedriver` (WebDriver; Tauri's CI example runs it on `windows-latest`).
- The app runs against a **fake server**. `apps/desktop/ui/e2e/fake-server.ts` is a small Node server that answers the `/api/v2` routes and the Discord webhook calls, built from the wiremock fixtures. It's reached through test-only switches compiled in with a `test-hooks` cargo feature, never in release:
  - `DISCVAULT_SERVER` (`ApiClient::with_base`);
  - `DISCVAULT_DISCORD_API` (`discord_api`);
  - `DISCVAULT_TEST_SESSION`.

  Together with `DISCVAULT_DATA_DIR` and `DISCVAULT_PROFILE=ci`, this touches nothing real.
- Native drops and native pickers can't be driven over CDP. Tests call a test-hook command (`__test_upload_paths`) that enters the same engine path. The native parts are checked by hand once per release (as A5 today), on the installed build, with the agent-desktop skill.
- Scenarios:
  - signed-out gate → signed in;
  - the list shows the fixtures;
  - upload of a file and of a folder tree, with progress → done;
  - cancel cleans up;
  - download;
  - trash → restore;
  - Ctrl+K finds a setting;
  - account switch;
  - close to tray and reopen (window destroyed and recreated, state intact).

### 6.3 CI jobs

- **`ci.yml`** (ubuntu, existing): add `packages/ui` and `packages/drive` tests and the gallery screenshot test; the web build already type-checks.
- **`desktop.yml`** (`windows-latest`), with path filters extended to `apps/desktop/**`, `packages/ui/**` and `packages/drive/**`:
  1. `rust`: fmt, clippy `-D warnings`, `cargo test --workspace`. Tauri needs no extra system packages on Windows.
  2. `ui`: pnpm install, typecheck, desktop-ui build, bundle-size check, `generated/` types up to date.
  3. `build` (needs 1 and 2):
     - `tauri build --no-bundle`;
     - the exe size budget;
     - artifacts: `DiscVault-windows-x64` (the exe), `e2e-driver`, `limits-driver`.
  4. `e2e-ui` (needs 3): Playwright over CDP against the exe with the fake server. Traces and screenshots are uploaded on failure.
  5. `migration` (release PRs and `workflow_dispatch`): section 4.3.
- **`release.yml`**: as now, plus Node, `--framework webview2` and the new size step.

### 6.4 The owner's laptop

Nothing in this plan needs a local build. Checks run in GitHub Actions, and the owner's PC only runs the **installed** app for the looks and the live checks.

For screen work, the light route is the gallery or desktop UI in a browser with `FakeBackend`: one Vite dev server, no Rust compile, no Tauri. Even that runs only if the owner asks for it. Single-package tests use `--maxWorkers=2`.

---

## 7. Multi-account in the engine

**Shape.** `Engine` holds what is shared:
- the `ApiClient`;
- the update manager;
- settings;
- the global transfer limits;
- a `HashMap<AccountId, Arc<AccountCtx>>`.

`AccountCtx` is today's `State` cut per account:
- session, user id, username;
- vaults, servers (drives), library;
- uploads, downloads, deletes;
- `running` (`Control`s);
- `epoch`;
- its own `WebhookClient` (Discord's rate limits are per webhook, and each account posts through its own vault webhooks).

**Storage.**

```
%APPDATA%\DiscVault\
  settings.json          shared (app + UI prefs)
  accounts.json          the account list, no secrets
  downloads.json         unchanged; each entry has owner
  transfers\             unchanged; each UploadJob has owner
  accounts\<userId>\library-cache.json, deletes.json, queue.json, recents.json
  webview\               WebView2 data
```

**Sessions.** All signed-in accounts are live at once. Each one starts at launch from its credential. A session the server ends signs out **that** account only. The existing "sign-in ended" handling (stop its transfers, bump its epoch) becomes per account.

**Queues and limits.**
- Each account has its own queue, as PLAN.md asks.
- A global scheduler caps the files moving at once (the Settings value "parallel uploads", default 2) and takes from the accounts round-robin, so one account's 320-file folder can't starve another account's single file.
- `pieces_at_once` (1-3) stays per file.
- A speed limit (PLAN.md) is one token bucket shared by all transfers.
- Keep-awake is on while any account has work.

**The "All accounts" catalogue.**
- `list({ all: true }, at)` and `search({ all: true }, q)` merge the accounts' cached catalogues in the engine, with no extra network calls.
- Items are keyed `(driveId, itemId)`. A shared drive that two of your accounts can see appears once, with `viaAccounts: [a, b]`. Actions use the account with the most rights (`canEdit`), and the details panel says which.
- Each row carries `account` so the UI can tag it with an avatar.
- Search runs on the cached catalogues: a lower-cased name/path index rebuilt when a catalogue changes. It's instant and works offline. The server's search API (F5) is used for drives too large to cache, later.

**"Open as…"** (PLAN.md, testing sharing): the UI sets the scope to `{ account: other }` for one drive view. The engine needs nothing more, because every call already names its account.

**As built (T4):** `accounts::Engine` takes `AccountAsk::OpenAs { account, drive }` or `OpenLink { url }` with `discvault://open?account=<id or name>&drive=<id>` and answers `AccountsEvent::OpenDrive` without switching accounts. `accounts::link_from_args` reads such a link from argv, or `--open-as <account> --drive <drive>`; the shell registers the scheme later (T5.2). The live two-account check is `e2e <file> <folder> --accounts` (sign in rein1013 and saiyaan1013 when asked): one uploads to a shared drive, the other opens it from a link, downloads while the window switches away, and checks the bytes; then one signs out and the other must still work.

**Web.** `capabilities.multiAccount = false`: one cookie session. The switcher shows the one account and a pointer to the desktop app.

---

## 8. Migration plan

Sizes: **S** ≈ one PR under 300 changed lines; **M** ≈ one PR of 300-900 lines; **L** ≈ two or three PRs. IDs extend PLAN.md's (T1 becomes T1.1-T1.5, and so on). Each item is merged once CI is green and its check has passed, then recorded in `docs/redesign/LOG.md`.

### Phase T1: the thin vertical slice (do this first)

| # | Work | Size | Check |
|---|---|---|---|
| T1.1 | Cut `worker.rs` loose from egui (`Waker`). The examples stop importing `eframe`. | S | CI green; egui app behaves the same (snapshot tests unchanged); `e2e.exe` and `limits.exe` build. |
| T1.2 | Create `crates/engine` and move `worker.rs` (split by topic), `store.rs`, `platform.rs` and the DTOs into it. `crates/app` depends on it. | M | `cargo test --workspace` green with the same test count; exe size within ±0.3 MB; the e2e driver passes one live run (a single exe run, not a build). |
| T1.3 | DTO serde (camelCase) + generated TS types in `packages/drive`; `DriveBackend` interface, `FakeBackend`, contract tests. `packages/ui` scaffold: tokens.css, Tailwind preset, Button, List row, ProgressBar, the `FileTable` screen, Vitest + Testing Library. Jobs added to `ci.yml`. Overlaps G2: the tokens come from the chosen mockup. | M | CI runs the ui and drive tests; "generated types up to date" check passes. |
| T1.4 | `crates/shell` (bin `DiscVaultNext`) + `apps/desktop/ui`:<br>• window and `subscribe` channel;<br>• commands `start`, `sign_in`, `list`, `upload(paths)` and `cancel`;<br>• `TauriBackend`;<br>• `FileTable` + `TransfersPanel` from `packages/ui`;<br>• Explorer drop through `onDragDropEvent`. | M | `desktop.yml` builds it as the artifact `DiscVaultNext-preview`. An `e2e-ui` smoke test (Playwright CDP, fake server) checks that the list shows the fixtures, that a dropped-path upload (test hook) shows progress, then done, and that cancel removes the row. |
| T1.5 | Measurement gate: exe size, bundle size, idle memory (open, hidden, tray-destroyed) and idle CPU on `windows-latest`. Then the owner runs the preview exe once on their PC; that is a download, not a build. Drop one file and one folder from Explorer; record the paths seen. | S | Numbers recorded in `docs/redesign/evidence/`. **Go/no-go** against section 5.3: if memory or CPU fail, decide before T2 (the tray destroy, the memory target). |

### Phase T2: parity with 0.1.x, then the switch

**Scope change (16 Dec 2026, owner):** DiscVault has no outside users, only the owner and two friends. So there is no long side-by-side period: once T1.5 says go, the Tauri app replaces `crates/app` quickly. Parity with 0.1.x matters less than getting the new drive screens in, so T2.1-T2.3 cover what the three of them use, not every 0.1.4 corner. What still holds:
- **The update path for the three installed copies.** Velopack, the same `packId DiscVault`, `DiscVault.exe`, and the same feed (section 4.3). `D:\Apps\DiscVault`-style installs update themselves to 0.2.
- **Staying signed in.** It costs nothing extra: the 0.2 exe runs the same engine code (`platform::read_session`) against the same `DiscVault/session` target and `%APPDATA%\DiscVault`. The one trap is the preview's profile. `crates/shell/src/profile.rs` defaults to profile `next`, with its own credential `DiscVault/session/next` and folder `profiles\next`. T2.5 must drop that default when the bin becomes `DiscVault`, or every copy would sign in again. The `migration` job's credential check (T2.4) catches it. If it ever came to a choice, signing in once after the update is acceptable to the owner.
- **The preview stays separate until 0.2 replaces 0.1.4.** It keeps profile `next` and never touches the owner's working install.

**Cut-over done (16 Dec, PR "T2 cut-over"):** T2.4 and the release half of T2.5 are in, with the update parts of T2.3.
- `DiscVault.exe` is the Tauri app, and the `next` profile applies only to `DiscVaultNext.exe`.
- Velopack's start hook runs first; the shell checks for updates at most once a day and offers Restart to update.
- Keep-awake runs while transfers move.
- `release.yml` packs the shell under `packId DiscVault` with `--framework webview2`, and the `migration` job is green.
- Still to do in T2.5: delete `crates/app`. Until then it builds as `DiscVaultClassic.exe` and is not released.

**Next T2 step: the engine's catalogue commands.** After them the desktop app renders `@discvault/screens` `DriveApp` instead of its preview page (the website restyle lands there too). `TauriBackend` answers each of these with 501 today.
- **Already in the engine, still to expose as shell commands:**
  - `download` → `Cmd::Download`;
  - `deleteForever` → `Cmd::Delete`;
  - `rename` and `move` of files → `Cmd::EditFile`;
  - sharing → `Cmd::Members`, `RemoveMember`, `Leave`, `Invites`, `MakeInvite`, `RevokeInvite`, `PreviewInvite`, `AcceptInvite`, `RenameServer`;
  - `signOut` → `Cmd::SignOut`.
- **New in the engine, against the server's v2 API (`apps/web/src/app/api/v2`):**
  - folders as rows: `folders`, `createFolder`, rename and move of folders;
  - `star` (`/stars`);
  - `trash`, `restore` and `emptyTrash` (`/trash`, `/trash/restore`), with Trash and Starred listings;
  - Recent;
  - ISO `addedAt` on `FileRow` (it is a formatted string today).
- **From the other helpers:** folder upload and download (`folders.rs`) and accounts (`accounts.rs`).
- **From the screens:** a native-drop hook, `backend.onNativeDrop?`, because Tauri turns off HTML5 drop; and path pickers in place of `<input type=file>`.

| # | Work | Size | Check |
|---|---|---|---|
| T2.1 | Gate and onboarding: sign-in, Pick the channel, sign-out; the shared `Onboarding` screen. | M | Component tests for every `Gate`/`Step`; e2e-ui sign-in with the fake server. |
| T2.2 | Downloads (save dialog / default folder, resume from `downloads.json`), delete queue (later Trash), shared-drive screens: members, invites, join, rename, leave. | M | Component tests; e2e-ui download and resume after restart; contract tests. |
| T2.3 | Tray, close to tray (with the destroy), quit prompt, single instance + args pipe, keep-awake thread, Settings and Updates screen (engine `updates.rs`). | M | e2e-ui close → reopen; the args pipe tested in Rust; `powercfg /requests` during an upload in the e2e-ui job. |
| T2.4 | `release.yml` on Tauri (`--framework webview2`, new size budget) + the `migration` job (section 4.3). | M | Migration job green: 0.1.4 → 0.2.0-pre, still signed in, unfinished upload listed. |
| T2.5 | Delete `crates/app` (view, widgets, skin, motion, graphics, tests/screens, snapshots, fonts); rename the bin to `DiscVault`; drop the preview's default profile `next` (`profile.rs`); drop egui, wgpu and rfd. | S | `cargo tree` has no `eframe` or `wgpu`; CI green; size step reports the new exe; the release exe reads `DiscVault/session` (migration job). |
| T2.6 | Release 0.2.0 once T2.1-T2.5 and a parity checklist (everything 0.1.4 does) pass. No separate beta channel: the migration job is the rehearsal. The owner's `D:\Apps\DiscVault` updates itself. | S | The installed copy updates by itself; stays signed in; the e2e driver live run passes; the owner looks (V2). |

### Phase T3-T5: the drive features (need the server items F1-F5)

| # | Work | Size | Check |
|---|---|---|---|
| T3.1 | Folder tree, breadcrumbs, list/grid, sort; folders as rows (F1). Both backends. | L | Component + contract tests; e2e-ui. |
| T3.2 | Whole-folder upload: walk in Rust, tree confirmation, lazy prepare, `queue.json` batches, batch API (F2); web uses `webkitdirectory`. | L | The live driver uploads and downloads the 5-layer series (320 files); every SHA-256 matches (PLAN.md T3). |
| T3.3 | Folder download recreating the tree; duplicate check (same SHA-256: Skip / Keep both / Replace). | M | Same live run. |
| T3.4 | Internal drag and drop (move into a folder) with pointer events, working while Explorer drops stay on. | S | e2e-ui drag test on the real exe. |
| T4.1 | Multi-account engine (section 7): `accounts.json`, per-account contexts and folders, credential targets, the one-time 0.1.x migration. | L | Engine tests; migration job extended; live: rein1013 and saiyaan1013 signed in together (PLAN.md T4). |
| T4.2 | Switcher, All accounts, Open as…, per-account queues in the UI. | M | Component tests; e2e-ui with two fake accounts. |
| T5.1 | Settings screen (searchable registry), Start with Windows, speed limit; Ctrl+K palette over files, folders, settings and actions. | M | Every setting found by a word in its label (component test that loops over the registry). |
| T5.2 | `discvault://join/<code>`: registry in the Velopack hooks + at start, args pipe, website button. | S | e2e-ui: second launch with a link opens Join in the first window. |
| W1 | Website `/drive` with `WebBackend`, behind a flag, then made the default. | L | Web vitest + build; Playwright on the deployed site; live on discvault.onrender.com. |

### Risks

1. **Drag and drop on Windows (high).** Explorer drops with full paths require Tauri's drop handler, which turns off HTML5 DnD inside the page. Internal drag (move to folder) must avoid the HTML5 API, and the shared drop zone has two sources (native paths on desktop, `File` objects on web). Mitigation: build the drop path in T1.4 and the internal drag in T3.4 early, on the real exe, in e2e-ui.
2. **Memory and idle CPU of WebView2 (high).** E3 was already over budget with egui. WebView2 adds processes. Mitigation: destroy the webview in the tray, keep the UI idle-quiet (no timers), and make the T1.5 gate a real go/no-go. On AMD, WebView2's own GPU process replaces our wgpu, so new quirks are possible; measure on the owner's laptop in T1.5.
3. **The 0.1.x → 0.2 update (high, one shot).** There's no downgrade. A mistake in `packId`, exe name, data dir or credential target strands users or signs them out. Mitigation:
   - the "must not change" table (section 4.3);
   - the `migration` CI job on every release PR;
   - legacy credentials are never moved or deleted;
   - `--framework webview2` for PCs without the runtime.
4. Smaller risks:
   - **Two UIs in the tree.** Now short: the owner's scope change (16 Dec) drops the side-by-side period. Freeze egui to fixes only.
   - **Next + Vite sharing one package** (`"use client"`, `transpilePackages`, Tailwind content paths). Prove it in T1.3 with one component used by both.
   - **Folder trees can be huge** (thousands of files). Lazy prepare, batch rows, the 10 Hz cap.
   - **Discord account switching for "Add account"** in the browser flow. Test in T4.1.

---

## 9. Security notes

- **The webview has no `fs`, `shell` or `http` capability.** The engine does every request and holds every token. A UI bug can't read arbitrary files or leak a session; the only paths it learns are ones the user dropped or picked.
- **CSP is `default-src 'self'`**; no remote content or CDN.
- **Links open in the system browser** through the engine's `open_in_browser` (allowlist: `discvault.onrender.com`, `discord.com`, `github.com/Sayandeep1013/DiscVault`).
- **Test hooks** (`DISCVAULT_SERVER`, `DISCVAULT_TEST_SESSION`, `__test_upload_paths`) exist only with the `test-hooks` feature. The release job builds without it and fails if the strings appear in the exe.

---

## 10. Confirmed vs not confirmed

Confirmed in the docs (Context7, 16 Dec 2026):
- Tauri 2 `DragDropEvent::Drop { paths: Vec<PathBuf> }`; directories are included (Tauri's handler grants `allow_directory` for non-file paths).
- `dragDropEnabled` must be off for HTML5 DnD on Windows.
- `ipc::Channel` is the recommended way to stream.
- Tray builder API.
- Dialog `open({ directory, multiple })`.
- WebView2 ships with Windows 10 (April 2018+) and 11; Tauri's install modes and their sizes.
- `--no-bundle`.
- `removeUnusedCommands` (Tauri ≥ 2.4).
- Webview `dataDirectory` / `data_directory`.
- Single-instance argv hand-off and its deep-link forwarding.
- On Windows a deep link arrives as a CLI argument.
- Autostart uses the current user's `Run` value.
- The Tauri updater requires NSIS or MSI artifacts and a minisign key.
- Velopack `--framework webview2`, and its dependency check on update.
- Velopack `VelopackApp::build().run()` first in `main`.
- Playwright drives WebView2 over CDP.
- `mockIPC` for Vitest.
- `tauri-driver` + `msedgedriver` on `windows-latest`.

Settled in T1.4 (PR #51; Context7 on 16 Dec 2026 plus CI runs on `windows-latest`):

| Item | Answer |
|---|---|
| Plain `cargo build` vs the Tauri CLI | **Works, with one feature.** Without `tauri/custom-protocol`, tauri's build script reports dev mode, `tauri-build` sets `cfg(dev)`, and `generate_context!` embeds nothing and points the window at `devUrl`. The Tauri CLI turns the feature on for `tauri build`. So `crates/shell` has `default = ["custom-protocol"]` with `custom-protocol = ["tauri/custom-protocol"]`, and CI builds it with `cargo build --release -p discvault-shell`. Checked: the exe holds the asset keys (`/index.html`, `/assets/index-….js`), and the page's URL is `http://tauri.localhost/index.html`, not the dev server. `release.yml` doesn't need the Tauri CLI. |
| What `publish/` needs besides the exe | **Nothing.** `dumpbin /dependents DiscVaultNext.exe` lists only Windows DLLs (kernel32, user32, ole32, combase, shell32, dwmapi, the UCRT `api-ms-win-crt-*`, …). There is no `WebView2Loader.dll`: webview2-com links the loader statically. |
| `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` with wry's own arguments | **Not usable here.** Microsoft's docs say the variable's arguments are appended to the app's. But on `windows-latest` (WebView2 158.0.4370.61, wry 0.58.2) the browser process started with only wry's `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`, and no port opened in 45 s. Tauri's own `WebviewWindowBuilder::additional_browser_args` works. Setting it replaces wry's defaults, so the shell repeats them. The CI build (feature `test-hooks`) takes the port from `DISCVAULT_CDP_PORT`. `e2e-ui` tries the variable first and logs the command lines if it fails. |
| WebView2's memory usage target | **Tauri 2 has no setting for it.** wry has `WebViewExtWindows::set_memory_usage_level`, but Tauri doesn't expose it. The shell reaches WebView2 itself: `with_webview` → `controller().CoreWebView2()` → `cast::<ICoreWebView2_19>()` → `SetMemoryUsageTargetLevel(LOW)` when hidden and `NORMAL` when shown. This needs WebView2 Runtime ≥ 114.0.1823.32; the cast fails quietly on older runtimes. Done in T1.4 (`crates/shell/src/window.rs`), not T2.3. |
| `tauri::async_runtime::set` | **Works.** It takes a Tokio `Handle` and must be called before `Builder::build` (it panics if a runtime is already set). The shell passes the engine's own runtime (`Worker::handle()`), so there is one Tokio runtime. One trap, found by `e2e-ui`: Tauri serves the page from tasks on that runtime (`protocol/tauri.rs` spawns each asset response), so whatever owns the `Worker` must keep all of it alive. When the bridge thread's closure captured only `worker.events` (Rust 2021 captures fields), the runtime was dropped. No asset response arrived, WebView2 sent `http://tauri.localhost/` to the network (port 80, `System` on the runner), and the page stayed empty. |
| `tauri-plugin-single-instance` per profile | **No.** On Windows its mutex and window names come from the app identifier (`{identifier}-sim`, `-sic`, `-siw`, plus an optional semver suffix). There's no per-profile option; `DBUS_ID` is Linux only. Keep the engine's `platform::single_instance` (`Local\DiscVault.running{.profile}`). The preview runs as profile `next`. |
| `ts-rs` vs `tauri-specta` | **ts-rs 12.** It's stable and needs only a derive on the engine's own types (feature `ts`; the engine has no Tauri). tauri-specta for Tauri 2 is still a release candidate (`2.0.0-rc.*`, pinned to exact `specta` RCs). The six commands stay hand-typed in `TauriBackend.ts`. CI regenerates the types (`cargo test -p discvault-engine --features ts export_bindings`) and fails on a diff. `TS_RS_LARGE_INT=number` makes `u64` a `number`; sizes stay far below 2^53. |
| App command permissions | Registered app commands are allowed for the app's own (local) origin unless `AppManifest::commands` narrows them. Remote origins go through the ACL. The preview's capability is `core:default` only. |

Still not confirmed: check during the step named.

| Item | Step |
|---|---|
| Memory and CPU of this app on the owner's AMD laptop (CI numbers: `evidence/2026-12-16-t15-measurements.md`) | T1.5 owner run |
| Velopack Rust hook method names (`on_after_install_fast_callback`, `on_before_uninstall_fast_callback`; seen in the Python and C++ references), for `discvault://` registration. Setup's `--silent` and `current\DiscVault.exe` staying put are checked by the `migration` job. | T5.2 |
| Discord's account switch in the browser for "Add account" (`prompt=consent`?) | T4.1 |
