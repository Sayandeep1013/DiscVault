"use client";
import {
  cloneElement,
  type ComponentPropsWithRef,
  type CSSProperties,
  isValidElement,
  type ReactElement,
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useMergedRef } from "../hooks/useMergedRef";
import { cx } from "../lib/cx";
import { type Placement, placePanel } from "../lib/position";
import { lastInputWasKeyboard } from "../lib/modality";
import { KeyHint } from "./Kbd";
import { Portal } from "./Root";

export interface TooltipBubbleProps extends Omit<ComponentPropsWithRef<"div">, "content"> {
  content: ReactNode;
  keys?: string | undefined;
}

/** The tooltip's look on its own (the gallery renders it in place). */
export function TooltipBubble({ content, keys, className, ...rest }: TooltipBubbleProps) {
  return (
    <div role="tooltip" className={cx("dv-tooltip", className)} {...rest}>
      <span>{content}</span>
      {keys ? <KeyHint keys={keys} size="s" className="dv-tooltip__keys" /> : null}
    </div>
  );
}

export interface TooltipProps {
  content: ReactNode;
  /** A shortcut shown as keycaps after the text: "Ctrl+U". */
  keys?: string | undefined;
  placement?: Placement;
  /** Hover delay in ms. Keyboard focus shows the tooltip at once. */
  delay?: number;
  /**
   * Link the tooltip to the trigger with aria-describedby (default). Turn off when the tooltip only
   * repeats the trigger's own accessible name, as IconButton does.
   */
  describe?: boolean;
  disabled?: boolean;
  /**
   * A tap on touch shows it for a few seconds: for a reason that must reach people without hover
   * (why a button is disabled).
   */
  showOnTap?: boolean;
  children: ReactElement;
}

let lastHidden = 0;

/** A hint on hover and keyboard focus. Escape hides it. The trigger must be focusable. */
export function Tooltip({ content, keys, placement = "bottom", delay = 450, describe = true, disabled, showOnTap, children }: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const [bubble, setBubble] = useState<HTMLDivElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const childProps = (isValidElement(children) ? children.props : {}) as Record<string, unknown> & { ref?: Ref<HTMLElement> };
  const ref = useMergedRef<HTMLElement>(anchor, childProps.ref);

  const show = (now: boolean) => {
    if (disabled) return;
    clearTimeout(timer.current);
    // Moving between toolbar buttons: no second wait.
    const warm = Date.now() - lastHidden < 400;
    if (now || warm) setOpen(true);
    else timer.current = setTimeout(() => setOpen(true), delay);
  };
  const hide = () => {
    clearTimeout(timer.current);
    setOpen((o) => {
      if (o) lastHidden = Date.now();
      return false;
    });
  };

  useEffect(() => () => clearTimeout(timer.current), []);
  // Turning the tooltip off (e.g. while its button's menu is open) hides it at once.
  useEffect(() => {
    if (disabled) hide();
  }, [disabled]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !anchor.current || !bubble) {
      setPos(null);
      return;
    }
    const a = anchor.current.getBoundingClientRect();
    const b = bubble.getBoundingClientRect();
    const p = placePanel(a, { width: b.width, height: b.height }, placement);
    setPos({ top: p.top, left: p.left });
  }, [open, placement, bubble]);

  const call = (name: string, e: unknown) => {
    const fn = childProps[name];
    if (typeof fn === "function") fn(e);
  };

  const trigger = cloneElement(children as ReactElement<Record<string, unknown>>, {
    ref,
    "aria-describedby": describe && open ? cx(childProps["aria-describedby"] as string, id) : childProps["aria-describedby"],
    onPointerEnter: (e: PointerEvent) => {
      call("onPointerEnter", e);
      if ((e as unknown as { pointerType?: string }).pointerType !== "touch") show(false);
    },
    onPointerLeave: (e: unknown) => {
      call("onPointerLeave", e);
      // A finger "leaves" as it lifts: a tooltip shown by the tap stays until its timer ends.
      if (showOnTap && (e as { pointerType?: string }).pointerType === "touch") return;
      hide();
    },
    onPointerDown: (e: unknown) => {
      call("onPointerDown", e);
      if (showOnTap && (e as { pointerType?: string }).pointerType === "touch") {
        show(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(hide, 3500);
        return;
      }
      hide();
    },
    onFocus: (e: unknown) => {
      call("onFocus", e);
      if (lastInputWasKeyboard()) show(true);
    },
    onBlur: (e: unknown) => {
      call("onBlur", e);
      hide();
    },
  });

  const style: CSSProperties = pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" };
  return (
    <>
      {trigger}
      {open ? (
        <Portal>
          <TooltipBubble ref={setBubble} id={id} content={content} keys={keys} className="dv-tooltip--floating" style={style} />
        </Portal>
      ) : null}
    </>
  );
}
