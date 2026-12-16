"use client";
import {
  type ComponentPropsWithRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
} from "react";
import { useMergedRef } from "../hooks/useMergedRef";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import { ariaKeys } from "../lib/keys";
import { Icon } from "./Icon";
import { KeyHint } from "./Kbd";
import { Tooltip } from "./Tooltip";

/* ------------------------------------------------------------------ Switch */

export interface SwitchProps extends Omit<ComponentPropsWithRef<"button">, "onChange"> {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Visible label next to the switch. Without it, pass aria-label or aria-labelledby. */
  label?: ReactNode;
  description?: ReactNode;
}

export function Switch({ checked, onChange, label, description, className, disabled, id, ...rest }: SwitchProps) {
  const auto = useId();
  const sid = id ?? auto;
  const btn = (
    <button
      type="button"
      role="switch"
      id={sid}
      aria-checked={checked}
      aria-labelledby={label ? `${sid}-l` : undefined}
      aria-describedby={description ? `${sid}-d` : undefined}
      disabled={disabled}
      className={cx("dv-switch", checked && "is-on", !label && className)}
      onClick={() => onChange(!checked)}
      {...rest}
    >
      <span className="dv-switch__thumb" />
    </button>
  );
  if (!label) return btn;
  return (
    <div className={cx("dv-switch-field", disabled && "is-disabled", className)}>
      <span className="dv-switch-field__text">
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the switch itself is the keyboard target */}
        <span id={`${sid}-l`} className="dv-switch-field__label" onClick={() => !disabled && onChange(!checked)}>
          {label}
        </span>
        {description ? (
          <span id={`${sid}-d`} className="dv-switch-field__desc">
            {description}
          </span>
        ) : null}
      </span>
      {btn}
    </div>
  );
}

/* ---------------------------------------------------------------- Checkbox */

export interface CheckboxProps extends Omit<ComponentPropsWithRef<"input">, "onChange" | "checked" | "type"> {
  /** true, false, or "mixed" (some of a group). */
  checked: boolean | "mixed";
  onChange: (checked: boolean) => void;
  label?: ReactNode;
}

/** A real <input type="checkbox"> drawn as the mockup's rounded box; "mixed" shows a dash. */
export function Checkbox({ checked, onChange, label, className, ref, disabled, ...rest }: CheckboxProps) {
  const input = useRef<HTMLInputElement | null>(null);
  const merged = useMergedRef(input, ref);
  useEffect(() => {
    if (input.current) input.current.indeterminate = checked === "mixed";
  }, [checked]);
  return (
    <label className={cx("dv-check", disabled && "is-disabled", className)}>
      <input
        ref={merged}
        type="checkbox"
        className="dv-check__input"
        checked={checked === true}
        aria-checked={checked === "mixed" ? "mixed" : undefined}
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.checked)}
        {...rest}
      />
      <span className={cx("dv-cbox", checked === true && "is-on", checked === "mixed" && "is-some")} aria-hidden="true">
        <Icon name={checked === "mixed" ? "minus" : "check"} size={13} />
      </span>
      {label ? <span className="dv-check__label">{label}</span> : null}
    </label>
  );
}

/* -------------------------------------------------------- SegmentedControl */

export interface SegmentOption<V extends string = string> {
  value: V;
  label: string;
  icon?: IconName;
  /** Show only the icon; the label becomes its accessible name and tooltip. */
  iconOnly?: boolean;
  keys?: string;
  disabled?: boolean;
}

export interface SegmentedControlProps<V extends string = string> {
  options: SegmentOption<V>[];
  value: V;
  onChange: (value: V) => void;
  /** The group's name, for screen readers ("View", "Theme"). */
  label: string;
  size?: "s" | "m";
  className?: string;
}

/** One choice out of a few (list/grid, light/dark/system). A radio group: arrows move and choose. */
export function SegmentedControl<V extends string = string>({ options, value, onChange, label, size = "m", className }: SegmentedControlProps<V>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  const onKey = (e: ReactKeyboardEvent, i: number) => {
    const dir = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    let target = -1;
    if (dir) {
      const pos = enabled.indexOf(i);
      target = enabled[(pos + dir + enabled.length) % enabled.length] ?? -1;
    } else if (e.key === "Home") target = enabled[0] ?? -1;
    else if (e.key === "End") target = enabled[enabled.length - 1] ?? -1;
    if (target < 0) return;
    e.preventDefault();
    const opt = options[target];
    if (!opt) return;
    onChange(opt.value);
    refs.current[target]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} className={cx("dv-seg", size === "s" && "dv-seg--s", className)}>
      {options.map((o, i) => {
        const on = o.value === value;
        const btn = (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={o.iconOnly ? o.label : undefined}
            aria-keyshortcuts={ariaKeys(o.keys)}
            tabIndex={on ? 0 : -1}
            disabled={o.disabled}
            className={cx("dv-seg__opt", on && "is-on", o.iconOnly && "is-icon")}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => onKey(e, i)}
          >
            {o.icon ? <Icon name={o.icon} size={15} /> : null}
            {o.iconOnly ? null : <span>{o.label}</span>}
          </button>
        );
        return o.iconOnly ? (
          <Tooltip key={o.value} content={o.label} keys={o.keys} describe={false}>
            {btn}
          </Tooltip>
        ) : (
          btn
        );
      })}
    </div>
  );
}

/* ----------------------------------------------------------------- Stepper */

