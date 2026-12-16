"use client";
import { createContext, useContext, useEffect, useState, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../lib/cx";

export type Theme = "light" | "dark" | "system";

const LayerContext = createContext<HTMLElement | null>(null);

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

/** The element overlays render into: the nearest DvRoot's layer, or one shared layer on <body>. */
export function useLayer(): HTMLElement | null {
  const ctx = useContext(LayerContext);
  const [fallback, setFallback] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!ctx) setFallback(getGlobalLayer());
  }, [ctx]);
  return ctx ?? fallback;
}

/** Renders children into the overlay layer (client only; nothing on the server). */
export function Portal({ children }: { children: ReactNode }) {
  const layer = useLayer();
  return layer ? createPortal(children, layer) : null;
}
