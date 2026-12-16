// Smoke test of the built website: starts `next start` (apps/web), opens its pages headless with the
// API mocked in the browser, fails on page errors, and saves a screenshot of each. Runs in CI after
// `next build`; never opens a window. Usage: node scripts/shoot-site.mjs [outDir]
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const web = resolve(root, "../../apps/web");
const out = resolve(process.argv[2] ?? join(root, "site-shots"));
mkdirSync(out, { recursive: true });
const PORT = 3123;
const BASE = `http://127.0.0.1:${PORT}`;

const server = spawn(process.execPath, [join(web, "node_modules/next/dist/bin/next"), "start", "-p", String(PORT), "-H", "127.0.0.1"], {
  cwd: web,
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
  stdio: ["ignore", "inherit", "inherit"],
});

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/login`);
      if (r.ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("next start didn't answer");
}

const ME_IN = { authenticated: true, userId: "100000000000000001", username: "sayan", avatarUrl: null, hasBotConfig: false, hasWebhookVault: true, hasVault: true, hasServers: true, vault: null, uploadLimitBytes: 104857600 };
const ME_OUT = { authenticated: false };
const SERVERS = [
  { id: "sp_sayanvault01", guildId: "111", name: "Sayan's vault", role: "owner", canUpload: true, canUploadFromWeb: true, memberCount: 4, fileCount: 341, totalBytes: 231928233984 },
  { id: "sp_filmnight001", guildId: "222", name: "Film Night", role: "member", canUpload: false, canUploadFromWeb: false, memberCount: 3, fileCount: 3, totalBytes: 16428249907 },
];

/** Answers the API the way the server would, per page. */
function mocks(signedIn) {
  return {
    "/api/auth/me": signedIn ? ME_IN : ME_OUT,
    "/api/health": { ok: true, ts: Date.now() },
    "/api/v2/servers": signedIn ? { servers: SERVERS } : { error: "Not signed in" },
    "/api/user/bot-config": { configured: true, vault: { guildId: "111", channelId: "333", connectedAt: "2026-12-01T10:00:00.000Z" }, servers: [] },
    "/api/v2/invites/AbCd1234efgh": { server: { name: "Film Night", ownerName: "Rohit Das", memberCount: 3, fileCount: 1204 } },
    "/api/v2/folders": { folders: [] },
    "/api/v2/files": { files: [] },
    "/api/files": { files: [] },
    "/api/v2/trash": { files: [], folders: [] },
    // POST /api/config: an old DISCVAULT: share code, decoded (its server is Sayan's vault, guild 111)
    "/api/config": { ok: true, serverConfig: { guildId: "111", vaultChannelIds: ["333", "334"], manifestChannelId: "335" } },
  };
}

const PAGES = [
  { name: "login", path: "/login", signedIn: false },
  { name: "login-error", path: "/login?error=discord_busy&wait=3", signedIn: false },
  { name: "home-signed-out", path: "/", signedIn: false },
  { name: "setup", path: "/setup", signedIn: true },
  { name: "settings", path: "/settings", signedIn: true },
  { name: "settings-drives", path: "/settings/drives", signedIn: true },
  { name: "settings-connect-error", path: "/settings/drives?connect_error=access_denied", signedIn: true },
  { name: "help", path: "/help", signedIn: true },
  { name: "join", path: "/join/AbCd1234efgh", signedIn: false },
  { name: "cli-success", path: "/auth/cli-success", signedIn: false },
  { name: "codes", path: "/codes", signedIn: true },
  // Back from sign-in with a code kept in the tab: it is checked again, and it's one of your drives.
  { name: "codes-found", path: "/codes", signedIn: true, session: { dv_old_code: "DISCVAULT:eyJndWlsZElkIjoiMTExIn0=" } },
];

const errors = [];
let browser;
try {
  await waitForServer();
  browser = await chromium.launch();
  for (const p of PAGES) {
    for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      page.on("pageerror", (e) => errors.push(`${p.name} (${theme}): ${e}`));
      // The pages read the theme the drive saved.
      await page.addInitScript((t) => window.localStorage.setItem("dv-theme", t), theme);
      if (p.session) await page.addInitScript((kv) => Object.entries(kv).forEach(([k, v]) => sessionStorage.setItem(k, v)), p.session);
      const answers = mocks(p.signedIn);
      await page.route("**/api/**", (route) => {
        const url = new URL(route.request().url());
        const body = answers[url.pathname];
        if (body === undefined) return route.fulfill({ status: 404, json: { error: "Not mocked" } });
        const status = body && typeof body === "object" && "error" in body ? 401 : 200;
        return route.fulfill({ status, json: body });
      });
      const res = await page.goto(`${BASE}${p.path}`, { waitUntil: "networkidle" });
      if (!res || res.status() >= 400) errors.push(`${p.name}: HTTP ${res?.status()}`);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(700);
      await page.screenshot({ path: join(out, `${p.name}-${theme}.png`) });
      await page.close();
    }
  }
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
if (errors.length) {
  console.error(`Page errors:\n${errors.join("\n")}`);
  process.exit(1);
}
console.log(`screenshots in ${out}`);
