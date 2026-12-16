"use client";
import {
  type ComponentPropsWithRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useMergedRef } from "../hooks/useMergedRef";
import { cx } from "../lib/cx";
import { tabbables } from "../lib/focus";
import { IconButton } from "./Button";
import { Portal } from "./Root";

export type DialogSize = "s" | "m" | "l";

export interface DialogSurfaceProps extends Omit<ComponentPropsWithRef<"div">, "title"> {
  title: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  size?: DialogSize;
  onClose?: (() => void) | undefined;
  showClose?: boolean;
  titleId?: string;
  descriptionId?: string;
}

/** The dialog panel: title, description, body and footer. Dialog wraps it with the scrim and focus handling. */
export function DialogSurface({
  title,
  description,
  footer,
  size = "m",
  onClose,
  showClose = true,
  titleId,
  descriptionId,
  className,
  children,
  ...rest
}: DialogSurfaceProps) {
  return (
    <div className={cx("dv-dialog", `dv-dialog--${size}`, className)} {...rest}>
      <div className="dv-dialog__head">
        <div>
          <h2 id={titleId} className="dv-dialog__title">
            {title}
          </h2>
          {description ? (
            <p id={descriptionId} className="dv-dialog__desc">
              {description}
            </p>
          ) : null}
        </div>
        {showClose && onClose ? <IconButton icon="x" label="Close" keys="Esc" size="s" onClick={onClose} tooltip={false} /> : null}
      </div>
      {children != null ? <div className="dv-dialog__body">{children}</div> : null}
      {footer ? <div className="dv-dialog__foot">{footer}</div> : null}
    </div>
  );
}

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  size?: DialogSize;
  /** alertdialog for confirmations that interrupt ("Delete 2 items?"). */
  role?: "dialog" | "alertdialog";
  /** Escape and clicking the scrim close it (default). Turn off while something must finish. */
  dismissible?: boolean;
  showClose?: boolean;
  /** What gets focus first. Otherwise: [data-autofocus], the first text field, the primary button, the first control. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Where focus goes after closing. Default: the element that had focus when it opened. */
  returnFocus?: HTMLElement | null;
  className?: string;
}

const stack: symbol[] = [];

/**
 * A modal dialog. Focus moves in when it opens, Tab and Shift+Tab stay inside, and when it closes
 * focus goes straight back to where it came from. While the closing animation plays the panel is
 * inert, so focus can never stay inside a dialog that is going away.
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  footer,
  children,
  size = "m",
  role = "dialog",
  dismissible = true,
  showClose = true,
  initialFocus,
  returnFocus,
  className,
}: DialogProps) {
  const [mounted, setMounted] = useState(open);
  const [leaving, setLeaving] = useState(false);
  const panel = useRef<HTMLDivElement | null>(null);
  // The panel as state too: it can mount a commit after `open` (the overlay layer appears late).
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);
  const panelRef = useMergedRef<HTMLDivElement>(panel, setPanelEl);
  const before = useRef<HTMLElement | null>(null);
  const key = useRef(Symbol("dialog"));
  const pressedOnScrim = useRef(false);
  // The focus trap is on only while the dialog is open. Closing turns it off before focus goes
  // back; otherwise the trap (whose effect cleanup runs later) would pull focus back inside.
  const trapping = useRef(false);
  const titleId = useId();
  const descId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Open: remember focus. Close: give it back immediately, then let the exit animation play.
  useLayoutEffect(() => {
    if (open) {
      before.current = returnFocus ?? (document.activeElement as HTMLElement | null);
      setMounted(true);
      setLeaving(false);
      return;
    }
    if (!mounted) return;
    setLeaving(true);
    restoreFocus();
    const t = setTimeout(() => setMounted(false), 160); // the 140 ms exit, and a frame
    return () => clearTimeout(t);
    // biome-ignore lint/correctness/useExhaustiveDependencies: runs on open changes only
  }, [open]);

  function restoreFocus() {
    trapping.current = false;
    const target = returnFocus ?? before.current;
    const active = document.activeElement;
    const inside = !active || active === document.body || (panel.current?.contains(active) ?? false);
    if (inside && target?.isConnected) target.focus({ preventScroll: true });
    else if (inside && active instanceof HTMLElement) active.blur();
  }

  // Unmounted while open (the parent removed it): still give focus back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: unmount only
  useEffect(() => () => restoreFocus(), []);

  // Move focus in once the panel exists.
  useEffect(() => {
    const root = panelEl;
    if (!open || !mounted || !root) return;
    stack.push(key.current);
    const pick =
      initialFocus?.current ??
      root.querySelector<HTMLElement>("[data-autofocus]") ??
      root.querySelector<HTMLElement>(".dv-dialog__body input:not([disabled]), .dv-dialog__body textarea:not([disabled])") ??
      root.querySelector<HTMLElement>(".dv-dialog__foot .dv-btn--primary:not([disabled])") ??
      tabbables(root)[0] ??
      root;
    trapping.current = true;
    pick.focus({ preventScroll: true });
    if (pick instanceof HTMLInputElement && pick.dataset.selectStem !== undefined) {
      const dot = pick.value.lastIndexOf(".");
      pick.setSelectionRange(0, dot > 0 ? dot : pick.value.length);
    }
    // Keep focus inside: if it lands anywhere outside the dialog and the overlay layer, pull it back.
    const onFocusIn = (e: FocusEvent) => {
      if (!trapping.current || stack[stack.length - 1] !== key.current) return;
      const t = e.target as HTMLElement;
      if (root.contains(t) || t.closest?.(".dv-layer")) return;
      (tabbables(root)[0] ?? root).focus({ preventScroll: true });
    };
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      trapping.current = false;
      const i = stack.indexOf(key.current);
      if (i >= 0) stack.splice(i, 1);
    };
  }, [open, mounted, initialFocus, panelEl]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (stack[stack.length - 1] !== key.current) return;
    if (e.key === "Escape") {
      if (!dismissible) return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
      return;
    }
    if (e.key !== "Tab" || !panel.current) return;
    const items = tabbables(panel.current);
    if (items.length === 0) {
      e.preventDefault();
      panel.current.focus();
      return;
    }
    const first = items[0] as HTMLElement;
    const last = items[items.length - 1] as HTMLElement;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panel.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  if (!mounted) return null;
  return (
    <Portal>
      <div
        className={cx("dv-scrim", leaving && "is-leaving")}
        onPointerDown={(e) => {
          pressedOnScrim.current = e.target === e.currentTarget;
        }}
        onClick={(e) => {
          if (dismissible && pressedOnScrim.current && e.target === e.currentTarget) closeRef.current();
          pressedOnScrim.current = false;
        }}
        onAnimationEnd={(e) => {
          if (leaving && e.target === e.currentTarget) setMounted(false);
        }}
      >
        <DialogSurface
          ref={panelRef}
          role={role}
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={description ? descId : undefined}
          tabIndex={-1}
          inert={leaving || undefined}
          title={title}
          description={description}
          footer={footer}
          size={size}
          onClose={dismissible ? () => closeRef.current() : undefined}
          showClose={showClose}
          titleId={titleId}
          descriptionId={descId}
          className={className}
          onKeyDown={onKeyDown}
        >
          {children}
        </DialogSurface>
      </div>
    </Portal>
  );
}
