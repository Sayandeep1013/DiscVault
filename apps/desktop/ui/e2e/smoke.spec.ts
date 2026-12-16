import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";
import { startFakeServer } from "./fake-server.mjs";

// The T1.4 smoke test (ARCHITECTURE §8): the list shows the fixtures; an
// upload of a dropped path (the test hook enters the same handler as an
// Explorer drop) shows progress, then done; Cancel removes the row and what
// reached Discord.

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
  await app.page.evaluate((p) => window.__discvaultTest?.drop(p), paths);
}

test("the page is served from the exe, not a dev server", async () => {
  test.info().annotations.push({ type: "launch", description: `${app.route}: ${app.notes.join(" | ")}` });
  expect(app.page.url()).toMatch(/^http:\/\/tauri\.localhost\//);
});

test("the list shows the fixtures", async () => {
  const grid = app.page.getByRole("grid", { name: "Files" });
  for (const name of server.fixtureNames) {
    await expect(grid.getByText(name, { exact: true })).toBeVisible();
  }
});

test("nothing animates while idle (ARCHITECTURE 5.2: idle CPU)", async () => {
  const running = await app.page.evaluate(() =>
    document
      .getAnimations()
      .filter((a) => a.playState === "running")
      .map((a) => {
        const target = (a.effect as KeyframeEffect | null)?.target;
        return `${a.constructor.name} ${(a as CSSAnimation).animationName ?? ""} on ${target ? `${target.tagName}.${target.className}` : "?"}`;
      }),
  );
  expect(running).toEqual([]);
});

test("a dropped path uploads with progress, then done", async () => {
  server.setPieceDelay(1500);
  const path = makeFile("e2e-upload.bin", 20 * MiB); // 3 pieces
  await drop([path]);
  const row = app.page.locator('[data-testid="transfer"][data-name="e2e-upload.bin"]');
  await expect(row).toBeVisible();
  await expect(row.getByRole("progressbar")).toBeVisible();
  // progress: some bytes done before the end
  await expect
    .poll(async () => Number((await row.getAttribute("data-done", { timeout: 1000 })) ?? 0), { intervals: [100] })
    .toBeGreaterThan(0);
  await expect(app.page.locator('[data-testid="finished"][data-name="e2e-upload.bin"]')).toBeVisible({ timeout: 60_000 });
  await expect(row).toHaveCount(0);
  await expect(app.page.getByRole("grid", { name: "Files" }).getByText("e2e-upload.bin", { exact: true })).toBeVisible();
  // the drop's full path, as the engine got it
  await expect(app.page.getByTestId("last-drop")).toContainText(path);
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
  await expect(app.page.locator('[data-testid="finished"][data-name="e2e-upload.bin"]')).toBeVisible();
  // the refresh after an upload, and anything else it starts, settles first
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
  const row = app.page.locator('[data-testid="transfer"][data-name="e2e-cancel.bin"]');
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Cancel e2e-cancel.bin" }).click();
  await expect(row).toHaveAttribute("data-state", "cancelling");
  await expect(row).toHaveCount(0, { timeout: 60_000 });
  await expect(app.page.locator('[data-testid="finished"][data-name="e2e-cancel.bin"]')).toHaveCount(0);
  await expect(app.page.getByRole("grid", { name: "Files" }).getByText("e2e-cancel.bin")).toHaveCount(0);
  expect(server.stats().saved).toBe(1);
  // pieces already posted are deleted again
  await expect.poll(() => server.stats().orphans, { timeout: 60_000 }).toBe(0);
});
