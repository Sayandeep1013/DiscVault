/**
 * Keyboard shortcuts written as "Ctrl+K", "Ctrl+Shift+U", "F2", "Del", "Alt+D", "?".
 * The same string drives the key hint (<KeyHint keys="Ctrl+K">), aria-keyshortcuts and matching.
 */

const ARIA_NAMES: Record<string, string> = {
  ctrl: "Control",
  control: "Control",
  shift: "Shift",
  alt: "Alt",
  meta: "Meta",
  cmd: "Meta",
  del: "Delete",
  delete: "Delete",
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  space: "Space",
  backspace: "Backspace",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  "↑": "ArrowUp",
  "↓": "ArrowDown",
  "←": "ArrowLeft",
  "→": "ArrowRight",
};

/** Splits "Ctrl+Shift+U" into ["Ctrl", "Shift", "U"]. A lone "+" stays a key. */
export function splitKeys(keys: string): string[] {
  if (keys === "+") return ["+"];
  return keys
    .split(/\+(?!$)/)
    .map((k) => k.trim())
    .filter(Boolean);
}

/** The value for aria-keyshortcuts: "Control+Shift+U". */
export function ariaKeys(keys: string | undefined): string | undefined {
  if (!keys) return undefined;
  return splitKeys(keys)
    .map((k) => ARIA_NAMES[k.toLowerCase()] ?? (k.length === 1 ? k.toUpperCase() : k))
    .join("+");
}

interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** True when a keyboard event is exactly this shortcut. "Ctrl" also matches Cmd on macOS. */
export function matchKeys(e: KeyLike, keys: string): boolean {
  const parts = splitKeys(keys).map((k) => k.toLowerCase());
  const want = { ctrl: false, shift: false, alt: false };
  let main = "";
  for (const p of parts) {
    if (p === "ctrl" || p === "control" || p === "cmd" || p === "meta") want.ctrl = true;
    else if (p === "shift") want.shift = true;
    else if (p === "alt") want.alt = true;
    else main = p;
  }
  const key = e.key.toLowerCase();
  const aria = (ARIA_NAMES[main] ?? main).toLowerCase();
  const keyOk = key === main || key === aria || (main === "space" && key === " ");
  // "?" and other shifted symbols: don't insist on Shift being up.
  const shiftOk = want.shift === e.shiftKey || (!want.shift && main.length === 1 && !/[a-z0-9]/.test(main));
  return keyOk && want.ctrl === (e.ctrlKey || e.metaKey) && want.alt === e.altKey && shiftOk;
}
