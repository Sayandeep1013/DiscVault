"use client";
import { useDrive } from "./context";

/** The drive's shortcuts. The website avoids the browser's own chords; the desktop app keeps Explorer's. */
export interface KeyMap {
  search: string;
  newFolder: string;
  upload: string;
  uploadFolder: string;
  /** Show or hide Details. A single key ("I") works while the list has focus. */
  details: string;
  /** Show or hide Transfers (the desktop only: Ctrl+J is the browser's Downloads). */
  transfers?: string;
  /** While the list has focus. */
  copyLink: string;
  /** Type a location in the path bar. */
  editPath: string;
  help: string;
}

/**
 * The website: Drive's keys. Ctrl+Shift+N (a private window), Ctrl+U (view source), Ctrl+J
 * (downloads), Ctrl+L and Alt+D (the address bar) and Ctrl+I (page info) all belong to the browser.
 */
export const WEB_KEYS: KeyMap = {
  search: "Ctrl+K",
  newFolder: "Shift+F",
  upload: "Shift+U",
  uploadFolder: "Alt+Shift+U",
  details: "I",
  copyLink: "Shift+L",
  editPath: "F4",
  help: "Ctrl+/",
};

/** The desktop app: Explorer's keys, which no browser takes first there. */
export const DESKTOP_KEYS: KeyMap = {
  search: "Ctrl+K",
  newFolder: "Ctrl+Shift+N",
  upload: "Ctrl+U",
  uploadFolder: "Ctrl+Shift+U",
  details: "Ctrl+I",
  transfers: "Ctrl+J",
  copyLink: "Ctrl+L",
  editPath: "Alt+D",
  help: "Ctrl+/",
};

/** A key with no Ctrl or Alt ("S", "Shift+F", "/"): it can be turned off (WCAG 2.1.4). */
export function isSingleKey(keys: string): boolean {
  return !/\b(ctrl|control|cmd|meta|alt)\b/i.test(keys);
}

/** The keys for this app: the desktop (real local paths) keeps Explorer's, the website Drive's. */
export function keyMapFor(desktop: boolean): KeyMap {
  return desktop ? DESKTOP_KEYS : WEB_KEYS;
}

export function useKeys(): KeyMap {
  return keyMapFor(useDrive().backend.capabilities.localPaths);
}
