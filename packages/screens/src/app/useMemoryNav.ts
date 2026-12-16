"use client";
import { useCallback, useMemo, useState } from "react";
import { type DriveNav, hrefOf, type Route, sameRoute } from "./routes";

/** In-memory routes with back and forward: the desktop app, the gallery and tests. */
export function useMemoryNav(initial: Route = { view: "drive", path: [] }, base = "/drive"): DriveNav {
  const [hist, setHist] = useState<{ stack: Route[]; at: number }>({ stack: [initial], at: 0 });
  const go = useCallback((route: Route, opts?: { replace?: boolean }) => {
    setHist((h) => {
      const cur = h.stack[h.at];
      if (cur && sameRoute(cur, route) && cur.view === route.view) return h;
      if (opts?.replace) {
        const stack = [...h.stack];
        stack[h.at] = route;
        return { stack, at: h.at };
      }
      const stack = [...h.stack.slice(0, h.at + 1), route];
      return { stack, at: stack.length - 1 };
    });
  }, []);
  const back = useCallback(() => setHist((h) => (h.at > 0 ? { ...h, at: h.at - 1 } : h)), []);
  const forward = useCallback(() => setHist((h) => (h.at < h.stack.length - 1 ? { ...h, at: h.at + 1 } : h)), []);
  const route = hist.stack[hist.at] ?? initial;
  return useMemo(() => ({ route, go, back, forward, href: (r: Route) => hrefOf(r, base) }), [route, go, back, forward, base]);
}
