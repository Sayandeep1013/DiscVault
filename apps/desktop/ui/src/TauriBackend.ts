import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { CmdError } from "./generated/CmdError";
import type { DriveEvent } from "./generated/DriveEvent";
import type { Listing } from "./generated/Listing";

/*
 * The desktop's DriveBackend (ARCHITECTURE §1.3): one `invoke` per method and
 * one Channel for `subscribe`. This preview implements the slice T1.4 needs
 * (start, sign in, list, upload by path, cancel, native drops, events). The
 * interface types below follow §1.3's shape; they move to packages/drive (and
 * this file imports them from there) once that package is on main.
 */

export interface Capabilities {
  /** Real paths: drops from Explorer, pickers. */
  localPaths: boolean;
  /** Transfers survive closing the window (tray). */
  background: boolean;
  multiAccount: boolean;
  /** null: no limit (the engine streams from disk). */
  maxUploadBytes: number | null;
  updates: boolean;
  startWithWindows: boolean;
}

export type UploadSource =
  | { kind: "paths"; paths: string[] }
  | { kind: "files"; files: File[]; relativePaths?: string[] };

/** An Explorer drag over the window, with full paths on enter and drop. */
export type NativeDrop =
  | { type: "enter"; paths: string[] }
  | { type: "over" }
  | { type: "drop"; paths: string[] }
  | { type: "leave" };

/** The part of §1.3's DriveBackend this preview has. */
export interface DriveBackendSlice {
  readonly kind: "web" | "desktop";
  readonly capabilities: Capabilities;
  /** Once at launch (a reopened window calls it too; the engine starts once). */
  start(): Promise<void>;
  /** Desktop: the browser sign-in (loopback + PKCE). The account arrives as an event. */
  addAccount(): Promise<void>;
  list(): Promise<Listing>;
  upload(source: UploadSource): Promise<void>;
  cancel(id: string): Promise<void>;
  onNativeDrop?(handler: (e: NativeDrop) => void): () => void;
  subscribe(listener: (e: DriveEvent) => void): () => void;
}

/** A command failed: the engine's sentence, with a stable code. */
export class BackendError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BackendError";
  }
}

function asError(e: unknown): BackendError {
  if (e && typeof e === "object" && "code" in e && "message" in e) {
    const c = e as CmdError;
    return new BackendError(c.code, c.message);
  }
  return new BackendError("ipc", String(e));
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw asError(e);
  }
}

export class TauriBackend implements DriveBackendSlice {
  readonly kind = "desktop" as const;
  readonly capabilities: Capabilities = {
    localPaths: true,
    background: true,
    multiAccount: false,
    maxUploadBytes: null,
    updates: false,
    startWithWindows: false,
  };

  private listeners = new Set<(e: DriveEvent) => void>();
  private channel: Channel<DriveEvent> | null = null;
  private dropHandlers = new Set<(e: NativeDrop) => void>();
  private dropListening: Promise<() => void> | null = null;

  start(): Promise<void> {
    return call("start");
  }

  addAccount(): Promise<void> {
    return call("sign_in");
  }

  list(): Promise<Listing> {
    return call("list");
  }

  upload(source: UploadSource): Promise<void> {
    if (source.kind !== "paths") {
      return Promise.reject(new BackendError("unsupported", "The desktop app uploads files by their paths."));
    }
    return call("upload", { paths: source.paths });
  }

  cancel(id: string): Promise<void> {
    return call("cancel", { id });
  }

  /**
   * The one event channel. The first listener opens it (the engine sends a
   * snapshot first, then every event, in order); later ones share it.
   */
  subscribe(listener: (e: DriveEvent) => void): () => void {
    this.listeners.add(listener);
    if (!this.channel) {
      const channel = new Channel<DriveEvent>();
      channel.onmessage = (e) => {
        for (const l of this.listeners) l(e);
      };
      this.channel = channel;
      call("subscribe", { onEvent: channel }).catch((e: unknown) => {
        console.error("subscribe failed", e);
        this.channel = null;
      });
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Explorer drops with full paths, folders included, through Tauri's
   * drag-drop event (HTML5 drop inside the page is off while it's on).
   */
  onNativeDrop(handler: (e: NativeDrop) => void): () => void {
    this.dropHandlers.add(handler);
    if (!this.dropListening) {
      this.dropListening = getCurrentWebview().onDragDropEvent((event) => {
        const p = event.payload;
        switch (p.type) {
          case "enter":
            this.dispatchDrop({ type: "enter", paths: p.paths });
            break;
          case "drop":
            this.dispatchDrop({ type: "drop", paths: p.paths });
            break;
          case "over":
            this.dispatchDrop({ type: "over" });
            break;
          default:
            this.dispatchDrop({ type: "leave" });
        }
      });
    }
    return () => {
      this.dropHandlers.delete(handler);
    };
  }

  /** Hands a drop to the handlers: from the webview event, or from the CI test hook (main.tsx). */
  dispatchDrop(e: NativeDrop): void {
    for (const h of this.dropHandlers) h(e);
  }
}
