"use client";
import {
  cloneElement,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useMergedRef } from "../hooks/useMergedRef";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import { ariaKeys } from "../lib/keys";
import { type Placement, placePanel } from "../lib/position";
import { Button, type ButtonProps, IconButton } from "./Button";
import { Icon } from "./Icon";
import { KeyHint } from "./Kbd";
import { Portal } from "./Root";

export interface MenuItemEntry {
  type?: "item";
  id: string;
  label: string;
  icon?: IconName;
  /** Drawn in place of the icon: an avatar (the account switcher). With `checked`, the tick moves to the right. */
  lead?: ReactNode;
  /** A second line under the label ("@sayandeep, 3 drives"). */
  sub?: string;
  /** Shortcut shown on the right: "F2", "Del", "Ctrl+L". */
  keys?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Why it's disabled, in words, under the label ("Only Rohit Das can delete this"). */
  why?: string;
  /** Makes it a checkable item (menuitemcheckbox). */
  checked?: boolean;
  onSelect?: () => void;
}
export interface MenuSeparatorEntry {
  type: "separator";
  id?: string;
}
export interface MenuHeadingEntry {
  type: "heading";
  id?: string;
  label: string;
}
export type MenuEntry = MenuItemEntry | MenuSeparatorEntry | MenuHeadingEntry;

export type MenuCloseReason = "select" | "escape" | "tab" | "outside" | "resize";

export interface MenuListProps {
  items: MenuEntry[];
  /** Called with the item id after its own onSelect. */
  onAction?: (id: string) => void;
  onClose?: (reason: MenuCloseReason) => void;
  /** Where focus goes when the list mounts: the first or last item, or the menu itself (mouse open). */
  autoFocus?: "first" | "last" | "menu" | false;
  label?: string;
  id?: string;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLDivElement>;
}

const isItem = (e: MenuEntry): e is MenuItemEntry => e.type === undefined || e.type === "item";

