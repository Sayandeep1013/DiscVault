// Headless screenshots of every scene in the built screens gallery (dist-gallery/index.html), at
// 1280 x 800, for review against docs/redesign/design/shots/. Runs in CI; never opens a window.
// Usage: node scripts/shoot-gallery.mjs [outDir]
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(root, "gallery-shots"));
mkdirSync(out, { recursive: true });
const url = pathToFileURL(join(root, "dist-gallery", "index.html")).href;

const browser = await chromium.launch();
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  page.on("pageerror", (e) => errors.push(`${page.url()}: ${e}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${page.url()}: ${m.text()}`));

  await page.goto(url);
  const scenes = await page.evaluate(() => window.__SCENES ?? []);
  if (!scenes.length) throw new Error("The gallery listed no scenes");
  await page.screenshot({ path: join(out, "index.png"), fullPage: true });

  // Every scene in its own theme, then the rest in dark too.
  const dark = new Set(["drive-session", "drive-top", "trash", "upload-confirm", "members", "firstrun", "connecting", "transfers"]);
  for (const s of scenes) {
    for (const theme of ["", ...(dark.has(s.id) ? ["dark"] : [])]) {
      await page.goto(`${url}?scene=${s.id}${theme ? `&theme=${theme}` : ""}&reduce`);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForFunction(() => window.__READY === true, null, { timeout: 10_000 }).catch(() => errors.push(`${s.id}: never ready`));
      await page.waitForTimeout(s.id === "transfers" ? 1600 : 400);
      await page.screenshot({ path: join(out, `${s.id}${theme ? `-${theme}` : ""}.png`) });
    }
  }

  // Narrow window: the rail becomes a drawer.
  await page.setViewportSize({ width: 760, height: 900 });
  await page.goto(`${url}?scene=drive-session&reduce`);
  await page.waitForFunction(() => window.__READY === true, null, { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(out, "narrow.png") });

  // A phone (390 x 844, touch, no hover): nothing may sit off-screen or scroll sideways (WCAG 1.4.10).
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const p2 = await phone.newPage();
  p2.on("pageerror", (e) => errors.push(`phone ${p2.url()}: ${e}`));
  for (const id of ["drive-top", "drive-session", "recent", "drive-grid"]) {
    await p2.goto(`${url}?scene=${id}&reduce`);
    await p2.waitForFunction(() => window.__READY === true, null, { timeout: 10_000 }).catch(() => errors.push(`phone ${id}: never ready`));
    await p2.waitForTimeout(400);
    const wide = await p2.evaluate(() => {
      const out = [];
      const check = (sel) => {
        for (const el of document.querySelectorAll(sel)) {
          if (el.scrollWidth > el.clientWidth + 1) out.push(`${sel} is ${el.scrollWidth}px in ${el.clientWidth}px`);
        }
      };
      check(".dv-app__top");
      check(".dv-filelist__scroller");
      check(".dv-app__main");
      for (const el of document.querySelectorAll(".dv-app__top button")) {
        const r = el.getBoundingClientRect();
        if (r.right > window.innerWidth + 1 || r.left < -1) out.push(`a top-bar button sits off-screen at x=${Math.round(r.left)}`);
        if (r.width < 43.5 || r.height < 43.5) out.push(`a top-bar button is ${Math.round(r.width)}x${Math.round(r.height)} on touch`);
      }
      return out;
    });
    for (const w of wide) errors.push(`phone ${id}: ${w}`);
    await p2.screenshot({ path: join(out, `phone-${id}.png`) });
  }
  // The drawer, open.
  await p2.goto(`${url}?scene=drive-session&reduce`);
  await p2.waitForFunction(() => window.__READY === true, null, { timeout: 10_000 }).catch(() => {});
  await p2.getByRole("button", { name: "Folders and drives" }).tap();
  await p2.waitForTimeout(400);
  await p2.screenshot({ path: join(out, "phone-drawer.png") });
  await phone.close();
} finally {
  await browser.close();
}
if (errors.length) {
  console.error(`Page errors:\n${errors.join("\n")}`);
  process.exit(1);
}
console.log(`screenshots in ${out}`);
