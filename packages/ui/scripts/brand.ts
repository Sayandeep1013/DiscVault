/**
 * Generates the brand files in assets/brand from the mark's geometry (src/brand/disc.ts, the one
 * source of the logo): SVG marks, the app icon, PNG sizes, Windows .ico files (16-256 px), the
 * favicon set, and the desktop app's icons (apps/desktop: the Tauri shell's icon.ico and the
 * classic app's .ico, .png and raw 64 px window icon).
 *   pnpm --filter @discvault/ui brand          write everything
 *   pnpm --filter @discvault/ui brand:check    fail if the SVGs on disk differ from the geometry
 * PNG and ICO need @resvg/resvg-js (a dev dependency). CI runs this; the laptop doesn't have to.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DISC_STANDARD, discPieces, liftedDots, pixelMark } from "../src/brand/disc";

// The Pieces look: monochrome. The lifted piece is the same ink, dithered: no grey, no hue.
const INK = "#0A0A0A";
const PAPER = "#F2F2EE";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const customOut = process.argv.find((a) => a.startsWith("--out="))?.slice(6);
const outDir = customOut ?? join(root, "assets", "brand");
const check = process.argv.includes("--check");

const head = (box: number, title: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}" width="${box}" height="${box}" role="img" aria-label="${title}">\n  <title>${title}</title>\n`;

/** The standard mark: seven solid pieces, the lifted one as dots, all in one colour. */
function mark(colour: string): string {
  const paths = discPieces(DISC_STANDARD)
    .filter((p) => !p.lifted)
    .map((p) => `  <path d="${p.d}" fill="${colour}"/>`);
  paths.push(`  <path d="${liftedDots(DISC_STANDARD)}" fill="${colour}"/>`);
  return `${head(32, "DiscVault")}${paths.join("\n")}\n</svg>\n`;
}

/** The pixel mark (16 px), cell by cell, kept sharp. */
function pixelSvg(colour: string, tile: boolean): string {
  const { body, lifted } = pixelMark();
  const bg = tile ? `  <rect width="16" height="16" rx="3" fill="${INK}"/>\n` : "";
  return `${head(16, "DiscVault")}${bg}  <path d="${body}${lifted}" fill="${colour}" shape-rendering="crispEdges"/>\n</svg>\n`;
}

/** The app icon: an ink rounded tile with the reverse mark. */
function appIcon(scale: number, rx: number, square = false): string {
  const off = 16 - 16 * scale;
  const paths = discPieces(DISC_STANDARD, off, scale)
    .filter((p) => !p.lifted)
    .map((p) => `  <path d="${p.d}" fill="${PAPER}"/>`);
  paths.push(`  <path d="${liftedDots(DISC_STANDARD, off, scale)}" fill="${PAPER}"/>`);
  const tile = square ? `<rect width="32" height="32" fill="${INK}"/>` : `<rect width="32" height="32" rx="${rx}" fill="${INK}"/>`;
  return `${head(32, "DiscVault")}  ${tile}\n${paths.join("\n")}\n</svg>\n`;
}

const svgs: Record<string, string> = {
  "mark-colour.svg": mark(INK),
  "mark-reverse.svg": mark(PAPER),
  "mark-ink.svg": mark(INK),
  "mark-mono.svg": mark("currentColor"),
  "mark-small.svg": pixelSvg(INK, false),
  "mark-small-reverse.svg": pixelSvg(PAPER, false),
  "app-icon.svg": appIcon(0.8, 7.5),
  "app-icon-small.svg": pixelSvg(PAPER, true),
  "favicon.svg": pixelSvg(PAPER, true),
};

if (check) {
  const stale = Object.entries(svgs).filter(([name, svg]) => {
    try {
      return readFileSync(join(outDir, name), "utf8") !== svg;
    } catch {
      return true;
    }
  });
  if (stale.length) {
    console.error(`Out of date (run pnpm --filter @discvault/ui brand): ${stale.map(([n]) => n).join(", ")}`);
    process.exit(1);
  }
  console.log("brand SVGs match the geometry");
  process.exit(0);
}

mkdirSync(outDir, { recursive: true });
for (const [name, svg] of Object.entries(svgs)) writeFileSync(join(outDir, name), svg);

const { Resvg } = await import("@resvg/resvg-js");
const png = (svg: string, size: number) =>
  Buffer.from(new Resvg(svg, { fitTo: { mode: "width", value: size }, background: "rgba(0,0,0,0)" }).render().asPng());

