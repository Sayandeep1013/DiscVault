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

export type CdpRoute = "env" | "tauri-args";
/** "shared": Tauri runs on the engine's Tokio runtime (async_runtime::set), as shipped. "own": Tauri's default runtime (test-hooks builds, DISCVAULT_TAURI_RUNTIME=own). */
export type TauriRuntime = "shared" | "own";

const ATTEMPTS: { route: CdpRoute; runtime: TauriRuntime }[] = [
  { route: "env", runtime: "shared" },
  { route: "tauri-args", runtime: "shared" },
  { route: "tauri-args", runtime: "own" },
];

/**
 * Starts the app against the fake server with its own profile and data
 * folder, with WebView2's remote debugging on, then connects Playwright to
 * the app's page and waits for it to draw.
 *
 * Route "env" is Playwright's WebView2 guide: WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS.
 * Route "tauri-args" sets the port through Tauri's additional_browser_args
 * (the shell's test-hooks build reads DISCVAULT_CDP_PORT). Each attempt that
 * fails is logged (process command lines, or why the page didn't draw) and
 * the next is tried; `notes` says what happened, for the report.
 */
export async function launchApp(
  server: string,
  cdpPort: number,
): Promise<RunningApp & { route: CdpRoute; runtime: TauriRuntime; notes: string[] }> {
  const notes: string[] = [];
  const dataDir = mkdtempSync(join(tmpdir(), "dvnext-e2e-"));
  for (const [i, { route, runtime }] of ATTEMPTS.entries()) {
    const last = i === ATTEMPTS.length - 1;
    const port = cdpPort + i;
    const what = `${route}/${runtime}`;
    const child = spawn(exePath(), [], {
      env: {
        ...process.env,
        DISCVAULT_PROFILE: "ci",
        DISCVAULT_DATA_DIR: dataDir,
        DISCVAULT_SERVER: server,
        DISCVAULT_DISCORD_API: server,
        DISCVAULT_TEST_SESSION: "ci-device-session",
        ...(route === "env"
          ? { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }
          : { DISCVAULT_CDP_PORT: String(port) }),
        ...(runtime === "own" ? { DISCVAULT_TAURI_RUNTIME: "own" } : {}),
      },
      stdio: "ignore",
    });
    const endpoint = `http://127.0.0.1:${port}`;
    const giveUp = async (why: string) => {
      notes.push(`${what}: ${why}`);
      console.warn(`${what}: ${why}`);
      killTree(child.pid);
      await new Promise((r) => setTimeout(r, 2000));
      if (last) throw new Error(notes.join("\n"));
    };
    try {
      await waitFor(async () => (await fetch(`${endpoint}/json/version`)).ok, 45_000, `WebView2's debugging port (${what})`);
    } catch {
      await giveUp(`no debugging port after 45 s; app running: ${child.exitCode === null}\n${diagnose(child.pid)}`);
      continue;
    }
    const browser = await chromium.connectOverCDP(endpoint);
    let page: Page | undefined;
    try {
      await waitFor(
        async () => {
          page = browser
            .contexts()
            .flatMap((c) => c.pages())
            .find((p) => p.url().startsWith("http://tauri.localhost"));
          return page !== undefined;
        },
        30_000,
        "the app's page",
      );
    } catch {
      await browser.close().catch(() => {});
      await giveUp("debugging port open, but no page at http://tauri.localhost");
      continue;
    }
    if (!page) throw new Error("no app page");
    const problem = await rendered(page);
    if (problem) {
      await browser.close().catch(() => {});
      await giveUp(`debugging port open, page did not draw\n${problem}\n${diagnose(child.pid)}`);
      continue;
    }
    notes.push(`${what}: debugging port open, page drew`);
    console.log(notes.join("\n"));
    return {
      child,
      browser,
      page,
      dataDir,
      route,
      runtime,
      notes,
      async close() {
        await browser.close().catch(() => {});
        killTree(child.pid);
      },
    };
  }
  throw new Error(notes.join("\n"));
}

