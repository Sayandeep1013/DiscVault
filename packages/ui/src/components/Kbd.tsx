"use client";
import type { HTMLAttributes } from "react";
import { cx } from "../lib/cx";
import { splitKeys } from "../lib/keys";

export function Kbd({ className, ...rest }: HTMLAttributes<HTMLElement>) {
  return <kbd className={cx("dv-kbd", className)} {...rest} />;
}

export interface KeyHintProps extends HTMLAttributes<HTMLSpanElement> {
  /** "Ctrl+K", "Ctrl+Shift+U", "F2", "Del". Each key gets its own keycap. */
  keys: string;
  size?: "s" | "m";
}

/** A shortcut shown as keycaps, the way menus, tooltips and the search field show them. */
export function KeyHint({ keys, size = "m", className, ...rest }: KeyHintProps) {
  return (
    <span className={cx("dv-keyhint", size === "s" && "dv-keyhint--s", className)} {...rest}>
      {splitKeys(keys).map((k, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: keys can repeat
        <kbd key={i} className="dv-kbd">
          {k}
        </kbd>
      ))}
    </span>
  );
}
