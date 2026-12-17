/**
 * The first screen's picture, as an ordered dither: the disc in eight pieces, soft-lit from the
 * upper left with a cloudy glow round the rim, and the lifted piece (one o'clock) moving off and
 * dissolving into a drift of pixels. Pure maths, no DOM: <DitherArt> draws the cells on a canvas.
 *
 * Everything is in cells (one dot each), so the picture is the same at any size and density; the
 * noise is seeded, so it is the same on every load.
 */

export interface DitherOptions {
  /** The disc's centre, as a fraction of the width and height. */
  cx?: number;
  cy?: number;
  /** Tone multiplier: lower on light pages, where every dot is ink. */
  strength?: number;
}

/** The 8 x 8 Bayer matrix, row by row: the order the dots switch on as a tone rises. */
const BAYER8: number[] = (() => {
  let m = [[0]];
  for (let n = 1; n < 8; n *= 2) {
    const next: number[][] = [];
    for (let y = 0; y < n * 2; y++) {
      const row: number[] = [];
      for (let x = 0; x < n * 2; x++) {
        const q = [0, 2, 3, 1][(y < n ? 0 : 2) + (x < n ? 0 : 1)] as number;
        row.push(4 * (m[y % n]?.[x % n] ?? 0) + q);
      }
      next.push(row);
    }
    m = next;
  }
  return m.flat();
})();

function hash(x: number, y: number): number {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function noise(x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const s = (t: number) => t * t * (3 - 2 * t);
  const u = s(x - xi);
  const v = s(y - yi);
  const a = hash(xi, yi);
  const b = hash(xi + 1, yi);
  const c = hash(xi, yi + 1);
  const d = hash(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/** Soft cloud noise, 0..1. */
function cloud(x: number, y: number): number {
  return 0.55 * noise(x, y) + 0.3 * noise(x * 2.1 + 7, y * 2.1 + 3) + 0.15 * noise(x * 4.3 + 1, y * 4.3 + 9);
}

const smooth = (a: number, b: number, t: number) => {
  const k = Math.min(1, Math.max(0, (t - a) / (b - a)));
  return k * k * (3 - 2 * k);
};

const EIGHTH = Math.PI / 4;
const LIFTED = 1;

/** The tone (0 to 1) of every cell of a cols x rows field. */
export function ditherTone(cols: number, rows: number, o: DitherOptions = {}): (x: number, y: number) => number {
  const cx = cols * (o.cx ?? 0.46);
  const cy = rows * (o.cy ?? 0.54);
  const R = Math.min(cols * 0.42, rows * 0.36);
  const rin = R * 0.36;
  const gap = Math.max(1.2, R * 0.035);
  const liftA = -Math.PI / 2 + (LIFTED + 0.5) * EIGHTH;
  const lx = Math.cos(liftA);
  const ly = Math.sin(liftA);
  const ox = cx + lx * R * 0.17;
  const oy = cy + ly * R * 0.17;
  const ns = 1 / Math.max(6, R * 0.22);
  const strength = o.strength ?? 1;
  const fadeEdge = Math.min(cols, rows) * 0.12;

  /** Coverage (0..1, soft over a cell or so) of the ring piece under a point, and its index. */
  function piece(px: number, py: number, ccx: number, ccy: number): { cov: number; r: number; i: number } {
    const dx = px - ccx;
    const dy = py - ccy;
    const r = Math.hypot(dx, dy);
    const a = (((Math.atan2(dy, dx) + Math.PI / 2) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const i = Math.floor(a / EIGHTH);
    const da = Math.min(a - i * EIGHTH, (i + 1) * EIGHTH - a);
    const edge = Math.min(r - rin, R - r, da * r - gap / 2);
    return { cov: smooth(-0.8, 0.8, edge), r, i };
  }

  return (x: number, y: number) => {
    const px = x + 0.5;
    const py = y + 0.5;
    const n = cloud(px * ns, py * ns);
    const m = cloud(px * ns * 0.45 + 11, py * ns * 0.45 + 5);
    // the light: from the upper left, soft
    const L = Math.min(1, Math.max(0.06, 0.74 - 0.52 * (((px - cx) / R) * 0.55 + ((py - cy) / R) * 0.85)));
    // the seven pieces that stay
    const body = piece(px, py, cx, cy);
    const cov = body.i === LIFTED ? 0 : body.cov;
    const rim = 0.2 * smooth(R * 0.82, R, body.r) - 0.1 * smooth(rin * 1.35, rin, body.r);
    let t = cov * (L * (0.78 + 0.55 * (m - 0.5) + 0.3 * (n - 0.5)) + rim);
    // the lifted piece: moved out, lit, dissolving toward its outer edge
    const lifted = piece(px, py, ox, oy);
    if (lifted.i === LIFTED && lifted.cov > 0) {
      const k = smooth(R * 0.45, R * 1.05, lifted.r);
      t = Math.max(t, lifted.cov * (1 - 0.72 * k) * Math.min(1, L + 0.3) * (0.85 + 0.5 * (n - 0.5)));
    }
    // and a cloud of its pixels drifting off, up and to the right
    const qx = px - ox;
    const qy = py - oy;
    const along = qx * lx + qy * ly;
    if (along > R * 0.7) {
      const across = -qx * ly + qy * lx;
      const k = (along - R * 0.7) / R;
      const w = R * (0.2 + 0.28 * k);
      const p = smooth(0, 0.15, k) * Math.exp(-k * 2.2) * Math.exp(-(across * across) / (2 * w * w));
      t = Math.max(t, p * 0.5 * (0.3 + 1.2 * n));
    }
    // a soft glow round the rim
    const out = Math.hypot(px - cx, py - cy) - R;
    if (out > 0) t = Math.max(t, 0.3 * Math.exp(-out / (R * 0.09)) * (0.35 + 1.1 * m));
    // and nothing at the edges of the frame
    t *= smooth(0, fadeEdge, Math.min(px, py, cols - px, rows - py));
    return Math.min(0.97, Math.max(0, t * strength));
  };
}

/** The dots of a cols x rows field: 1 where a dot goes. */
export function ditherCells(cols: number, rows: number, o: DitherOptions = {}): Uint8Array {
  const tone = ditherTone(cols, rows, o);
  const out = new Uint8Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (tone(x, y) * 64 > (BAYER8[(y & 7) * 8 + (x & 7)] as number) + 0.5) out[y * cols + x] = 1;
    }
  }
  return out;
}
