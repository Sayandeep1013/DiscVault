"use client";
import type { CSSProperties } from "react";
import { cx } from "../lib/cx";
import { formatCount } from "../lib/format";

export interface ProgressBarProps {
  /** Accessible name ("The Series upload"). */
  label: string;
  /** Pieces done and in total: the bar fills one piece at a time. */
  done?: number;
  total?: number;
  /** Or a plain fraction, 0 to 1 (still drawn in piece-sized segments). */
  value?: number;
  status?: "running" | "paused" | "failed" | "done";
  size?: "s" | "m";
  /** "piece" (marigold): pieces moving. "accent" (ultramarine): pieces stored, as in a folder's header band. */
  tone?: "piece" | "accent";
  /** Text for screen readers; default "22 of 192 pieces". */
  valueText?: string;
  className?: string;
  style?: CSSProperties;
}

/** Progress that reads as pieces landing: marigold segments on a track, filling linearly. */
export function ProgressBar({ label, done, total, value, status = "running", size = "m", tone = "piece", valueText, className, style }: ProgressBarProps) {
  const frac = total ? Math.min(1, Math.max(0, (done ?? 0) / total)) : Math.min(1, Math.max(0, value ?? 0));
  const pct = Math.round(frac * 100);
  const text = valueText ?? (total ? `${formatCount(done ?? 0)} of ${formatCount(total)} pieces` : `${pct}%`);
  // Up to 96 pieces get one cell each (the folder header band); more are drawn as a repeating segment.
  const discrete = total != null && total > 0 && total <= 96;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-valuetext={text}
      className={cx("dv-progress", `dv-progress--${size}`, `is-${status}`, tone === "accent" && "is-accent", discrete && "is-discrete", className)}
      style={style}
    >
      {discrete ? (
        Array.from({ length: total }, (_, i) => <i key={i} className={i < (done ?? 0) ? "is-filled" : undefined} />)
      ) : (
        <span className="dv-progress__fill" style={{ width: `${frac * 100}%` }} />
      )}
    </div>
  );
}
