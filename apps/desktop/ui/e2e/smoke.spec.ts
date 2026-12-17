import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type {
  Account,
  ActionResult,
  AllAccountsListing,
  AppSettings,
  DriveFolder,
  Invite,
  Listing,
  Member,
  NewInvite,
  SignedInAccount,
  UpdateStatus,
  UploadPlan,
} from "@discvault/drive";
import type { TauriBackend } from "../src/TauriBackend";
import { launchApp } from "./app";
import { startFakeServer } from "./fake-server.mjs";

// The desktop window is the drive (@discvault/screens DriveApp on TauriBackend).
// Smoke test (ARCHITECTURE §8): the open drive lists the fixtures; a dropped
// path (the test hook enters the same handler as an Explorer drop, the open
// folder's) uploads with progress in the Transfers panel, then lands in the
// list; Cancel ends the row and removes what reached Discord.

const MiB = 1024 * 1024;
let server: Awaited<ReturnType<typeof startFakeServer>>;
let app: Awaited<ReturnType<typeof launchApp>>;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  server = await startFakeServer({ pieceDelayMs: 300 });
  app = await launchApp(server.url, 9222);
});

test.afterAll(async () => {
  await app?.close();
  await server?.close();
});

test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus && app?.page) {
    await app.page.screenshot({ path: info.outputPath("app.png") }).catch(() => {});
  }
});

function makeFile(name: string, bytes: number): string {
  const path = join(app.dataDir, name);
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 4096) buf.writeUInt32LE(i, i);
  writeFileSync(path, buf);
  return path;
}

async function drop(paths: string[]) {
  await app.page.waitForFunction(() => window.__discvaultTest !== undefined);
  // the drop goes to the folder on screen: wait for it
  await expect(files()).toBeVisible();
  await app.page.evaluate((p) => window.__discvaultTest?.drop(p), paths);
}

/** The open folder's list (DriveApp's "Files in <folder>"). */
const files = () => app.page.getByRole("grid", { name: /^Files in / });

/**
 * The Transfers panel. An upload opens it by itself (give it a moment: Ctrl+J toggles, so pressing
 * it while the upload opens the panel would close it again); else Ctrl+J opens it.
 */