/**
 * Waits for the React root to draw. If it never does, returns what the page
 * recorded while loading (the test-hooks init script collects errors and CSP
 * violations), the DOM, HTTP probes, and the console of one fresh load.
 */
async function rendered(page: Page): Promise<string | null> {
  try {
    await page.locator('[data-testid="app"]').waitFor({ state: "attached", timeout: 20_000 });
    return null;
  } catch {
    // fall through to the diagnosis
  }
  const before = await page
    .evaluate(() => ({
      errors: (window as unknown as { __bootErrors?: string[] }).__bootErrors ?? null,
      html: document.documentElement.outerHTML.slice(0, 3000),
    }))
    .catch((e: unknown) => ({ errors: [`evaluate failed: ${String(e)}`], html: "" }));
  const probe = await page
    .evaluate(async () => {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const fetchWithin = async (url: string) => {
        const timeout = new Promise<string>((r) => setTimeout(() => r("no answer in 5 s"), 5000));
        const got = fetch(url).then(
          async (res) => `${res.status} ${res.headers.get("content-type")} ${(await res.text()).length} bytes`,
          (e: unknown) => `failed: ${String(e)}`,
        );
        return Promise.race([got, timeout]);
      };
      return {
        href: location.href,
        readyState: document.readyState,
        nav: nav
          ? { status: nav.responseStatus, transfer: nav.transferSize, body: nav.decodedBodySize, ms: Math.round(nav.duration), type: nav.type }
          : null,
        internals: typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__,
        index: await fetchWithin("/index.html"),
        root: await fetchWithin("/"),
      };
    })
    .catch((e: unknown) => ({ failed: String(e) }));
  const console: string[] = [];
  page.on("console", (m) => console.push(`${m.type()}: ${m.text()}`));
  page.on("pageerror", (e) => console.push(`pageerror: ${e.stack ?? e.message}`));
  page.on("requestfailed", (r) => console.push(`requestfailed: ${r.url()} ${r.failure()?.errorText ?? ""}`));
  const nav = await page
    .goto("http://tauri.localhost/index.html", { timeout: 15_000 })
    .then(async (res) => `goto: ${res?.status()} ${JSON.stringify(res ? await res.allHeaders() : {})} ${(await res?.body())?.length ?? 0} bytes`)
    .catch((e: unknown) => `goto failed: ${String(e)}`);
  await new Promise((r) => setTimeout(r, 5000));
  const after = await page.evaluate(() => document.documentElement.outerHTML.slice(0, 1500)).catch((e: unknown) => String(e));
  const message = [
    "the page did not render",
    `boot errors: ${JSON.stringify(before.errors)}`,
    `probe: ${JSON.stringify(probe)}`,
    `html:\n${before.html}`,
    nav,
    `console after loading again:\n${console.join("\n")}`,
    `html after loading again:\n${after}`,
  ].join("\n");
  return message;
}

/** The WebView2 processes under the app, their command lines, and the TCP ports they listen on. */
function diagnose(pid: number | undefined): string {
  if (!pid) return "no pid";
  const script = `
$all = Get-CimInstance Win32_Process
$ids = @(${pid}); $i = 0
while ($i -lt $ids.Count) { $ids += @($all | Where-Object ParentProcessId -eq $ids[$i] | ForEach-Object ProcessId); $i++ }
$all | Where-Object { $ids -contains $_.ProcessId } | ForEach-Object { "$($_.ProcessId) $($_.Name): $($_.CommandLine)" }
Get-NetTCPConnection -State Listen -LocalPort 80 -ErrorAction SilentlyContinue | ForEach-Object { "port 80 is taken: pid $($_.OwningProcess) $((Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName)" }
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess } | ForEach-Object { "listening: $($_.LocalAddress):$($_.LocalPort) pid $($_.OwningProcess)" }
`;
  try {
    return execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    return `diagnose failed: ${String(e)}`;
  }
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