/** The menu panel and its keyboard behaviour (arrows, Home, End, type-ahead, Enter, Escape). */
export function MenuList({ items, onAction, onClose, autoFocus = "first", label, id, className, style, ref }: MenuListProps) {
  const el = useRef<HTMLDivElement | null>(null);
  const merged = useMergedRef(el, ref);
  const typed = useRef({ text: "", at: 0 });

  const nodes = () => Array.from(el.current?.querySelectorAll<HTMLElement>("[data-dv-mi]") ?? []);

  useEffect(() => {
    const all = nodes();
    if (autoFocus === "first") all[0]?.focus();
    else if (autoFocus === "last") all[all.length - 1]?.focus();
    else if (autoFocus === "menu") el.current?.focus();
    // biome-ignore lint/correctness/useExhaustiveDependencies: focus once, on mount
  }, []);

  const select = (item: MenuItemEntry) => {
    if (item.disabled) return;
    item.onSelect?.();
    onAction?.(item.id);
    onClose?.("select");
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const all = nodes();
    const i = all.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      all[(n + all.length) % all.length]?.focus();
    };
    switch (e.key) {
      case "ArrowDown":
        return go(i + 1);
      case "ArrowUp":
        return go(i < 0 ? all.length - 1 : i - 1);
      case "Home":
        return go(0);
      case "End":
        return go(all.length - 1);
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        return onClose?.("escape");
      case "Tab":
        e.preventDefault();
        return onClose?.("tab");
      default:
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== " ") {
          const now = Date.now();
          const t = typed.current;
          t.text = now - t.at < 600 ? t.text + e.key.toLowerCase() : e.key.toLowerCase();
          t.at = now;
          const order = [...all.slice(i + 1), ...all.slice(0, i + 1)];
          const hit =
            order.find((n) => (n.dataset.label ?? "").toLowerCase().startsWith(t.text)) ??
            order.find((n) => (n.dataset.label ?? "").toLowerCase().startsWith(e.key.toLowerCase()));
          if (hit) {
            e.preventDefault();
            hit.focus();
          }
        }
    }
  };

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard handled by onKeyDown
    <div
      ref={merged}
      id={id}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      className={cx("dv-menu", className)}
      style={style}
      onKeyDown={onKeyDown}
    >
      {items.map((it, n) => {
        if (it.type === "separator") return <div key={it.id ?? `sep${n}`} role="separator" className="dv-menu__sep" />;
        if (it.type === "heading")
          return (
            <div key={it.id ?? `h${n}`} className="dv-menu__head" role="presentation">
              {it.label}
            </div>
          );
        const checkable = it.checked !== undefined;
        return (
          <button
            key={it.id}
            type="button"
            role={checkable ? "menuitemcheckbox" : "menuitem"}
            aria-checked={checkable ? it.checked : undefined}
            aria-disabled={it.disabled || undefined}
            aria-keyshortcuts={ariaKeys(it.keys)}
            tabIndex={-1}
            data-dv-mi=""
            data-label={it.label}
            className={cx("dv-menu__item", it.danger && "is-danger", it.disabled && "is-disabled")}
            onClick={() => select(it)}
            onPointerMove={(e) => {
              // Hover moves focus, so arrows continue from where the pointer is.
              if (document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true });
            }}
          >
            {it.lead ? (
              <span className="dv-menu__lead">{it.lead}</span>
            ) : checkable ? (
              <span className="dv-menu__check">{it.checked ? <Icon name="check" size={16} /> : null}</span>
            ) : it.icon ? (
              <Icon name={it.icon} size={17} />
            ) : null}
            <span className="dv-menu__label">
              <span>{it.label}</span>
              {it.sub ? <span className="dv-menu__why">{it.sub}</span> : null}
              {it.disabled && it.why ? <span className="dv-menu__why">{it.why}</span> : null}
            </span>
            {it.keys ? <KeyHint keys={it.keys} size="s" className="dv-menu__keys" /> : null}
            {it.lead && checkable ? (
              <span className="dv-menu__check dv-menu__check--end">{it.checked ? <Icon name="check" size={16} /> : null}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export type MenuAnchor = HTMLElement | { x: number; y: number };

export interface MenuPopupProps extends Omit<MenuListProps, "style" | "className" | "ref"> {
  open: boolean;
  anchor: MenuAnchor | null;
  placement?: Placement;
  onClose: (reason: MenuCloseReason) => void;
  /** Where focus returns when the menu closes. Default: wherever it was when the menu opened. */
  returnFocus?: HTMLElement | null;
  className?: string;
}

/** A menu floating next to an element or at a point (context menus), in the overlay layer. */
export function MenuPopup({ open, anchor, placement = "bottom-start", onClose, returnFocus, className, ...list }: MenuPopupProps) {
  const panel = useRef<HTMLDivElement | null>(null);
  // The panel as state too: it can mount a commit after `open` (the overlay layer appears late).
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);
  const panelRef = useMergedRef<HTMLDivElement>(panel, setPanelEl);
  const [pos, setPos] = useState<{ top: number; left: number; origin: string; up: boolean } | null>(null);
  const before = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Remember focus on open; give it back on close, unless the user already moved it elsewhere.
  useLayoutEffect(() => {
    if (!open) return;
    before.current = (returnFocus ?? (document.activeElement as HTMLElement | null)) || null;
    return () => {
      const active = document.activeElement;
      const lost = !active || active === document.body || (panel.current?.contains(active) ?? false);
      const target = returnFocus ?? before.current;
      if (lost && target?.isConnected) target.focus({ preventScroll: true });
    };
  }, [open, returnFocus]);

  useLayoutEffect(() => {
    // A trigger that left the page has no position: never place the menu from it (it would land at 0,0).
    if (!open || !anchor || !panelEl || (anchor instanceof HTMLElement && !anchor.isConnected)) return;
    const r =
      anchor instanceof HTMLElement
        ? anchor.getBoundingClientRect()
        : { top: anchor.y, left: anchor.x, width: 0, height: 0 };
    const size = panelEl.getBoundingClientRect();
    const p = placePanel(r, { width: size.width, height: size.height }, placement, undefined, anchor instanceof HTMLElement ? 6 : 2);
    setPos({ top: p.top, left: p.left, origin: p.origin, up: p.placement.startsWith("top") });
  }, [open, anchor, placement, panelEl]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panel.current?.contains(t)) return;
      if (anchor instanceof HTMLElement && anchor.contains(t)) return; // the trigger toggles itself
      closeRef.current("outside");
    };
    const onResize = () => closeRef.current("resize");
    // Escape closes the menu wherever focus is (a mouse-opened menu may not have it).
    // Inside a menu the list's own keys run (Escape there closes only that menu, a submenu first).
    const inMenu = (n: unknown) => n instanceof Element && !!n.closest('[role="menu"]');
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || inMenu(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current("escape");
    };
    // Focus moving somewhere else (Ctrl+K's palette, a dialog, Tab) closes it too.
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Node | null;
      if (!t || panel.current?.contains(t) || inMenu(t)) return;
      if (anchor instanceof HTMLElement && anchor.contains(t)) return;
      closeRef.current("outside");
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("resize", onResize);
    };
  }, [open, anchor]);

  if (!open) return null;
  // Until it's placed the panel is see-through, not hidden: a hidden panel can't take focus, and
  // the menu must have it as soon as it opens (arrows and Escape work for mouse-opened menus too).
  const style: CSSProperties = pos
    ? { position: "fixed", top: pos.top, left: pos.left, transformOrigin: pos.origin }
    : { position: "fixed", top: 0, left: 0, opacity: 0, pointerEvents: "none" };
  return (
    <Portal>
      <MenuList
        {...list}
        ref={panelRef}
        onClose={onClose}
        className={cx("dv-menu--floating", pos?.up && "is-up", className)}
        style={style}
      />
    </Portal>
  );
}