async function transfersPanel() {
  const panel = app.page.getByRole("complementary", { name: "Transfers" });
  const open = await panel
    .waitFor({ state: "visible", timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  if (!open) await app.page.keyboard.press("Control+J");
  await expect(panel).toBeVisible();
  return panel;
}

/** A transfer's row in the panel, by its name. */
async function transferRow(name: string) {
  return (await transfersPanel()).getByRole("listitem").filter({ has: app.page.getByTitle(name, { exact: true }) });
}

/** The newest transfer event the screens got for `name`. */
async function lastTransfer(name: string) {
  const all = await app.page.evaluate(() => window.__discvaultTest?.transfers() ?? []);
  return all.filter((t) => t.name === name).pop();
}

test("the page is served from the exe, not a dev server", async () => {
  test.info().annotations.push({ type: "launch", description: `${app.route}: ${app.notes.join(" | ")}` });
  expect(app.page.url()).toMatch(/^http:\/\/tauri\.localhost\//);
});

test("the drive opens on its files, with the rail", async () => {
  await expect(app.page.getByTestId("app")).toHaveAttribute("data-gate", "ready");
  await expect(app.page.getByRole("navigation", { name: "Views" })).toBeVisible();
  await expect(app.page.getByRole("heading", { name: "CI vault" })).toBeVisible();
  const grid = files();
  for (const name of server.fixtureNames) {
    await expect(grid.getByTitle(name, { exact: true })).toBeVisible();
  }
});

test("nothing animates while idle (ARCHITECTURE 5.2: idle CPU)", async () => {
  const running = () =>
    app.page.evaluate(() =>
      document
        .getAnimations()
        .filter((a) => a.playState === "running")
        .map((a) => {
          const target = (a.effect as KeyframeEffect | null)?.target;
          return `${a.constructor.name} ${(a as CSSAnimation).animationName ?? ""} on ${target ? `${target.tagName}.${target.className}` : "?"}`;
        }),
    );
  // the list's entrance (a fade, the rows' transitions) ends within a second; a loop never does
  await expect.poll(running, { timeout: 10_000 }).toEqual([]);
});

test("a dropped path uploads with progress, then done", async () => {
  server.setPieceDelay(1500);
  const path = makeFile("e2e-upload.bin", 20 * MiB); // 3 pieces
  await drop([path]);
  const row = await transferRow("e2e-upload.bin");
  await expect(row).toBeVisible();
  await expect(row.getByRole("progressbar", { name: "e2e-upload.bin" })).toBeVisible();
  // progress: some bytes done before the end
  await expect
    .poll(async () => (await lastTransfer("e2e-upload.bin"))?.bytesDone ?? 0, { intervals: [100] })
    .toBeGreaterThan(0);
  await expect(row.getByText("Uploaded to the top")).toBeVisible({ timeout: 60_000 });
  expect((await lastTransfer("e2e-upload.bin"))?.status).toBe("done");
  await expect(files().getByTitle("e2e-upload.bin", { exact: true })).toBeVisible();
  expect(server.stats().saved).toBe(1);
});

/** CPU milliseconds so far of the exe and each process under it (WebView2's), by name. */
function cpuTree(pid: number): Record<string, number> {
  const script = `
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, UserModeTime, KernelModeTime
$ids = @(${pid}); $i = 0
while ($i -lt $ids.Count) { $p = $ids[$i]; $ids += @($all | Where-Object { $_.ParentProcessId -eq $p } | ForEach-Object { $_.ProcessId }); $i++ }
$all | Where-Object { $ids -contains $_.ProcessId } | ForEach-Object { "$($_.ProcessId) $($_.Name) $([math]::Round(($_.UserModeTime + $_.KernelModeTime) / 10000))" }`;
  const out = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
  const cpu: Record<string, number> = {};
  for (const line of out.trim().split(/\r?\n/)) {
    const [id, name, ms] = line.trim().split(" ");
    if (id && name && ms) cpu[id === String(pid) ? "app" : `${name}#${id}`] = Number(ms);
  }
  return cpu;
}

// The owner's state on 16 Dec: an upload finished, its row under Finished,
// the window open. Nothing may animate, no engine event may arrive, and our
// exe may use no CPU (it was 2.3 % of a core there, WebView2 ~9 %).
test("idle after an upload: no animations, no events, no CPU in our exe", async () => {
  await expect((await transferRow("e2e-upload.bin")).getByText("Uploaded to the top")).toBeVisible();
  // the refresh after an upload (and the "Uploading" toast), and anything else it starts, settles first
  await app.page.waitForTimeout(5000);
  const pid = app.child.pid ?? 0;
  const before = { events: await app.page.evaluate(() => window.__discvaultTest?.events() ?? []), cpu: cpuTree(pid) };
  await app.page.waitForTimeout(10_000);
  const after = { events: await app.page.evaluate(() => window.__discvaultTest?.events() ?? []), cpu: cpuTree(pid) };
  const running = await app.page.evaluate(() =>
    document
      .getAnimations()
      .filter((a) => a.playState === "running")
      .map((a) => {
        const target = (a.effect as KeyframeEffect | null)?.target;
        return `${(a as CSSAnimation).animationName ?? a.constructor.name} on ${target ? `${target.tagName}.${target.className}` : "?"}`;
      }),
  );
  const cpu = Object.fromEntries(Object.entries(after.cpu).map(([k, v]) => [k, v - (before.cpu[k] ?? v)]));
  const newEvents = after.events.slice(before.events.length);
  const status = await app.page.getByTestId("status").textContent();
  test.info().annotations.push(
    { type: "idle-cpu-ms-10s", description: JSON.stringify(cpu) },
    { type: "idle-events", description: `${newEvents.length}: ${newEvents.slice(0, 20).join(", ")}` },
    { type: "idle-animations", description: running.join(" | ") || "none" },
    { type: "status", description: status ?? "" },
    { type: "events-after-upload", description: after.events.slice(-30).join(", ") },
  );
  console.log(JSON.stringify(test.info().annotations, null, 1));
  expect(running, "animations running while idle").toEqual([]);
  expect(newEvents, "engine events while idle").toEqual([]);
  // one Windows clock tick is 15.6 ms; 2.3 % of 10 s would be 230 ms
  expect(cpu.app ?? 0, "our exe's CPU ms over 10 idle seconds").toBeLessThanOrEqual(32);
});

test("cancel removes the row and what reached Discord", async () => {
  server.setPieceDelay(4000);
  const path = makeFile("e2e-cancel.bin", 45 * MiB); // 5 pieces
  await drop([path]);
  const row = await transferRow("e2e-cancel.bin");
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Cancel e2e-cancel.bin" }).click();
  await expect(row.getByText("Cancelled")).toBeVisible({ timeout: 60_000 });
  expect((await lastTransfer("e2e-cancel.bin"))?.status).toBe("cancelled");
  await expect(files().getByTitle("e2e-cancel.bin")).toHaveCount(0);
  expect(server.stats().saved).toBe(1);
  // pieces already posted are deleted again
  await expect.poll(() => server.stats().orphans, { timeout: 60_000 }).toBe(0);
});

// ---------------------------------------------------------------- TauriBackend
// Each DriveBackend method the desktop wires (accounts, settings, updates,
// whole folders) called as the screens call it, against the real engine. Not
// here: addAccount (it opens a browser), pickDownloadFolder (Windows' dialog)
// and installUpdate (it quits the app); their Rust sides have tests.

/**
 * Calls a backend method in the page, by name (the page's CSP has no eval),
 * and returns what it resolves to, or the error's message.
 */
async function be<T = unknown>(method: keyof TauriBackend, ...args: unknown[]): Promise<{ value?: T; error?: string }> {
  return app.page.evaluate(
    async ([m, a]) => {
      const b = window.__discvaultTest!.backend as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>;
      try {
        return { value: await b[m]!(...a) };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    },
    [method, args] as [string, unknown[]],
  ) as Promise<{ value?: T; error?: string }>;
}

test("accounts: the 0.1.x sign-in is the one account, confirmed and active", async () => {
  // the stand-in id 0.1.x becomes the server's id once it says who it is
  await expect
    .poll(async () => (await be<SignedInAccount[]>("accounts")).value?.map((a) => `${a.id} ${a.name} ${a.active}`), { timeout: 30_000 })
    .toEqual(["u_ci ci-runner true"]);
  const me = await be<Account | null>("me");
  expect(me.value?.id).toBe("u_ci");
  expect(await app.page.evaluate(() => window.__discvaultTest!.backend.capabilities.multiAccount)).toBe(true);
});

test("allAccounts: every account's drives, each with its account", async () => {
  const all = await be<AllAccountsListing>("allAccounts");
  expect(all.error).toBeUndefined();
  expect(all.value?.accounts.map((a) => a.id)).toEqual(["u_ci"]);
  const drive = all.value?.drives.find((d) => d.name === "CI vault");
  expect(drive?.account).toBe("u_ci");
  expect(drive?.viaAccounts).toEqual(["u_ci"]);
});

test("switchAccount and signOutAccount refuse an account not on this PC", async () => {
  const sw = await be("switchAccount", "999");
  expect(sw.error).toContain("isn't signed in on this PC");
  const out = await be("signOutAccount", "999");
  expect(out.error).toContain("isn't signed in on this PC");
  const bad = await be("switchAccount", "../x");
  expect(bad.error).toContain("Not an account");
});

test("settings: only the engine's keys; a change is saved and read back", async () => {
  const first = await be<AppSettings>("settings");
  expect(first.value).toEqual({ downloadFolder: null, closeToTray: true });
  const changed = await be<AppSettings>("setSettings", { downloadFolder: app.dataDir, closeToTray: false, parallelTransfers: 3 });
  expect(changed.value).toEqual({ downloadFolder: app.dataDir, closeToTray: false });
  expect((await be<AppSettings>("settings")).value).toEqual(changed.value);
  const relative = await be("setSettings", { downloadFolder: "Videos" });
  expect(relative.error).toContain("Not a full path");
  const back = await be<AppSettings>("setSettings", { downloadFolder: null, closeToTray: true });
  expect(back.value).toEqual(first.value);
});

test("updates: the version, and Check now answers", async () => {
  const about = await app.page.evaluate(() => window.__discvaultTest!.backend.about());
  const now = await be<UpdateStatus>("updates");
  expect(now.value?.version).toBe(about.version);
  expect(now.value?.state).toBe("idle");
  const checked = await be<UpdateStatus>("checkForUpdates");
  expect(checked.error).toBeUndefined();
  expect(checked.value?.version).toBe(about.version);
  expect(["checking", "up-to-date", "idle"]).toContain(checked.value?.state);
});

test("a folder goes up whole through the engine's folder upload", async () => {
  server.setPieceDelay(50);
  const top = join(app.dataDir, "e2e-folder");
  mkdirSync(join(top, "inner"), { recursive: true });
  writeFileSync(join(top, "a.bin"), Buffer.alloc(1000, 1));
  writeFileSync(join(top, "inner", "b.bin"), Buffer.alloc(2000, 2));
  const id = await be<string>("uploadFolders", { driveId: "sp_ci", folderId: null }, [top]);
  expect(id.error).toBeUndefined();
  expect(id.value).toMatch(/^u_ci\|batch:/);
  await expect
    .poll(async () => (await app.page.evaluate(() => window.__discvaultTest!.transfers())).find((t) => t.id === id.value && t.status === "done")?.name)
    .toBe("e2e-folder");
  expect(server.stats().inFolders.sort()).toEqual(["e2e-folder/a.bin", "e2e-folder/inner/b.bin"]);
  await expect((await transferRow("e2e-folder")).getByText("Uploaded to the top")).toBeVisible();
  // and the drive shows the folder
  await expect(files().getByTitle("e2e-folder", { exact: true })).toBeVisible({ timeout: 30_000 });
});

test("planUpload: where each file goes, and what's there already", async () => {
  const plan = await be<UploadPlan>("planUpload", {
    to: { driveId: "sp_ci", folderId: null },
    files: [
      { path: "e2e-folder/a.bin", size: 1000 },
      { path: "e2e-new/deep/x.bin", size: 5 },
    ],
  });
  expect(plan.error).toBeUndefined();
  const [a, x] = plan.value?.files ?? [];
  expect(a?.folder).toBe("e2e-folder");
  expect(a?.existing?.size).toBe(1000);
  expect(x?.folder).toBe("e2e-new/deep");
  expect(x?.existing).toBeNull();
  expect(plan.value?.folders.map((f) => `${f.path} ${f.created}`)).toEqual(["e2e-folder false", "e2e-new true", "e2e-new/deep true"]);
  expect(plan.value?.totals).toEqual({ files: 2, bytes: 1005, folders: 3, newFolders: 2 });
});

test("a file downloads through the engine, into the download folder", async () => {
  await be<AppSettings>("setSettings", { downloadFolder: app.dataDir });
  const top = await be<Listing>("list", { view: "folder", driveId: "sp_ci", folderId: null });
  const photo = top.value?.files.find((f) => f.name === "photo.jpg");
  expect(photo).toBeDefined();
  const got = await be("download", [{ kind: "file", id: photo?.id }]);
  expect(got.error).toBeUndefined();
  // the fake server has no pieces to give, so it may fail; the engine took it either way
  await expect.poll(async () => (await lastTransfer("photo.jpg"))?.direction).toBe("down");
  const missing = await be("download", [{ kind: "file", id: "no-such-file" }]);
  expect(missing.error).toContain("isn't in the library");
  await be<AppSettings>("setSettings", { downloadFolder: null });
});

test("a folder the drive doesn't have fails to download, and Retry runs it again", async () => {
  const id = await be<string>("downloadFolder", { driveId: "sp_ci", folderId: "sp_ci/No Such Folder" }, app.dataDir);
  expect(id.error).toBeUndefined();
  const failed = async () =>
    (await app.page.evaluate(() => window.__discvaultTest!.transfers())).filter(
      // folder batches only (the file download above may have failed too)
      (t) => t.direction === "down" && t.status === "failed" && t.id.includes("|batch:"),
    );
  await expect.poll(async () => (await failed()).length).toBe(1);
  expect((await failed())[0]?.error).toContain("isn't in the drive");
  const again = await be("retry", id.value);
  expect(again.error).toBeUndefined();
  await expect.poll(async () => (await failed()).length).toBe(2);
});

// ------------------------------------------------------------ drive actions
// New folder, rename, move, star, Trash and invites go through the engine's
// drive actions (engine/src/actions.rs) to the fake server, as the account
// whose item it is; the grid follows.

const top = { view: "folder", driveId: "sp_ci", folderId: null } as const;

/** The top folder's file of that name, as the screens list it. */
async function fileNamed(name: string) {
  const f = (await be<Listing>("list", top)).value?.files.find((x) => x.name === name);
  expect(f, name).toBeDefined();
  return f!;
}

test("Copy link is the website's link, not the window's", async () => {
  const about = await be<{ site: string }>("about");
  expect(about.value?.site).toBe(server.url);
});

test("a folder upload's plan makes its empty folders too", async () => {
  const plan = await be<UploadPlan>("planUpload", {
    to: { driveId: "sp_ci", folderId: null },
    files: [{ path: "e2e-tree/x.bin", size: 1 }],
    folders: ["e2e-tree/Empty/Deeper"],
  });
  expect(plan.error).toBeUndefined();
  expect(plan.value?.folders.map((f) => `${f.path} ${f.created}`)).toEqual([
    "e2e-tree true",
    "e2e-tree/Empty true",
    "e2e-tree/Empty/Deeper true",
  ]);
  const all = await be<DriveFolder[]>("folders", "sp_ci");
  expect(all.value?.map((f) => f.path)).toEqual(expect.arrayContaining(["e2e-tree/Empty", "e2e-tree/Empty/Deeper"]));
});

test("new folder: an empty folder is made and shows in the grid", async () => {
  const made = await be<DriveFolder>("createFolder", { driveId: "sp_ci", folderId: null }, "e2e-made");
  expect(made.error).toBeUndefined();
  expect(made.value?.id).toBe("sp_ci/e2e-made");
  expect(made.value?.canEdit).toBe(true);
  await expect(files().getByTitle("e2e-made", { exact: true })).toBeVisible({ timeout: 30_000 });
  const again = await be("createFolder", { driveId: "sp_ci", folderId: null }, "E2E-MADE");
  expect(again.error).toBe("A folder with this name is already here");
});

test("rename: a folder and a file", async () => {
  const folder = await be("rename", { kind: "folder", id: "sp_ci/e2e-made" }, "e2e-renamed");
  expect(folder.error).toBeUndefined();
  await expect(files().getByTitle("e2e-renamed", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(files().getByTitle("e2e-made", { exact: true })).toHaveCount(0);
  const f = await fileNamed("e2e-upload.bin");
  const file = await be("rename", { kind: "file", id: f.id }, "e2e-moved.bin");
  expect(file.error).toBeUndefined();
  expect(server.stats().files).toContain("e2e-moved.bin");
  await expect(files().getByTitle("e2e-moved.bin", { exact: true })).toBeVisible({ timeout: 30_000 });
});

test("move: a file into a folder", async () => {
  const f = await fileNamed("e2e-moved.bin");
  const moved = await be<ActionResult>("move", [{ kind: "file", id: f.id }], { driveId: "sp_ci", folderId: "sp_ci/e2e-renamed" });
  expect(moved.value).toEqual({ done: 1, refused: [] });
  expect(server.stats().inFolders).toContain("e2e-renamed/e2e-moved.bin");
  await expect
    .poll(async () => (await be<Listing>("list", { view: "folder", driveId: "sp_ci", folderId: "sp_ci/e2e-renamed" })).value?.files.map((x) => x.name), {
      timeout: 30_000,
    })
    .toEqual(["e2e-moved.bin"]);
  await expect(files().getByTitle("e2e-moved.bin", { exact: true })).toHaveCount(0, { timeout: 30_000 });
});

test("star: the folder is in Starred and marked in its list, then not", async () => {
  const ref = [{ kind: "folder", id: "sp_ci/e2e-renamed" }];
  expect((await be<ActionResult>("star", ref, true)).value).toEqual({ done: 1, refused: [] });
  const starred = await be<Listing>("list", { view: "starred" });
  expect(starred.value?.folders.map((x) => `${x.id} ${x.starred}`)).toEqual(["sp_ci/e2e-renamed true"]);
  await expect
    .poll(async () => (await be<Listing>("list", top)).value?.folders.find((x) => x.name === "e2e-renamed")?.starred)
    .toBe(true);
  expect((await be<ActionResult>("star", ref, false)).value?.done).toBe(1);
  expect((await be<Listing>("list", { view: "starred" })).value?.folders).toEqual([]);
});

test("trash and restore: the folder goes with its file, and comes back", async () => {
  const gone = await be<ActionResult>("trash", [{ kind: "folder", id: "sp_ci/e2e-renamed" }]);
  expect(gone.value).toEqual({ done: 1, refused: [] });
  const trash = await be<Listing>("list", { view: "trash" });
  expect(trash.value?.folders.map((x) => x.name)).toEqual(["e2e-renamed"]);
  // its file went with it: listed under the folder, not on its own
  expect(trash.value?.files).toEqual([]);
  const inTrash = trash.value?.folders[0];
  expect(inTrash?.id).toMatch(/^trash:/);
  expect(inTrash?.stats?.files).toBe(1);
  await expect(files().getByTitle("e2e-renamed", { exact: true })).toHaveCount(0, { timeout: 30_000 });
  const back = await be<ActionResult>("restore", [{ kind: "folder", id: inTrash?.id }]);
  expect(back.value).toEqual({ done: 1, refused: [] });
  await expect(files().getByTitle("e2e-renamed", { exact: true })).toBeVisible({ timeout: 30_000 });
  expect((await be<Listing>("list", { view: "trash" })).value?.folders).toEqual([]);
  expect(server.stats().inFolders).toContain("e2e-renamed/e2e-moved.bin");
});

test("invites: made with the website's link, listed, revoked; members", async () => {
  const made = await be<NewInvite>("makeInvite", "sp_ci", { days: 7, maxUses: null });
  expect(made.error).toBeUndefined();
  const code = made.value?.code ?? "";
  expect(code).toMatch(/^[A-Za-z0-9]{12}$/);
  expect(made.value?.url).toBe(`${server.url}/join/${code}`);
  expect((await be<Invite[]>("invites", "sp_ci")).value?.map((i) => i.hint)).toEqual([made.value?.hint]);
  expect((await be<Member[]>("members", "sp_ci")).value?.map((m) => `${m.id} ${m.role}`)).toEqual(["u_ci owner"]);
  expect((await be("revokeInvite", "sp_ci", made.value?.hint)).error).toBeUndefined();
  expect((await be<Invite[]>("invites", "sp_ci")).value).toEqual([]);
});

test("signOutAccount: the last account out, the welcome screen", async () => {
  const out = await be("signOutAccount", "u_ci");
  expect(out.error).toBeUndefined();
  expect((await be<SignedInAccount[]>("accounts")).value).toEqual([]);
  await expect(app.page.getByTestId("app")).toHaveAttribute("data-gate", "welcome");
  await expect(app.page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
});
