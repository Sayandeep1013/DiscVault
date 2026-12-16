"use client";
import { type CSSProperties, isValidElement, type ReactNode } from "react";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import { DiscMark } from "./DiscMark";
import { Icon } from "./Icon";
import { Spinner } from "./Spinner";

/* ---------------------------------------------------------------- Skeleton */

export interface SkeletonProps {
  width?: number | string;
  height?: number | string;
  radius?: number | string;
  /** Position in a list, for the staggered shimmer. */
  index?: number;
  className?: string;
}

/** A placeholder bar that shimmers while content loads (instead of a spinner). */
export function Skeleton({ width = "100%", height = 10, radius, index = 0, className }: SkeletonProps) {
  return (
    <span
      aria-hidden="true"
      className={cx("dv-skel dv-loop", className)}
      style={{ width, height, borderRadius: radius, "--i": index } as CSSProperties}
    />
  );
}

/** A column of the file list, for skeleton rows that line up with the real ones. */
export type SkeletonColumn = "name" | "location" | "pieces" | "size" | "modified" | "uploader" | "more";

export interface SkeletonRowsProps {
  rows?: number;
  label?: string;
  /** The list's grid template, so the skeleton's columns are the real ones. */
  template?: string;
  /** The list's columns, in order (after the checkbox column). */
  columns?: readonly SkeletonColumn[];
}

/**
 * Skeleton catalogue entries for a folder's first load: rows at the real height and columns, each with a
 * name bar, an empty reel (a leader and open frames) and size and date bars, under one shimmer.
 * Nothing shows for the first 150 ms, so fast loads never flash.
 */
export function SkeletonRows({ rows = 7, label = "Loading files", template, columns }: SkeletonRowsProps) {
  const cols = columns ?? ["name", "pieces", "size", "modified"];
  return (
    <div className="dv-skel-rows" role="status" aria-label={label} aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
        <div key={i} className="dv-skel-row" style={template ? { gridTemplateColumns: template } : undefined}>
          <span />
          {cols.map((col) => {
            if (col === "name") return <Skeleton key={col} width={`${30 + ((i * 37) % 44)}%`} index={i} />;
            if (col === "location") return <Skeleton key={col} width={`${40 + ((i * 23) % 40)}%`} index={i} />;
            if (col === "pieces")
              return <span key={col} className="dv-skel-reel dv-loop" style={{ "--n": 4 + ((i * 13) % 29) } as CSSProperties} />;
            if (col === "size") return <Skeleton key={col} width={44} index={i} className="dv-skel-row__end" />;
            if (col === "modified") return <Skeleton key={col} width={52} index={i} />;
            return <span key={col} />;
          })}
        </div>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------- EmptyState */

export interface EmptyStateProps {
  /**
   * "reel" (default): an empty reel waiting for its first frame (an empty drive or folder).
   * "disc": the mark with faint pieces. An icon name (drawn plain, no tile), or your own art.
   */
  art?: "reel" | "disc" | IconName | ReactNode;
  title: ReactNode;
  children?: ReactNode;
  /** One clear next step (a Button), sometimes two. */
  actions?: ReactNode;
  size?: "s" | "m";
  className?: string;
}

/** What an empty view says, with what to do next. */
export function EmptyState({ art = "reel", title, children, actions, size = "m", className }: EmptyStateProps) {
  let pic: ReactNode;
  if (art === "reel") pic = <span className="dv-empty__reel" aria-hidden="true" />;
  else if (art === "disc") pic = <DiscMark size={84} variant="faint" className="dv-empty__art" />;
  else if (typeof art === "string")
    pic = (
      <span className="dv-empty__icon">
        <Icon name={art as IconName} size={size === "s" ? 24 : 28} />
      </span>
    );
  else pic = isValidElement(art) ? art : null;
  return (
    <div className={cx("dv-empty", size === "s" && "dv-empty--s", className)}>
      {pic}
      <h3 className="dv-empty__title">{title}</h3>
      {children ? <p className="dv-empty__text">{children}</p> : null}
      {actions ? <div className="dv-empty__actions">{actions}</div> : null}
    </div>
  );
}

/* -------------------------------------------------------------- StatusPill */

export type ConnectionStatus = "connected" | "connecting" | "offline";

export interface StatusPillProps {
  status: ConnectionStatus;
  /** Override the words. Defaults: "Connected", "Connecting…", "Offline". */
  label?: ReactNode;
  /** A quieter second part: "showing saved files". */
  detail?: ReactNode;
  className?: string;
}

/** The connection, in words, in the top bar. A waking server says "Connecting…" while saved files stay usable. */
export function StatusPill({ status, label, detail, className }: StatusPillProps) {
  const words = label ?? (status === "connected" ? "Connected" : status === "connecting" ? "Connecting…" : "Offline");
  return (
    <span className={cx("dv-status", `is-${status}`, className)} role="status">
      {status === "connecting" ? <Spinner size={12} /> : <span className="dv-status__dot" aria-hidden="true" />}
      <span className={status === "connecting" ? "dv-shimmer dv-loop" : undefined}>{words}</span>
      {detail ? <span className="dv-status__detail">{detail}</span> : null}
    </span>
  );
}
