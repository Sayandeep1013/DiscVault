import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";

export interface RunningApp {
  child: ChildProcess;
  browser: Browser;
  page: Page;
  dataDir: string;
  close(): Promise<void>;
}

/** The exe under test: DISCVAULT_NEXT_EXE (CI sets it to the test-hooks build). */
export function exePath(): string {
  const exe = process.env.DISCVAULT_NEXT_EXE;
  if (!exe) throw new Error("Set DISCVAULT_NEXT_EXE to DiscVaultNext.exe (the test-hooks build)");
  return exe;
}

/**
 * Starts the app against the fake server with its own profile and data
 * folder, with WebView2's remote debugging on `cdpPort`, then connects
 * Playwright to the app's page.
 */
export async function launchApp(server: string, cdpPort: number, env: Record<string, string> = {}): Promise<RunningApp> {
  const dataDir = mkdtempSync(join(tmpdir(), "dvnext-e2e-"));
  const child = spawn(exePath(), [], {
    env: {
      ...process.env,
      DISCVAULT_PROFILE: "ci",
      DISCVAULT_DATA_DIR: dataDir,
      DISCVAULT_SERVER: server,
      DISCVAULT_DISCORD_API: server,
      DISCVAULT_TEST_SESSION: "ci-device-session",
      // Playwright's WebView2 route; mixes with wry's own --disable-features args (§10)
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
      ...env,
    },
    stdio: "ignore",
  });
  const endpoint = `http://127.0.0.1:${cdpPort}`;
  await waitFor(async () => (await fetch(`${endpoint}/json/version`)).ok, 60_000, "WebView2's debugging port");
  const browser = await chromium.connectOverCDP(endpoint);
  let page: Page | undefined;
  await waitFor(
    async () => {
      page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith("http://tauri.localhost"));
      return page !== undefined;
    },
    30_000,
    "the app's page",
  );
  if (!page) throw new Error("no app page");
  return {
    child,
    browser,
    page,
    dataDir,
    async close() {
      await browser.close().catch(() => {});
      killTree(child.pid);
    },
  };
}

/** Ends the app and every WebView2 process under it (Windows doesn't on its own). */
export function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    // already gone
  }
}

export async function waitFor(ok: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      if (await ok()) return;
    } catch {
      // not yet
    }
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
