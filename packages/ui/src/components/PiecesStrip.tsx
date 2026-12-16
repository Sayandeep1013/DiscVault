"use client";
import type { CSSProperties, ReactNode } from "react";
import { cx } from "../lib/cx";
import type { PieceState } from "../lib/files";
import { formatCount, plural } from "../lib/format";

export interface PiecesStripProps {
  /** How many pieces (all stored). Ignored when `states` is given. */
  total?: number;
  /** The state of each piece while it moves: done, active (in flight), pending or failed. */
  states?: readonly PieceState[];
  /**
   * ticks: the reel. A clear leader, then one frame per 9 MB piece, counted in tens (file rows, uploads).
   * blocks: one frame per file (folder rows).
   * map: the contact sheet. Rows of twenty frames split into two tens, each row labelled with its first piece
   * (the details panel).
   */
  variant?: "ticks" | "blocks" | "map";
  /** quiet: frames are grey at rest and ink in on row hover or selection. live: drawn by state. */
  tone?: "quiet" | "live";
  /** Draw at most this many frames. A longer reel fades out at the end; the count beside it says the rest. */
  max?: number;
  /** Accessible description. Default: "69 pieces", or "40 of 69 pieces done, 2 failed". */
  label?: string;
  className?: string;
  style?: CSSProperties;
}

/**
 * A file's 9 MB pieces drawn as a reel, the thing only DiscVault shows. Every tenth frame is taller,
 * like a footage counter, so "21" reads as two full tens and one frame without counting.
 */
export function PiecesStrip({ total, states, variant = "ticks", tone, max, label, className, style }: PiecesStripProps) {
  const n = states ? states.length : Math.max(0, total ?? 0);
  const cap = max ?? (variant === "ticks" ? 36 : variant === "blocks" ? 24 : 600);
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
  const frame = (i: number) => (
    <i key={i} data-s={states ? states[i] : "done"} data-group={variant !== "map" && (i + 1) % 10 === 0 ? "" : undefined} />
  );

  let body: ReactNode;
  if (variant === "map") {
    const rows: ReactNode[] = [];
    for (let r = 0; r * 20 < shown; r++) {
      const cells = [];
      for (let i = r * 20; i < Math.min(shown, r * 20 + 20); i++) cells.push(frame(i));
      rows.push(
        <span key={r} className="dv-strip__row">
          <b className="dv-strip__n" aria-hidden="true">
            {formatCount(r * 20 + 1)}
          </b>
          {cells}
        </span>
      );
    }
    body = rows;
  } else {
    const cells = [];
    for (let i = 0; i < shown; i++) cells.push(frame(i));
    body = (
      <>
        {variant === "ticks" ? <b className="dv-strip__leader" aria-hidden="true" /> : null}
        {cells}
      </>
    );
  }
  return (
    <span
      role="img"
      aria-label={name}
      className={cx("dv-strip", `dv-strip--${variant}`, `is-${t}`, n > shown && "is-cut", className)}
      style={style}
    >
      {body}
    </span>
  );
}
