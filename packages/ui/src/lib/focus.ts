const FOCUSABLE = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "[tabindex]",
  "[contenteditable='true']",
].join(",");

/** Tabbable elements inside `root`, in DOM order (tabindex < 0, hidden and inert ones skipped). */
export function tabbables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.closest("[inert]")) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    // jsdom has no layout; in a browser skip elements that aren't rendered.
    if (typeof el.getClientRects === "function" && el.getClientRects().length === 0 && !isJsdom()) return false;
    return true;
  });
}

function isJsdom(): boolean {
  return typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
}
