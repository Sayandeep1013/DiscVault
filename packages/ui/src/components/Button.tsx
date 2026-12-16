"use client";
import type { ComponentPropsWithRef, ReactNode } from "react";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import { ariaKeys } from "../lib/keys";
import { Icon } from "./Icon";
import { KeyHint } from "./Kbd";
import { Spinner } from "./Spinner";
import { Tooltip } from "./Tooltip";

export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger";
export type ButtonSize = "s" | "m" | "l";

export interface ButtonProps extends ComponentPropsWithRef<"button"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Icon before the label. */
  icon?: IconName | ReactNode;
  /** Icon after the label (e.g. "chevDown" for a menu button). */
  iconEnd?: IconName | ReactNode;
  /** Shortcut, shown as keycaps inside the button and exposed as aria-keyshortcuts. */
  keys?: string;
  /** Shows the shortcut as keycaps in the button itself. Default false: it shows in the tooltip instead. */
  showKeys?: boolean;
  /** Working: shows a spinner and blocks clicks, keeping the button's width. */
  busy?: boolean;
  /** Why it's disabled, shown on hover and focus ("Only Rohit Das can delete this"). */
  disabledReason?: string;
}

function renderIcon(icon: IconName | ReactNode, size: number) {
  return typeof icon === "string" ? <Icon name={icon as IconName} size={size} /> : icon;
}

export function Button({
  variant = "secondary",
  size = "m",
  icon,
  iconEnd,
  keys,
  showKeys,
  busy,
  disabledReason,
  className,
  children,
  disabled,
  type = "button",
  onClick,
  ...rest
}: ButtonProps) {
  const iconSize = size === "l" ? 18 : 16;
  const inlineKeys = showKeys ?? false;
  const btn = (
    <button
      type={type}
      className={cx("dv-btn", `dv-btn--${variant}`, size !== "m" && `dv-btn--${size}`, busy && "is-busy", className)}
      // A disabled button with a reason stays focusable (aria-disabled) so the reason can be read.
      disabled={disabled && !disabledReason ? true : undefined}
      aria-disabled={(disabled && disabledReason) || busy ? true : undefined}
      aria-busy={busy || undefined}
      aria-keyshortcuts={ariaKeys(keys)}
      onClick={disabled || busy ? (e) => e.preventDefault() : onClick}
      {...rest}
    >
      {busy ? <Spinner size={iconSize - 2} className="dv-btn__spin" /> : icon ? renderIcon(icon, iconSize) : null}
      {children != null ? <span className="dv-btn__label">{children}</span> : null}
      {iconEnd ? <span className="dv-btn__end">{renderIcon(iconEnd, 14)}</span> : null}
      {keys && inlineKeys ? <KeyHint keys={keys} size="s" className="dv-btn__keys" /> : null}
    </button>
  );
  // The reason also reaches touch, where there's no hover: a tap shows it.
  if (disabled && disabledReason) return <Tooltip content={disabledReason} showOnTap>{btn}</Tooltip>;
  if (keys && !inlineKeys) return <Tooltip content={children} keys={keys} describe={false}>{btn}</Tooltip>;
  return btn;
}

export interface IconButtonProps extends Omit<ComponentPropsWithRef<"button">, "children"> {
  icon: IconName | ReactNode;
  /** Required: the accessible name, also shown as the tooltip. */
  label: string;
  keys?: string;
  size?: "s" | "m";
  /** A toggle (aria-pressed), drawn with the accent tint when on. */
  pressed?: boolean;
  /** Overlay content, e.g. a count badge on the transfers button. */
  badge?: ReactNode;
  tooltip?: boolean;
  tooltipPlacement?: "bottom" | "top";
}

export function IconButton({
  icon,
  label,
  keys,
  size = "m",
  pressed,
  badge,
  tooltip = true,
  tooltipPlacement = "bottom",
  className,
  type = "button",
  ...rest
}: IconButtonProps) {
  const btn = (
    <button
      type={type}
      aria-label={label}
      aria-pressed={pressed}
      aria-keyshortcuts={ariaKeys(keys)}
      className={cx("dv-iconbtn", size === "s" && "dv-iconbtn--s", pressed && "is-on", className)}
      {...rest}
    >
      {renderIcon(icon, size === "s" ? 16 : 18)}
      {badge != null ? <span className="dv-iconbtn__badge">{badge}</span> : null}
    </button>
  );
  // Always the same tree: unwrapping the tooltip would mount a new <button>, and anything holding
  // the old one (a menu measuring its trigger, focus return) would point at a detached element.
  return (
    <Tooltip content={label} keys={keys} describe={false} placement={tooltipPlacement} disabled={!tooltip}>
      {btn}
    </Tooltip>
  );
}
