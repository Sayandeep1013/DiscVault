/**
 * The DiscVault mark: a disc cut into eight pieces, with one piece lifted out.
 * The same geometry draws the <DiscMark> component and the files in assets/brand (scripts/brand.ts).
 *
 * Drawn on a 32 x 32 box centred at (16, 16). Piece 0 starts at 12 o'clock; piece 1 (one o'clock
 * to half past one) is the lifted one, pushed outward along its own middle.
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
}

/** The mockup's mark: used from 24 px up. */
export const DISC_STANDARD: DiscGeometry = { outer: 13.5, inner: 5.2, gap: 0.09, lift: 2.2, lifted: 1 };

/**
 * Tuned for 16-20 px (favicons, the 16 px icon): a smaller hole, wider gaps and a bigger lift,
 * so the eight cuts and the lifted piece still read when each piece is only a few pixels wide.
 */
export const DISC_SMALL: DiscGeometry = { outer: 13.6, inner: 4.2, gap: 0.2, lift: 2.6, lifted: 1 };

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

/** The eight pieces as path data, in the 32 x 32 box (shifted by `offset` if the box is padded). */
export function discPieces(g: DiscGeometry = DISC_STANDARD, offset = 0, scale = 1): DiscPiece[] {
  const n = 8;
  const out: DiscPiece[] = [];
  const c = 16 * scale + offset;
  for (let i = 0; i < n; i++) {
    const a0 = -Math.PI / 2 + (i * 2 * Math.PI) / n + g.gap / 2;
    const a1 = a0 + (2 * Math.PI) / n - g.gap;
    const mid = (a0 + a1) / 2;
    const lift = i === g.lifted ? g.lift * scale : 0;
    out.push({
      d: ringSegment(c + lift * Math.cos(mid), c + lift * Math.sin(mid), g.inner * scale, g.outer * scale, a0, a1),
      index: i,
      lifted: i === g.lifted,
    });
  }
  return out;
}