export interface MenuButtonProps extends Omit<ButtonProps, "onSelect"> {
  items: MenuEntry[];
  onAction?: (id: string) => void;
  /** Accessible name and visible label (icon-only buttons show it as the tooltip). */
  label: string;
  iconOnly?: boolean;
  placement?: Placement;
  menuLabel?: string;
}

/** A button that opens a menu: Enter, Space or Down opens it on the first item, Up on the last. */
export function MenuButton({
  items,
  onAction,
  label,
  iconOnly,
  icon,
  placement = "bottom-start",
  menuLabel,
  ref,
  ...button
}: MenuButtonProps) {
  const [open, setOpen] = useState<false | "first" | "last" | "menu">(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const merged = useMergedRef(trigger, ref);
  const menuId = useId();
  const close = useCallback(() => setOpen(false), []);

  const common = {
    ref: merged,
    "aria-haspopup": "menu" as const,
    "aria-expanded": !!open,
    "aria-controls": open ? menuId : undefined,
    onClick: (e: ReactMouseEvent<HTMLButtonElement>) => {
      // detail === 0: activated from the keyboard (Enter/Space).
      setOpen((o) => (o ? false : e.detail === 0 ? "first" : "menu"));
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (button.disabled) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setOpen("first");
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setOpen("last");
      }
    },
  };
  return (
    <>
      {iconOnly ? (
        <IconButton icon={icon ?? "more"} label={label} tooltip={!open} {...common} className={button.className} />
      ) : (
        <Button icon={icon} iconEnd={button.iconEnd ?? "chevDown"} {...button} {...common}>
          {label}
        </Button>
      )}
      <MenuPopup
        id={menuId}
        open={!!open}
        anchor={trigger.current}
        placement={placement}
        items={items}
        onAction={onAction}
        onClose={close}
        label={menuLabel ?? label}
        autoFocus={open || false}
        returnFocus={trigger.current}
      />
    </>
  );
}

export interface ContextMenuProps {
  items: MenuEntry[] | (() => MenuEntry[]);
  onAction?: (id: string) => void;
  onOpenChange?: (open: boolean) => void;
  label?: string;
  /** The element that gets the menu: right-click, Shift+F10 or the Menu key. */
  children: ReactElement;
}

/** Right-click menu for an element. Shift+F10 and the Menu key open it from the keyboard. */
export function ContextMenu({ items, onAction, onOpenChange, label = "Actions", children }: ContextMenuProps) {
  const [at, setAt] = useState<{ x: number; y: number; kb: boolean } | null>(null);
  const target = useRef<HTMLElement | null>(null);
  const childProps = children.props as Record<string, unknown> & { ref?: Ref<HTMLElement> };
  const ref = useMergedRef<HTMLElement>(target, childProps.ref);

  const openAt = (x: number, y: number, kb: boolean) => {
    setAt({ x, y, kb });
    onOpenChange?.(true);
  };
  const close = () => {
    setAt(null);
    onOpenChange?.(false);
  };

  const child = cloneElement(children as ReactElement<Record<string, unknown>>, {
    ref,
    onContextMenu: (e: ReactMouseEvent) => {
      (childProps.onContextMenu as ((e: ReactMouseEvent) => void) | undefined)?.(e);
      if (e.defaultPrevented) return;
      e.preventDefault();
      openAt(e.clientX, e.clientY, false);
    },
    onKeyDown: (e: ReactKeyboardEvent) => {
      (childProps.onKeyDown as ((e: ReactKeyboardEvent) => void) | undefined)?.(e);
      if (e.defaultPrevented) return;
      if ((e.shiftKey && e.key === "F10") || e.key === "ContextMenu") {
        e.preventDefault();
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        openAt(r.left + 12, r.top + r.height, true);
      }
    },
  });
  const list = typeof items === "function" ? (at ? items() : []) : items;
  return (
    <>
      {child}
      <MenuPopup
        open={!!at}
        anchor={at}
        items={list}
        onAction={onAction}
        onClose={close}
        label={label}
        autoFocus={at?.kb ? "first" : "menu"}
        returnFocus={target.current}
      />
    </>
  );
}

