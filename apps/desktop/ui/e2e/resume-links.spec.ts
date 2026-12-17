import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Listing, NewInvite } from "@discvault/drive";
import type { TauriBackend } from "../src/TauriBackend";
import { exePath, launchAgain, launchApp } from "./app";
import { startFakeServer } from "./fake-server.mjs";

// discvault:// links and interrupted uploads, on the real exe and the fake server:
// - the app registers the scheme for this Windows user, pointing at itself;
// - a link sent to a second launch goes to the running window (Join with the code; a drive's file);
// - an upload cut off when the app ends is there at the next start as stopped, with Resume,
//   and Resume finishes it from the pieces it had sent.

const MiB = 1024 * 1024;
let server: Awaited<ReturnType<typeof startFakeServer>>;
let app: Awaited<ReturnType<typeof launchApp>>;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  server = await startFakeServer({ pieceDelayMs: 300 });
  // CI's profile doesn't own the scheme unless asked (a test copy must not take a real PC's links)
  app = await launchApp(server.url, 9232, { env: { DISCVAULT_REGISTER_LINKS: "1" } });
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

/** Calls a backend method in the page, by name (the page's CSP has no eval). */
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

const files = () => app.page.getByRole("grid", { name: /^Files in / });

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

async function transferRow(name: string) {
  return (await transfersPanel()).getByRole("listitem").filter({ has: app.page.getByTitle(name, { exact: true }) });
}

async function lastTransfer(name: string) {
  const all = await app.page.evaluate(() => window.__discvaultTest?.transfers() ?? []);
  return all.filter((t) => t.name === name).pop();
}

test("the drive opens", async () => {
  await expect(app.page.getByTestId("app")).toHaveAttribute("data-gate", "ready");
  await expect(files()).toBeVisible();
});

test("discvault:// is registered for this user, opening this exe", async () => {
  const out = execFileSync("reg", ["query", "HKCU\\Software\\Classes\\discvault\\shell\\open\\command", "/ve"], { encoding: "utf8" });
  expect(out.toLowerCase()).toContain(`"${exePath().toLowerCase()}" "%1"`);
  const root = execFileSync("reg", ["query", "HKCU\\Software\\Classes\\discvault", "/v", "URL Protocol"], { encoding: "utf8" });
  expect(root).toContain("URL Protocol");
});

test("a discvault://join link clicked while the app runs opens Join in its window", async () => {
  const made = await be<NewInvite>("makeInvite", "sp_ci", { days: 7, maxUses: null });
  expect(made.error).toBeUndefined();
  const code = made.value?.code ?? "";
  // the second copy hands the link over and ends
  expect(await launchAgain(server.url, app.dataDir, [`discvault://join/${code}`])).toBe(0);
  const dialog = app.page.getByRole("dialog", { name: "Join CI vault?" });
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
});

test("a discvault://drive link opens the drive with its file selected", async () => {
  const top = await be<Listing>("list", { view: "folder", driveId: "sp_ci", folderId: null });
  const file = top.value?.files[0];
  expect(file).toBeDefined();
  // somewhere else first, so the link has to move the window
  await app.page.keyboard.press("Escape");
  expect(await launchAgain(server.url, app.dataDir, [`discvault://drive/sp_ci?file=${file?.id}`])).toBe(0);
  const details = app.page.getByRole("complementary", { name: "Details" });
  await expect(details.getByRole("heading", { name: file?.name ?? "" })).toBeVisible({ timeout: 30_000 });
  await expect(files().getByRole("row", { selected: true })).toHaveCount(1);
});

test("an upload cut off when the app ends waits at the next start, and Resume finishes it", async () => {
  server.setPieceDelay(2500);
  const name = "e2e-interrupted.bin";
  const path = join(app.dataDir, name);
  const buf = Buffer.alloc(60 * MiB); // 7 pieces
  for (let i = 0; i < buf.length; i += 4096) buf.writeUInt32LE(i, i);
  writeFileSync(path, buf);
  await app.page.waitForFunction(() => window.__discvaultTest !== undefined);
  await expect(files()).toBeVisible();
  await app.page.evaluate((p) => window.__discvaultTest?.drop(p), [path]);
  // some pieces reach Discord, then the app ends without warning
  await expect.poll(async () => (await lastTransfer(name))?.piecesDone ?? 0, { timeout: 60_000, intervals: [200] }).toBeGreaterThanOrEqual(2);
  const savedBefore = server.stats().saved;
  await app.close();

  server.setPieceDelay(50);
  app = await launchApp(server.url, 9242, { dataDir: app.dataDir });
  await expect(app.page.getByTestId("app")).toHaveAttribute("data-gate", "ready");
  // the status line says so, with Resume on it
  const status = app.page.getByTestId("status");
  await expect(status).toContainText("1 upload was interrupted", { timeout: 30_000 });
  await expect(status.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  // the row says why it stopped and what it kept, with its own Resume
  const row = await transferRow(name);
  await expect(row).toContainText("Stopped when DiscVault closed", { timeout: 30_000 });
  await expect(row).toContainText(/of 7 pieces sent/);
  expect((await lastTransfer(name))?.status).toBe("paused");
  await row.getByRole("button", { name: `Resume ${name}` }).click();
  await expect(row.getByText("Uploaded to the top")).toBeVisible({ timeout: 60_000 });
  expect(server.stats().saved).toBe(savedBefore + 1);
  await expect(files().getByTitle(name, { exact: true })).toBeVisible({ timeout: 30_000 });
});
