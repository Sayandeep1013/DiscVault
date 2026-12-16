"use client";
import { createContext, useContext, useState, useSyncExternalStore, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../lib/cx";

export type Theme = "light" | "dark" | "system";

/** undefined: no DvRoot above (use the shared layer); null: inside a DvRoot whose layer is not mounted yet. */
const LayerContext = createContext<HTMLElement | null | undefined>(undefined);

export interface DvRootProps extends HTMLAttributes<HTMLDivElement> {
  theme?: Theme;
  density?: "comfortable" | "compact";
  /** Settings > Reduce motion. The OS setting (prefers-reduced-motion) is always respected as well. */
  reduceMotion?: boolean;
  children?: ReactNode;
}

/**
 * Optional wrapper that applies the DiscVault font, colours and theme to its subtree and owns a
 * portal layer, so menus, dialogs and toasts opened inside it get the same theme.
 * Apps that set data-theme on <html> themselves can skip it.
 */
export function DvRoot({ theme = "light", density, reduceMotion, className, children, ...rest }: DvRootProps) {
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  return (
    <div
      {...rest}
      className={cx("dv-root", className)}
      data-theme={theme}
      data-density={density === "compact" ? "compact" : undefined}
      data-motion={reduceMotion ? "reduce" : undefined}
    >
      <LayerContext.Provider value={layer}>{children}</LayerContext.Provider>
      <div className="dv-layer" ref={setLayer} />
    </div>
  );
}

let globalLayer: HTMLElement | null = null;
function getGlobalLayer(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  if (globalLayer?.isConnected) return globalLayer;
  globalLayer = document.createElement("div");
  globalLayer.className = "dv-layer";
  globalLayer.setAttribute("data-dv-layer", "");
  document.body.appendChild(globalLayer);
  return globalLayer;
}

const noSubscribe = () => () => {};
const noLayer = () => null;

/**
 * The element overlays render into: the nearest DvRoot's layer, or one shared layer on <body>.
 * The shared layer is there on the first client render (an overlay that opens never renders
 * empty first), and null on the server and during hydration.
 */
export function useLayer(): HTMLElement | null {
  const ctx = useContext(LayerContext);
  const shared = useSyncExternalStore(noSubscribe, ctx === undefined ? getGlobalLayer : noLayer, noLayer);
  return ctx === undefined ? shared : ctx;
}

/** Renders children into the overlay layer (client only; nothing on the server). */
export function Portal({ children }: { children: ReactNode }) {
  const layer = useLayer();
  return layer ? createPortal(children, layer) : null;
}
