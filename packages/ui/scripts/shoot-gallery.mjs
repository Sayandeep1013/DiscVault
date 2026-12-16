// Headless screenshots of the built gallery (dist-gallery/index.html) for review. Runs in CI.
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  for (const theme of ["light", "dark"]) {
    await page.goto(`${url}?theme=${theme}&reduce`);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(out, `gallery-${theme}-full.png`), fullPage: true });
    const ids = await page.$$eval(".g-col .g-sec", (els) => els.map((e) => e.id));
    for (const id of ids) {
      const el = await page.$(`.g-col #${id}`);
      if (el) await el.screenshot({ path: join(out, `${theme}-${id}.png`) });
    }
    const frame = await page.$(`#composed-${theme}`);
    if (frame) await frame.screenshot({ path: join(out, `composed-${theme}.png`) });

    // Open states: the Upload menu in the composed screen, the context menu, a dialog.
    await page.click(`#composed-${theme} button:has-text("Upload")`);
    await page.waitForTimeout(250);
    if (frame) await frame.screenshot({ path: join(out, `composed-${theme}-menu.png`) });
    await page.keyboard.press("Escape");
    const target = await page.$(".g-col .g-ctx");
    if (target) {
      await target.scrollIntoViewIfNeeded();
      await target.click({ button: "right" });
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(out, `${theme}-context-menu.png`) });
      await page.keyboard.press("Escape");
    }
    const ren = await page.$('.g-col button:has-text("Rename…")');
    if (ren) {
      await ren.scrollIntoViewIfNeeded();
      await ren.click();
      await page.waitForTimeout(350);
      await page.screenshot({ path: join(out, `${theme}-dialog.png`) });
      await page.keyboard.press("Escape");
    }
  }

  // Both themes side by side, as the gallery opens by default.
  await page.setViewportSize({ width: 1800, height: 1000 });
  await page.goto(`${url}?reduce`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(out, "gallery-both-top.png") });
} finally {
  await browser.close();
}
if (errors.length) {
  console.error(`Page errors:\n${errors.join("\n")}`);
  process.exit(1);
}
console.log(`screenshots in ${out}`);
