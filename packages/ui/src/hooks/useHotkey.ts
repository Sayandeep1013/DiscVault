"use client";
import { useEffect, useRef } from "react";
import { matchKeys } from "../lib/keys";

/**
 * Calls `handler` when the shortcut is pressed anywhere in the document.
 * Ignored while typing in a text field, unless the shortcut has Ctrl or Alt (so Ctrl+K works everywhere).
 */
export function useHotkey(keys: string | undefined, handler: (e: KeyboardEvent) => void, enabled = true): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!keys || !enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (!matchKeys(e, keys)) return;
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      if (typing && !e.ctrlKey && !e.metaKey && !e.altKey) return;
      e.preventDefault();
      ref.current(e);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [keys, enabled]);
}
