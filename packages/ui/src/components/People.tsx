"use client";
import type { CSSProperties, ReactNode } from "react";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import type { Person } from "../lib/files";
import { initials } from "../lib/format";
import { Icon } from "./Icon";

const PALETTE = ["#4F6BED", "#2B2BC4", "#0E8A6A", "#C2410C", "#A21CAF", "#0369A1", "#B45309", "#BE123C"];

/** A stable colour for a name. */
export function colorFor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length] as string;
}

export interface AvatarProps {
  name: string;
  color?: string | undefined;
  size?: number;
  /** Picture URL (a Discord avatar). Initials show while it loads or when it fails. */
  src?: string;
  /** Hide from assistive tech when the name is already said next to it. */
  decorative?: boolean;
  className?: string;
}

export function Avatar({ name, color, size = 24, src, decorative, className }: AvatarProps) {
  return (
    <span
      className={cx("dv-avatar", className)}
      style={{ "--dv-av": color ?? colorFor(name), "--dv-av-size": `${size}px` } as CSSProperties}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : name}
      aria-hidden={decorative || undefined}
      title={decorative ? undefined : name}
    >
      {src ? <img src={src} alt="" className="dv-avatar__img" /> : initials(name).slice(0, size < 22 ? 1 : 2)}
    </span>
  );
}

export interface AvatarStackProps {
  people: readonly Person[];
  max?: number;
  size?: number;
  className?: string;
}

/** Who's in a drive: up to `max` faces, then "+N". */
export function AvatarStack({ people, max = 3, size = 26, className }: AvatarStackProps) {
  const shown = people.slice(0, max);
  const rest = people.length - shown.length;
  const names = people.map((p) => p.name).join(", ");
  return (
    <span className={cx("dv-avatars", className)} role="img" aria-label={`${people.length} people: ${names}`}>
      {shown.map((p) => (
        <Avatar key={p.name} name={p.name} color={p.color} size={size} decorative />
      ))}
      {rest > 0 ? (
        <span className="dv-avatar dv-avatar--more" style={{ "--dv-av-size": `${size}px` } as CSSProperties} aria-hidden="true">
          +{rest}
        </span>
      ) : null}
    </span>
  );
}

export interface BadgeProps {
  children?: ReactNode;
  /** count: a small round number (on the transfers button). chip: a rounded label. tag: a square label ("Owner"). */
  variant?: "count" | "chip" | "tag";
  tone?: "accent" | "marigold" | "neutral" | "ok" | "warn" | "danger" | "busy";
  icon?: IconName;
  className?: string;
  title?: string;
}

export function Badge({ children, variant = "chip", tone = "neutral", icon, className, title }: BadgeProps) {
  return (
    <span className={cx("dv-badge", `dv-badge--${variant}`, `is-${tone}`, className)} title={title}>
      {icon ? <Icon name={icon} size={12} className={tone === "busy" ? "dv-bob dv-loop" : undefined} /> : null}
      {children}
    </span>
  );
}
