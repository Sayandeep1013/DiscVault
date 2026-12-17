"use client";
import { DriveError } from "@discvault/drive";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

/**
 * A small cache in front of the DriveBackend: every list is kept, shown at once the next time,
 * and refreshed behind it (stale-while-revalidate). Lists of folders and drives are also saved
 * to storage (localStorage on the web), so a reload shows the last files while the server wakes.
 */

export interface Entry<T> {
  data?: T;
  error?: DriveError;
  loading: boolean;
  /** Needs a refetch (something changed, or it came from storage). */
  stale: boolean;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /** localStorage has these; with them, clearing finds every key of ours. */
  readonly length?: number;
  key?(index: number): string | null;
}

const PERSIST = /^(me|drives|folders:|list:folder:)/;
/** Where the saved lists live. Everything but "me" sits under the signed-in user's id. */
export const CACHE_PREFIX = "dv-drive:v1:";
/** Remembered per person and wiped with the cache: the drive /drive opens. */
export const LAST_DRIVE_KEY = "dv-last-drive";

/**
 * Removes every saved list and the last-opened drive: on sign-out, and when someone else signs in.
 * Hosts call it too (the website's Settings → Sign out). Theme and view stay; they aren't private.
 */
export function clearDriveCache(storage: StorageLike | null | undefined, prefix = CACHE_PREFIX): void {
  if (!storage) return;
  try {
    const keys: string[] = [];
    if (typeof storage.length === "number" && storage.key) {
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k?.startsWith(prefix)) keys.push(k);
      }
    } else {
      keys.push(`${prefix}me`);
    }
    for (const k of keys) storage.removeItem(k);
    storage.removeItem(LAST_DRIVE_KEY);
  } catch {
    /* storage blocked: nothing was saved either */
  }
}

export class DriveStore {
  private entries = new Map<string, Entry<unknown>>();
  private listeners = new Set<() => void>();
  private inflight = new Map<string, Promise<unknown>>();
  private loaders = new Map<string, () => Promise<unknown>>();
  /** Invalidated while a load ran: what it brings may be from before the change, so it loads again. */
  private changedMeanwhile = new Set<string>();

  /** Whose lists the saved cache holds: from the saved "me" until the live one arrives. */
  private user: string | null;
  /** After clear(): nothing more is saved here, even if lists load again before the page goes. */
  private signedOut = false;
  /** Bumped by reset(): a load that started before it doesn't land afterwards. */
  private generation = 0;

  constructor(
    private storage: StorageLike | null = null,
    private ns = CACHE_PREFIX
  ) {
    this.user = null;
    try {
      const raw = storage?.getItem(`${ns}me`);
      const me = raw ? (JSON.parse(raw) as { id?: unknown } | null) : null;
      if (me && typeof me.id === "string") this.user = me.id;
    } catch {
      /* a broken cache: treated as empty */
    }
  }

  /** The storage key for a cache key; null when nothing may be saved (nobody signed in). */
  private storageKey(key: string): string | null {
    if (!this.storage || this.signedOut || !PERSIST.test(key)) return null;
    if (key === "me") return `${this.ns}me`;
    return this.user ? `${this.ns}${this.user}:${key}` : null;
  }