export interface StepperProps {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  /** Accessible name ("Parallel uploads"). */
  label: string;
  /** Text for screen readers, e.g. (v) => `${v} at a time`. */
  valueText?: (value: number) => string;
  disabled?: boolean;
  className?: string;
}

/** A small number with − and + (Settings > Transfers). The value is a spinbutton: arrows, Page keys, Home, End. */
export function Stepper({ value, onChange, min = 0, max = 99, step = 1, label, valueText, disabled, className }: StepperProps) {
  const set = (v: number) => {
    const next = Math.min(max, Math.max(min, v));
    if (next !== value) onChange(next);
  };
  const onKey = (e: ReactKeyboardEvent) => {
    const map: Record<string, number> = {
      ArrowUp: value + step,
      ArrowRight: value + step,
      ArrowDown: value - step,
      ArrowLeft: value - step,
      PageUp: value + step * 5,
      PageDown: value - step * 5,
      Home: min,
      End: max,
    };
    const v = map[e.key];
    if (v === undefined) return;
    e.preventDefault();
    set(v);
  };
  return (
    <div className={cx("dv-stepper", disabled && "is-disabled", className)}>
      <button type="button" tabIndex={-1} aria-label={`Decrease ${label}`} disabled={disabled || value <= min} onClick={() => set(value - step)}>
        <Icon name="minus" size={14} />
      </button>
      <span
        role="spinbutton"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-valuenow={value}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuetext={valueText?.(value)}
        aria-disabled={disabled || undefined}
        className="dv-stepper__value"
        onKeyDown={disabled ? undefined : onKey}
      >
        {value}
      </span>
      <button type="button" tabIndex={-1} aria-label={`Increase ${label}`} disabled={disabled || value >= max} onClick={() => set(value + step)}>
        <Icon name="plus" size={14} />
      </button>
    </div>
  );
}

/* --------------------------------------------------------------- TextField */

export interface TextFieldProps extends Omit<ComponentPropsWithRef<"input">, "size"> {
  label?: ReactNode;
  description?: ReactNode;
  /** An error message; marks the field invalid. */
  error?: ReactNode;
  /** Select the name without its extension when focused (rename dialogs). */
  selectStem?: boolean;
}

export function TextField({ label, description, error, selectStem, className, id, ...rest }: TextFieldProps) {
  const auto = useId();
  const fid = id ?? auto;
  const describedBy = cx(description && `${fid}-d`, error && `${fid}-e`) || undefined;
  return (
    <div className={cx("dv-field", className)}>
      {label ? (
        <label htmlFor={fid} className="dv-field__label">
          {label}
        </label>
      ) : null}
      <input
        id={fid}
        className={cx("dv-input", error && "is-invalid")}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        data-select-stem={selectStem ? "" : undefined}
        {...rest}
      />
      {description ? (
        <p id={`${fid}-d`} className="dv-field__desc">
          {description}
        </p>
      ) : null}
      {error ? (
        <p id={`${fid}-e`} className="dv-field__error">
          <Icon name="warn" size={14} />
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------- SearchField */

export interface SearchFieldProps extends Omit<ComponentPropsWithRef<"input">, "onChange" | "value" | "size"> {
  value: string;
  onChange: (value: string) => void;
  /** Accessible name; defaults to the placeholder. */
  label?: string;
  /** Shortcut that focuses it, shown while it's empty: "Ctrl+K". */
  keys?: string;
  size?: "m" | "l";
}

/** A search input with a clear button. Escape clears it, then leaves it. */
export function SearchField({ value, onChange, label, keys, size = "m", placeholder = "Search", className, onKeyDown, ref, ...rest }: SearchFieldProps) {
  const input = useRef<HTMLInputElement | null>(null);
  const merged = useMergedRef(input, ref);
  return (
    <div role="search" className={cx("dv-search", size === "l" && "dv-search--l", className)}>
      <Icon name="search" size={size === "l" ? 20 : 17} className="dv-search__icon" />
      <input
        ref={merged}
        type="search"
        value={value}
        placeholder={placeholder}
        aria-label={label ?? placeholder}
        aria-keyshortcuts={ariaKeys(keys)}
        className="dv-search__input"
        onChange={(e) => onChange(e.currentTarget.value)}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (e.defaultPrevented) return;
          if (e.key === "Escape") {
            if (value) {
              e.preventDefault();
              e.stopPropagation();
              onChange("");
            } else input.current?.blur();
          }
        }}
        {...rest}
      />
      {value ? (
        <button
          type="button"
          className="dv-search__clear"
          aria-label="Clear search"
          onClick={() => {
            onChange("");
            input.current?.focus();
          }}
        >
          <Icon name="x" size={14} />
        </button>
      ) : keys ? (
        <KeyHint keys={keys} size="s" className="dv-search__keys" aria-hidden="true" />
      ) : null}
    </div>
  );
}

export interface SearchTriggerProps extends ComponentPropsWithRef<"button"> {
  placeholder?: string;
  keys?: string;
}

/** The top bar's search box: a button that opens search everything (Ctrl+K). */
export function SearchTrigger({ placeholder = "Search files, folders, settings and actions", keys = "Ctrl+K", className, ...rest }: SearchTriggerProps) {
  return (
    <button type="button" className={cx("dv-search-trigger", className)} aria-keyshortcuts={ariaKeys(keys)} aria-haspopup="dialog" {...rest}>
      <Icon name="search" size={17} />
      <span className="dv-search-trigger__text">{placeholder}</span>
      <KeyHint keys={keys} size="s" aria-hidden="true" />
    </button>
  );
}
