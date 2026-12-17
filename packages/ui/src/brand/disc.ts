/**
 * The DiscVault mark: a disc cut into eight pieces, with one piece lifting off and breaking into
 * pixels (an ordered dither). The same geometry draws the <DiscMark> component and every file in
 * assets/brand (scripts/brand.ts), so this module is the one source of the logo.
 *
 * Two drawings:
 * - the standard mark (20 px and up), vector, on a 32 x 32 box centred at (16, 16): seven solid
 *   pieces and the lifted one as square dots on a one-unit grid, dense at the hole and thinning out
 *   past the rim;
 * - the pixel mark (16 px: favicons, the tray), drawn cell by cell on a 16 x 16 grid so every
 *   cut lands on a whole pixel: the disc is 13 cells across, the cuts are empty rows, columns and
 *   diagonals, and the lifted piece is a checkerboard moved one cell up and right.
 */

export interface DiscGeometry {
  /** Outer radius of the ring. */
  outer: number;
  /** Inner radius (the hole). */
  inner: number;
  /** The gap between pieces, in radians. */
  gap: number;
  /** How far the lifted piece moves out, in box units. */
  lift: number;
  /** Which piece is lifted (0 = twelve o'clock, clockwise). */
  lifted: number;
  /** How far past the rim the lifted piece's dots reach, in box units. */
  trail: number;
}

/** The standard mark. */
export const DISC_STANDARD: DiscGeometry = { outer: 13.5, inner: 5.2, gap: 0.09, lift: 1, lifted: 1, trail: 3 };

const f = (v: number) => (Math.abs(v) < 0.005 ? "0" : v.toFixed(2).replace(/\.?0+$/, ""));

function ringSegment(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const p = (r: number, a: number) => `${f(cx + r * Math.cos(a))} ${f(cy + r * Math.sin(a))}`;
  return `M${p(r1, a0)}A${f(r1)} ${f(r1)} 0 0 1 ${p(r1, a1)}L${p(r0, a1)}A${f(r0)} ${f(r0)} 0 0 0 ${p(r0, a0)}Z`;
}

export interface DiscPiece {
  /** SVG path data in the 32 x 32 box. */
  d: string;
  index: number;
  lifted: boolean;
}

const pieceAngles = (g: DiscGeometry, i: number) => {
  const a0 = -Math.PI / 2 + (i * 2 * Math.PI) / 8 + g.gap / 2;
  const a1 = a0 + (2 * Math.PI) / 8 - g.gap;
  return { a0, a1, mid: (a0 + a1) / 2 };
};

/**
 * The eight pieces as solid path data, in the 32 x 32 box (scaled by `scale` about the box's
 * top-left, then shifted by `offset`). The lifted one is moved out; the mark draws it as dots
 * (liftedDots) instead.
 */
export function discPieces(g: DiscGeometry = DISC_STANDARD, offset = 0, scale = 1): DiscPiece[] {
  const out: DiscPiece[] = [];
  const c = 16 * scale + offset;
  for (let i = 0; i < 8; i++) {
    const { a0, a1, mid } = pieceAngles(g, i);
    const lift = i === g.lifted ? g.lift * scale : 0;
    out.push({
      d: ringSegment(c + lift * Math.cos(mid), c + lift * Math.sin(mid), g.inner * scale, g.outer * scale, a0, a1),
      index: i,
      lifted: i === g.lifted,
    });
  }
  return out;
}

/** The 4 x 4 Bayer matrix: the order the dots switch on as a tone gets darker. */
const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/**
 * The lifted piece as dots: square dots on the box's one-unit grid (so they land on whole pixels at
 * 32, 64, 128 and 256 px), switched on by an ordered dither of a tone that is solid at the hole and
 * fades to nothing `trail` units past the rim. Path data in the same box as discPieces.
 */
export function liftedDots(g: DiscGeometry = DISC_STANDARD, offset = 0, scale = 1, box = 32, dot = 0.8): string {
  const { a0, a1, mid } = pieceAngles(g, g.lifted);
  const c = 16 * scale + offset;
  const cx = c + g.lift * scale * Math.cos(mid);
  const cy = c + g.lift * scale * Math.sin(mid);
  const r0 = g.inner * scale;
  const r1 = (g.outer + g.trail) * scale;
  const span = r1 - r0;
  const inset = (1 - dot) / 2;
  const parts: string[] = [];
  for (let y = 0; y < box; y++) {
    for (let x = 0; x < box; x++) {
      const px = x + 0.5 - cx;
      const py = y + 0.5 - cy;
      const r = Math.hypot(px, py);
      if (r < r0 || r > r1) continue;
      let a = Math.atan2(py, px);
      while (a < a0) a += 2 * Math.PI;
      if (a > a1) continue;
      const t = (r - r0) / span;
      const tone = 1 - 0.95 * t * t * (3 - 2 * t);
      if ((BAYER4[(y % 4) * 4 + (x % 4)] as number) + 0.5 < tone * 16) {
        parts.push(`M${f(x + inset)} ${f(y + inset)}h${f(dot)}v${f(dot)}h-${f(dot)}z`);
      }
    }
  }
  return parts.join("");
}

/** The pixel mark's cells: 13 across, placed at (1, 2) in a 16 x 16 grid; the lifted piece at (+1, -1). */
export function pixelCells(): { x: number; y: number; lifted: boolean }[] {
  const n = 13;
  const c = 6;
  const cells: { x: number; y: number; lifted: boolean }[] = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const dx = x - c;
      const dy = y - c;
      const r = Math.hypot(dx, dy);
      if (r <= 2.6 || r > 6.6) continue;
      if (dx === 0 || dy === 0 || dx === dy || dx === -dy) continue; // the eight cuts
      const a = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
      const lifted = Math.floor(a / 45) === DISC_STANDARD.lifted;
      const gx = x + 1 + (lifted ? 1 : 0);
      const gy = y + 2 - (lifted ? 1 : 0);
      if (lifted && (gx + gy) % 2 === 1) continue; // the lifted piece, dithered: a checkerboard
      cells.push({ x: gx, y: gy, lifted });
    }
  }
  return cells;
}

/** The pixel mark as path data on a 16 x 16 box: the body, and the lifted piece's cells. */
export function pixelMark(): { body: string; lifted: string } {
  const cell = (p: { x: number; y: number }) => `M${p.x} ${p.y}h1v1h-1z`;
  const cells = pixelCells();
  return {
    body: cells.filter((p) => !p.lifted).map(cell).join(""),
    lifted: cells.filter((p) => p.lifted).map(cell).join(""),
  };
}