  /** The signed-in user is known (or known to be nobody). Someone else's saved lists go. */
  private setUser(id: string | null) {
    if (id === this.user) return;
    const hadSaved = this.user !== null;
    clearDriveCache(this.storage, this.ns);
    this.user = id;
    if (hadSaved) {
      // What came from the other person's cache must not stay on screen.
      for (const k of [...this.entries.keys()]) if (k !== "me" && this.entries.get(k)?.stale) this.entries.delete(k);
    }
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit() {
    for (const fn of this.listeners) fn();
  }

  get<T>(key: string): Entry<T> | undefined {
    let e = this.entries.get(key);
    const sk = e ? null : this.storageKey(key);
    if (sk && this.storage) {
      try {
        const raw = this.storage.getItem(sk);
        if (raw) {
          e = { data: JSON.parse(raw), loading: false, stale: true };
          this.entries.set(key, e);
        }
      } catch {
        /* a broken cache entry: ignore it */
      }
    }
    return e as Entry<T> | undefined;
  }

  private put(key: string, e: Entry<unknown>) {
    this.entries.set(key, e);
    this.emit();
  }

  /** Fetches (once at a time per key) and stores the result; keeps the old data on failure. */
  load<T>(key: string, loader: () => Promise<T>): Promise<T | undefined> {
    this.loaders.set(key, loader);
    const running = this.inflight.get(key);
    if (running) return running as Promise<T | undefined>;
    const prev = this.get<T>(key);
    this.changedMeanwhile.delete(key);
    this.put(key, { ...prev, loading: true, stale: prev?.stale ?? false });
    const gen = this.generation;
    const p = loader()
      .then((data) => {
        if (gen !== this.generation) return undefined;
        // done before it says so: a list that must load again starts a new load, not this one
        if (this.inflight.get(key) === p) this.inflight.delete(key);
        if (key === "me") this.setUser((data as { id?: string } | null)?.id ?? null);
        this.put(key, { data, loading: false, stale: this.changedMeanwhile.delete(key) });
        const sk = data == null ? null : this.storageKey(key);
        if (sk && this.storage) {
          try {
            this.storage.setItem(sk, JSON.stringify(data));
          } catch {
            /* storage full or blocked: the cache is optional */
          }
        }
        return data;
      })
      .catch((err: unknown) => {
        if (gen !== this.generation) return undefined;
        const error = err instanceof DriveError ? err : new DriveError(err instanceof Error ? err.message : String(err));
        const cur = this.get<T>(key);
        if (this.inflight.get(key) === p) this.inflight.delete(key);
        // Not stale: a failed load waits for Try again, a change, or the connection coming back
        // (retryFailed), instead of refetching in a loop on every render. A change while it ran
        // counts: it loads again once.
        this.put(key, { data: cur?.data, error, loading: false, stale: this.changedMeanwhile.delete(key) });
        return undefined;
      })
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return p;
  }

  /** Replace data at once (optimistic changes); the next refetch confirms it. */
  set<T>(key: string, update: (data: T | undefined) => T | undefined) {
    const cur = this.get<T>(key);
    this.put(key, { ...cur, data: update(cur?.data), loading: cur?.loading ?? false, stale: cur?.stale ?? false });
  }

  /** Marks entries stale and refetches the ones on screen (those with a loader). */
  invalidate(match: (key: string) => boolean = () => true) {
    let any = false;
    for (const [key, e] of this.entries) {
      if (!match(key)) continue;
      if (this.inflight.has(key)) this.changedMeanwhile.add(key);
      this.entries.set(key, { ...e, stale: true });
      any = true;
    }
    if (any) this.emit();
  }

  /** Refetch every entry that failed (after the connection comes back). Marks them stale, so the ones on screen reload. */
  retryFailed() {
    this.invalidate((k) => !!this.entries.get(k)?.error);
  }

  hasMounted(key: string): boolean {
    return this.loaders.has(key);
  }

  /**
   * Another account became active (switch, add, sign out of one): drop every list on screen and
   * load again as that account. Loads still running for the old one are ignored when they land.
   * Nothing is read from storage until the new account is known.
   */
  reset() {
    this.generation += 1;
    this.entries.clear();
    this.inflight.clear();
    this.changedMeanwhile.clear();
    this.user = null;
    try {
      this.storage?.removeItem(`${this.ns}me`);
    } catch {
      /* ignore */
    }
    this.emit();
  }

  /** Signing out: forget everything, here and in storage, and save nothing more from this page. */
  clear() {
    this.signedOut = true;
    this.entries.clear();
    clearDriveCache(this.storage, this.ns);
    this.user = null;
    this.emit();
  }
}

export interface Resource<T> extends Entry<T> {
  refreshing: boolean;
  reload: () => void;
}

/**
 * Data for `key` (null: nothing to load). Shows what's cached at once and refetches when the entry
 * is missing or stale. `loader` may change every render; the latest one is used.
 */
export function useResource<T>(store: DriveStore, key: string | null, loader: () => Promise<T>): Resource<T> {
  const ref = useRef(loader);
  ref.current = loader;
  const entry = useSyncExternalStore(
    store.subscribe,
    () => (key ? store.get<T>(key) : undefined),
    () => undefined
  );
  const needs = !!key && (!entry || entry.stale) && !entry?.loading;
  useEffect(() => {
    if (key && needs) void store.load(key, () => ref.current());
  }, [key, needs, store]);
  const reload = useCallback(() => {
    if (key) void store.load(key, () => ref.current());
  }, [key, store]);
  const waiting = !!key && entry?.data === undefined && !entry?.error;
  return {
    data: entry?.data,
    error: entry?.error,
    stale: entry?.stale ?? false,
    /** Nothing to show yet: draw skeletons. */
    loading: waiting,
    /** Refreshing behind data already on screen. */
    refreshing: !!entry?.loading && entry.data !== undefined,
    reload,
  };
}