/** The right drawing for a pixel size: the pixel mark at 16 px, the standard one above. */
const iconAt = (size: number) => (size <= 16 ? svgs["app-icon-small.svg"] : svgs["app-icon.svg"]) as string;

/** A .ico holding PNG images (supported by Windows Vista and later, at every size). */
function ico(sizes: number[]): Buffer {
  const images = sizes.map((s) => png(iconAt(s), s));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  const dir = Buffer.alloc(16 * sizes.length);
  let offset = 6 + dir.length;
  sizes.forEach((s, i) => {
    const img = images[i] as Buffer;
    const at = i * 16;
    dir.writeUInt8(s >= 256 ? 0 : s, at);
    dir.writeUInt8(s >= 256 ? 0 : s, at + 1);
    dir.writeUInt8(0, at + 2);
    dir.writeUInt8(0, at + 3);
    dir.writeUInt16LE(1, at + 4);
    dir.writeUInt16LE(32, at + 6);
    dir.writeUInt32LE(img.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += img.length;
  });
  return Buffer.concat([header, dir, ...images]);
}

const pngDir = join(outDir, "png");
mkdirSync(pngDir, { recursive: true });
for (const s of [16, 20, 24, 32, 40, 48, 64, 96, 128, 256, 512]) writeFileSync(join(pngDir, `app-icon-${s}.png`), png(iconAt(s), s));
for (const s of [64, 128, 256, 512]) writeFileSync(join(pngDir, `mark-colour-${s}.png`), png(svgs["mark-colour.svg"] as string, s));
writeFileSync(join(outDir, "discvault.ico"), ico([16, 20, 24, 32, 40, 48, 64, 96, 128, 256]));
writeFileSync(join(outDir, "favicon.ico"), ico([16, 32, 48]));
writeFileSync(join(outDir, "favicon-16.png"), png(iconAt(16), 16));
writeFileSync(join(outDir, "favicon-32.png"), png(iconAt(32), 32));
writeFileSync(join(outDir, "apple-touch-icon.png"), png(appIcon(0.72, 0, true), 180));
writeFileSync(join(outDir, "icon-192.png"), png(svgs["app-icon.svg"] as string, 192));
writeFileSync(join(outDir, "icon-512.png"), png(svgs["app-icon.svg"] as string, 512));
writeFileSync(
  join(outDir, "site.webmanifest"),
  `${JSON.stringify(
    {
      name: "DiscVault",
      short_name: "DiscVault",
      icons: [
        { src: "icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "icon-512.png", sizes: "512x512", type: "image/png" },
      ],
      theme_color: INK,
      background_color: "#FCFCFB",
      display: "standalone",
    },
    null,
    2
  )}\n`
);

// Copies in the apps, when writing into the repo (not with --out).
const apps = join(root, "..", "..", "apps");
const web = join(apps, "web", "src", "app");
if (!customOut && existsSync(web)) {
  // Next serves these as the site's favicon and Apple touch icon.
  writeFileSync(join(web, "icon.svg"), svgs["favicon.svg"] as string);
  writeFileSync(join(web, "favicon.ico"), readFileSync(join(outDir, "favicon.ico")));
  writeFileSync(join(web, "apple-icon.png"), readFileSync(join(outDir, "apple-touch-icon.png")));
}
const desktop = join(apps, "desktop", "crates");
if (!customOut && existsSync(desktop)) {
  // The Tauri app's exe, window and tray icon, and the classic app's exe icon (build.rs).
  const appIco = readFileSync(join(outDir, "discvault.ico"));
  writeFileSync(join(desktop, "shell", "icons", "icon.ico"), appIco);
  writeFileSync(join(desktop, "app", "assets", "icon", "discvault.ico"), appIco);
  writeFileSync(join(desktop, "app", "assets", "icon", "discvault.png"), png(iconAt(256), 256));
  // The classic app's window and tray icon: 64 x 64 RGBA, no header.
  const { Resvg: R } = await import("@resvg/resvg-js");
  const raw = new R(iconAt(64), { fitTo: { mode: "width", value: 64 }, background: "rgba(0,0,0,0)" }).render();
  writeFileSync(join(desktop, "app", "assets", "icon", "window-64.rgba"), Buffer.from(raw.pixels));
}
console.log(`brand files written to ${outDir}`);
