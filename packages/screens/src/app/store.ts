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
}

const PERSIST = /^(me|drives|folders:|list:folder:)/;

export class DriveStore {
  private entries = new Map<string, Entry<unknown>>();
  private listeners = new Set<() => void>();
  private inflight = new Map<string, Promise<unknown>>();
  private loaders = new Map<string, () => Promise<unknown>>();

  constructor(
    private storage: StorageLike | null = null,
    private ns = "dv-drive:v1:"
  ) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit() {
    for (const fn of this.listeners) fn();
  }

  get<T>(key: string): Entry<T> | undefined {
    let e = this.entries.get(key);
    if (!e && this.storage && PERSIST.test(key)) {
      try {
        const raw = this.storage.getItem(this.ns + key);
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
    this.put(key, { ...prev, loading: true, stale: prev?.stale ?? false });
    const p = loader()
      .then((data) => {
        this.put(key, { data, loading: false, stale: false });
        if (this.storage && PERSIST.test(key)) {
          try {
            this.storage.setItem(this.ns + key, JSON.stringify(data));
          } catch {
            /* storage full or blocked: the cache is optional */
          }
        }
        return data;
      })
      .catch((err: unknown) => {
        const error = err instanceof DriveError ? err : new DriveError(err instanceof Error ? err.message : String(err));
        const cur = this.get<T>(key);
        this.put(key, { data: cur?.data, error, loading: false, stale: true });
        return undefined;
      })
      .finally(() => this.inflight.delete(key));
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
      this.entries.set(key, { ...e, stale: true });
      any = true;
    }
    if (any) this.emit();
  }

  /** Refetch every entry that failed (after the connection comes back). */
  retryFailed() {
    this.invalidate((k) => !!this.entries.get(k)?.error);
  }

  hasMounted(key: string): boolean {
    return this.loaders.has(key);
  }

  clear() {
    this.entries.clear();
    if (this.storage) {
      try {
        for (const k of ["me", "drives"]) this.storage.removeItem(this.ns + k);
      } catch {
        /* ignore */
      }
    }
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
