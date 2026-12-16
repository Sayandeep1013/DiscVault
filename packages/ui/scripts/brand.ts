/**
 * Generates the G3 brand files in assets/brand from the mark's geometry (src/brand/disc.ts):
 * SVG marks, the app icon, PNG sizes, a Windows .ico (16-256 px) and a favicon set.
 *   pnpm --filter @discvault/ui brand          write everything
 *   pnpm --filter @discvault/ui brand:check    fail if the SVGs on disk differ from the geometry
 * PNG and ICO need @resvg/resvg-js (a dev dependency); CI runs this, the laptop doesn't have to.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DISC_SMALL, DISC_STANDARD, type DiscGeometry, discPieces } from "../src/brand/disc";

// The Pieces look: monochrome. The lifted piece is the same ink, lighter (38% over the page).
const INK = "#0A0A0A";
const PAPER = "#F2F2EE";
const LIFT_ON_PAPER = "#A0A09E";
const LIFT_ON_INK = "#62625F";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.argv.find((a) => a.startsWith("--out="))?.slice(6) ?? join(root, "assets", "brand");
const check = process.argv.includes("--check");

function mark(g: DiscGeometry, pc: string, lift: string, title: string): string {
  const paths = discPieces(g)
    .map((p) => `  <path d="${p.d}" fill="${p.lifted ? lift : pc}"/>`)
    .join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32" role="img" aria-label="${title}">\n  <title>${title}</title>\n${paths}\n</svg>\n`;
}

/** The app icon: an ink rounded tile with the reverse mark. */
function appIcon(g: DiscGeometry, scale: number, rx: number, square = false): string {
  const off = 16 - 16 * scale;
  const paths = discPieces(g, off, scale)
    .map((p) => `  <path d="${p.d}" fill="${p.lifted ? LIFT_ON_INK : PAPER}"/>`)
    .join("\n");
  const tile = square ? `<rect width="32" height="32" fill="${INK}"/>` : `<rect width="32" height="32" rx="${rx}" fill="${INK}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32" role="img" aria-label="DiscVault">\n  <title>DiscVault</title>\n  ${tile}\n${paths}\n</svg>\n`;
}

const svgs: Record<string, string> = {
  "mark-colour.svg": mark(DISC_STANDARD, INK, LIFT_ON_PAPER, "DiscVault"),
  "mark-reverse.svg": mark(DISC_STANDARD, PAPER, LIFT_ON_INK, "DiscVault"),
  "mark-ink.svg": mark(DISC_STANDARD, INK, LIFT_ON_PAPER, "DiscVault"),
  "mark-mono.svg": mark(DISC_STANDARD, "currentColor", "currentColor", "DiscVault"),
  "mark-small.svg": mark(DISC_SMALL, INK, LIFT_ON_PAPER, "DiscVault"),
  "mark-small-reverse.svg": mark(DISC_SMALL, PAPER, LIFT_ON_INK, "DiscVault"),
  "app-icon.svg": appIcon(DISC_STANDARD, 0.8, 7.5),
  "app-icon-small.svg": appIcon(DISC_SMALL, 0.92, 6),
  "favicon.svg": appIcon(DISC_SMALL, 0.92, 6),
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

/** The right drawing for a pixel size: the small geometry up to 24 px. */
const iconAt = (size: number) => (size <= 24 ? svgs["app-icon-small.svg"] : svgs["app-icon.svg"]) as string;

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
writeFileSync(join(outDir, "apple-touch-icon.png"), png(appIcon(DISC_STANDARD, 0.72, 0, true), 180));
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
console.log(`brand files written to ${outDir}`);
