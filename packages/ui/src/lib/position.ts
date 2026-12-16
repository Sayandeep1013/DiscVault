export type Placement = "bottom-start" | "bottom-end" | "top-start" | "top-end" | "bottom" | "top" | "right-start";

export interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface Positioned {
  top: number;
  left: number;
  /** Where the panel ended up, after flipping to stay on screen. */
  placement: Placement;
  /** For transform-origin, so the panel pops from its anchor. */
  origin: string;
}

const GAP = 6;
const MARGIN = 8;

/**
 * Places a floating panel of `size` next to `anchor`, flipping above/below and clamping to the
 * viewport so menus near an edge stay fully visible.
 */
export function placePanel(
  anchor: Rect,
  size: { width: number; height: number },
  placement: Placement,
  viewport: { width: number; height: number } = {
    width: typeof window === "undefined" ? 1280 : window.innerWidth,
    height: typeof window === "undefined" ? 800 : window.innerHeight,
  },
  gap = GAP
): Positioned {
  let p = placement;
  const below = anchor.top + anchor.height + gap;
  const above = anchor.top - gap - size.height;
  let top: number;
  let left: number;

  if (p === "right-start") {
    left = anchor.left + anchor.width + 2;
    top = anchor.top - 6;
    if (left + size.width > viewport.width - MARGIN) left = anchor.left - size.width - 2;
  } else {
    const wantsTop = p.startsWith("top");
    if (wantsTop && above < MARGIN && below + size.height <= viewport.height - MARGIN) p = p.replace("top", "bottom") as Placement;
    if (!wantsTop && below + size.height > viewport.height - MARGIN && above >= MARGIN) p = p.replace("bottom", "top") as Placement;
    top = p.startsWith("top") ? above : below;
    if (p.endsWith("end")) left = anchor.left + anchor.width - size.width;
    else if (p === "top" || p === "bottom") left = anchor.left + anchor.width / 2 - size.width / 2;
    else left = anchor.left;
  }
  left = Math.max(MARGIN, Math.min(left, viewport.width - size.width - MARGIN));
  top = Math.max(MARGIN, Math.min(top, viewport.height - size.height - MARGIN));
  const vert = p.startsWith("top") ? "bottom" : "top";
  const horiz = p.endsWith("end") ? "right" : p === "top" || p === "bottom" ? "center" : "left";
  return { top, left, placement: p, origin: `${vert} ${horiz}` };
}
