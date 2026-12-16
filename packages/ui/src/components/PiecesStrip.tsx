"use client";
import type { CSSProperties } from "react";
import { cx } from "../lib/cx";
import type { PieceState } from "../lib/files";
import { formatCount, plural } from "../lib/format";

export interface PiecesStripProps {
  /** How many pieces (all stored). Ignored when `states` is given. */
  total?: number;
  /** The state of each piece while it moves: done, pending or failed. */
  states?: readonly PieceState[];
  /**
   * ticks: one thin tick per 9 MB piece (file rows).
   * blocks: one block per file (folder rows).
   * map: every piece as a square (the details panel's piece map, on ink).
   */
  variant?: "ticks" | "blocks" | "map";
  /** quiet: stored pieces are grey and light up marigold on row hover or selection. live: coloured by state. */
  tone?: "quiet" | "live";
  /** Draw at most this many; the rest show as "+N". */
  max?: number;
  /** Accessible description. Default: "69 pieces", or "40 of 69 pieces done, 2 failed". */
  label?: string;
  className?: string;
  style?: CSSProperties;
}

/** A file's 9 MB pieces, the thing only DiscVault shows. */
export function PiecesStrip({ total, states, variant = "ticks", tone, max, label, className, style }: PiecesStripProps) {
  const n = states ? states.length : Math.max(0, total ?? 0);
  const cap = max ?? (variant === "ticks" ? 60 : variant === "blocks" ? 48 : 600);
  const shown = Math.min(n, cap);
  const t = tone ?? (states ? "live" : "quiet");
  let done = n;
  let failed = 0;
  if (states) {
    done = 0;
    for (const s of states) {
      if (s === "done") done++;
      else if (s === "failed") failed++;
    }
  }
  const unit = variant === "blocks" ? "file" : "piece";
  const name =
    label ??
    (states
      ? `${formatCount(done)} of ${plural(n, unit)} done${failed ? `, ${formatCount(failed)} failed` : ""}`
      : plural(n, unit));
  const cells = [];
  for (let i = 0; i < shown; i++) cells.push(<i key={i} data-s={states ? states[i] : "done"} />);
  return (
    <span role="img" aria-label={name} className={cx("dv-strip", `dv-strip--${variant}`, `is-${t}`, className)} style={style}>
      {cells}
      {n > shown ? <b className="dv-strip__more">+{formatCount(n - shown)}</b> : null}
    </span>
  );
}
