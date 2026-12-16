"use client";
import {
  type ComponentPropsWithRef,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import { IconButton } from "./Button";
import { Icon } from "./Icon";
import { Portal } from "./Root";

export interface ToastOptions {
  message: ReactNode;
  icon?: IconName;
  tone?: "default" | "ok" | "warn";
  /** One follow-up action, e.g. Undo or Show. */
  action?: { label: string; onClick: () => void };
  /** Milliseconds before it goes. 0 keeps it until dismissed. Default 5000. */
  duration?: number;
  id?: string;
}

export interface ToastViewProps extends ComponentPropsWithRef<"div"> {
  message: ReactNode;
  icon?: IconName | undefined;
  tone?: ToastOptions["tone"];
  action?: ToastOptions["action"];
  onDismiss?: (() => void) | undefined;
  leaving?: boolean;
}

/** One toast, as drawn: ink in light, marigold in dark. */
export function ToastView({ message, icon, tone = "default", action, onDismiss, leaving, className, ...rest }: ToastViewProps) {
  return (
    <div className={cx("dv-toast", `dv-toast--${tone}`, leaving && "is-leaving", className)} {...rest}>
      {icon ? <Icon name={icon} size={17} className="dv-toast__icon" /> : null}
      <span className="dv-toast__msg">{message}</span>
      {action ? (
        <button
          type="button"
          className="dv-toast__action"
          onClick={() => {
            action.onClick();
            onDismiss?.();
          }}
        >
          {action.label}
        </button>
      ) : null}
      {onDismiss ? <IconButton icon="x" label="Dismiss" size="s" onClick={onDismiss} tooltip={false} className="dv-toast__close" /> : null}
    </div>
  );
}

interface Live extends ToastOptions {
  id: string;
  leaving: boolean;
}

interface ToastApi {
  show: (t: ToastOptions) => string;
  dismiss: (id: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

/** Shows toasts from useToast(). Place once near the root (inside DvRoot when you use it). */
export function ToastProvider({ children, max = 3 }: { children?: ReactNode; max?: number }) {
  const [list, setList] = useState<Live[]>([]);
  const timers = useRef(new Map<string, { left: number; started: number; t?: ReturnType<typeof setTimeout> }>());
  const region = useRef<HTMLElement | null>(null);
  const hovered = useRef(false);
  const seq = useRef(0);
  const [announce, setAnnounce] = useState<{ polite: ReactNode; assertive: ReactNode }>({ polite: null, assertive: null });

  // Timers wait while the pointer is over the toasts or focus is inside them.
  const isPaused = () => {
    const active = typeof document === "undefined" ? null : document.activeElement;
    return hovered.current || (!!active && !!region.current?.contains(active));
  };

  const remove = useCallback((id: string) => {
    const tm = timers.current.get(id);
    if (tm?.t) clearTimeout(tm.t);
    timers.current.delete(id);
    setList((l) => l.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
    setTimeout(() => setList((l) => l.filter((x) => x.id !== id)), 170); // the 160 ms exit
  }, []);

  const arm = useCallback(
    (id: string) => {
      const tm = timers.current.get(id);
      if (!tm || tm.left <= 0 || tm.t || isPaused()) return;
      tm.started = Date.now();
      tm.t = setTimeout(() => remove(id), tm.left);
    },
    // biome-ignore lint/correctness/useExhaustiveDependencies: isPaused reads refs
    [remove]
  );

  const show = useCallback(
    (t: ToastOptions) => {
      const id = t.id ?? `t${++seq.current}`;
      const duration = t.duration ?? 5000;
      setList((l) => {
        const next = [...l.filter((x) => x.id !== id), { ...t, id, leaving: false }];
        return next.slice(-max);
      });
      setAnnounce(t.tone === "warn" ? { polite: null, assertive: t.message } : { polite: t.message, assertive: null });
      const old = timers.current.get(id);
      if (old?.t) clearTimeout(old.t);
      timers.current.set(id, { left: duration, started: Date.now() });
      arm(id);
      return id;
    },
    [arm, max]
  );

  const pause = () => {
    for (const tm of timers.current.values()) {
      if (tm.t) {
        clearTimeout(tm.t);
        tm.t = undefined;
        tm.left -= Date.now() - tm.started;
      }
    }
  };
  const resume = () => {
    for (const id of timers.current.keys()) arm(id);
  };

  // The last toast went away under the pointer: an empty region can't be hovered, and no
  // pointerleave may ever come for it, so don't let the next toast wait forever.
  useEffect(() => {
    if (list.length === 0) hovered.current = false;
  }, [list.length]);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const tm of map.values()) if (tm.t) clearTimeout(tm.t);
    };
  }, []);

  const api = useMemo(() => ({ show, dismiss: remove }), [show, remove]);
  return (
    <ToastContext.Provider value={api}>
      {children}
      <Portal>
        <section
          ref={region}
          className="dv-toasts"
          aria-label="Notifications"
          onPointerEnter={() => {
            hovered.current = true;
            pause();
          }}
          onPointerLeave={() => {
            hovered.current = false;
            resume();
          }}
          onFocus={pause}
          onBlur={() => setTimeout(resume, 0)}
        >
          {list.map((t) => (
            <ToastView
              key={t.id}
              message={t.message}
              icon={t.icon}
              tone={t.tone}
              action={t.action}
              leaving={t.leaving}
              onDismiss={() => remove(t.id)}
            />
          ))}
        </section>
        {/* Live regions that exist before any toast, so screen readers announce each one. */}
        <div className="dv-visually-hidden" role="status" aria-live="polite">
          {announce.polite}
        </div>
        <div className="dv-visually-hidden" role="alert" aria-live="assertive">
          {announce.assertive}
        </div>
      </Portal>
    </ToastContext.Provider>
  );
}

/** show({ message, icon, action }) returns an id; dismiss(id) removes it early. */
export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast() needs a <ToastProvider> above it");
  return ctx;
}
