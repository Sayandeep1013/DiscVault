"use client";
import type { ReactNode } from "react";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import { formatCount, formatSize } from "../lib/format";
import { Button, IconButton } from "./Button";

export interface SelectionAction {
  id: string;
  label: string;
  icon?: IconName;
  keys?: string;
  danger?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onClick: () => void;
}

export interface SelectionBarProps {
  count: number;
  /** Total bytes of the selection. */
  size?: number;
  onClear: () => void;
  actions: SelectionAction[];
  /** Anything extra on the left after the count. */
  children?: ReactNode;
  className?: string;
}

/** Drive's habit: when rows are checked, an ink bar (marigold in dark) with what you can do to all of them. */
export function SelectionBar({ count, size, onClear, actions, children, className }: SelectionBarProps) {
  if (count <= 0) return null;
  return (
    <div role="toolbar" aria-label="Selection" className={cx("dv-selbar", className)}>
      <IconButton icon="x" label="Clear selection" keys="Esc" size="s" onClick={onClear} />
      <span className="dv-selbar__count" aria-live="polite">
        <b>{formatCount(count)} selected</b>
        {size != null ? <span className="dv-selbar__size">{formatSize(size)}</span> : null}
      </span>
      {children}
      <span className="dv-selbar__actions">
        {actions.map((a) => (
          <Button
            key={a.id}
            size="s"
            icon={a.icon}
            keys={a.keys}
            disabled={a.disabled}
            disabledReason={a.disabledReason}
            onClick={a.onClick}
            className={cx("dv-selbar__btn", a.danger && "is-danger")}
          >
            {a.label}
          </Button>
        ))}
      </span>
    </div>
  );
}
