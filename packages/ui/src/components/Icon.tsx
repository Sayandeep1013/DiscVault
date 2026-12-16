"use client";
import type { SVGProps } from "react";
import { cx } from "../lib/cx";
import { type IconName, iconPaths } from "../icons";

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "name"> {
  name: IconName;
  /** Pixel size (width and height). Defaults to 18, the mockup's base size. */
  size?: number;
  /** Gives the icon a name for assistive tech. Without it the icon is decorative (aria-hidden). */
  label?: string;
}

/** An icon from the DiscVault set: inline SVG, 24 px grid, stroked with currentColor. */
export function Icon({ name, size = 18, label, className, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={cx("dv-icon", className)}
      aria-hidden={label ? undefined : true}
      role={label ? "img" : undefined}
      aria-label={label}
      focusable="false"
      // Static markup from icons.ts, never user input.
      // biome-ignore lint/security/noDangerouslySetInnerHtml: constant icon paths
      dangerouslySetInnerHTML={{ __html: iconPaths[name] }}
      {...rest}
    />
  );
}
