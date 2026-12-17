"use client";
import type { CSSProperties, SVGProps } from "react";
import { DISC_STANDARD, discPieces, liftedDots, pixelMark } from "../brand/disc";
import { cx } from "../lib/cx";

export interface DiscMarkProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  size?: number;
  /**
   * colour and reverse: the mark in the text colour (ink on light, off-white on dark).
   * mono: every piece in currentColor.
   * faint: the empty-state art, pieces at low opacity in currentColor.
   */
  variant?: "colour" | "reverse" | "mono" | "faint";
  /** Plays the first-run animation once: the pieces assemble, then one lifts out. */
  assemble?: boolean;
  label?: string;
}

// The geometry never changes: work the paths out once.
const PIECES = discPieces(DISC_STANDARD).filter((p) => !p.lifted);
const DOTS = liftedDots(DISC_STANDARD);
const PIXELS = pixelMark();

/**
 * The DiscVault mark: a disc cut into eight pieces, one lifting off as dithered pixels.
 * At 16 px and under it draws the pixel mark (every cut on a whole pixel).
 */
export function DiscMark({ size = 28, variant = "colour", assemble, label, className, ...rest }: DiscMarkProps) {
  const pixel = size <= 16;
  return (
    <svg
      viewBox={pixel ? "0 0 16 16" : "0 0 32 32"}
      width={size}
      height={size}
      className={cx("dv-mark", `dv-mark--${variant}`, assemble && !pixel && "dv-mark--assemble", className)}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      {...rest}
    >
      {pixel ? (
        <>
          <path d={PIXELS.body} className="dv-mark__pc" shapeRendering="crispEdges" />
          <path d={PIXELS.lifted} className="dv-mark__lift" shapeRendering="crispEdges" />
        </>
      ) : (
        <>
          {PIECES.map((p) => (
            <path key={p.index} d={p.d} className="dv-mark__pc" style={{ "--k": p.index } as CSSProperties} />
          ))}
          <path d={DOTS} className="dv-mark__lift" />
        </>
      )}
    </svg>
  );
}
