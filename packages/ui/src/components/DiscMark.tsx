"use client";
import type { CSSProperties, SVGProps } from "react";
import { DISC_SMALL, DISC_STANDARD, discPieces } from "../brand/disc";
import { cx } from "../lib/cx";

export interface DiscMarkProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  size?: number;
  /**
   * colour: ultramarine pieces, marigold lifted piece (on light backgrounds).
   * reverse: white pieces, marigold lifted piece (on ultramarine or ink).
   * mono: every piece in currentColor.
   * faint: the empty-state art, pieces at low opacity in currentColor, lifted piece marigold.
   */
  variant?: "colour" | "reverse" | "mono" | "faint";
  /** Plays the first-run animation once: the pieces assemble, then one lifts out. */
  assemble?: boolean;
  label?: string;
}

/** The DiscVault mark: a disc cut into eight pieces, one lifted out. */
export function DiscMark({ size = 28, variant = "colour", assemble, label, className, ...rest }: DiscMarkProps) {
  const pieces = discPieces(size <= 20 ? DISC_SMALL : DISC_STANDARD);
  return (
    <svg
      viewBox="0 0 32 32"
      width={size}
      height={size}
      className={cx("dv-mark", `dv-mark--${variant}`, assemble && "dv-mark--assemble", className)}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      {...rest}
    >
      {pieces.map((p) => (
        <path
          key={p.index}
          d={p.d}
          className={p.lifted ? "dv-mark__lift" : "dv-mark__pc"}
          style={{ "--k": p.index } as CSSProperties}
        />
      ))}
    </svg>
  );
}
