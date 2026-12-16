"use client";
import type {
  Account,
  ConnectionState,
  Drive,
  DriveBackend,
  DriveError,
  DriveFolder,
  DriveItem,
  FolderRef,
  Listing,
  Place,
  Transfer,
} from "@discvault/drive";
import type { SortState, Theme } from "@discvault/ui";
import { createContext, useContext } from "react";
import type { Pickers, UploadEntry } from "../lib/pick";
import type { DriveNav } from "./routes";
import { type DriveStore, useResource } from "./store";

/** Links to pages the host app owns (the website's sign-in, setup, settings and help pages). */
export interface HostLinks {
  /** Where "Sign in with Discord" goes (default: backend.signInUrl()). */
  signIn?: string;
  /** How DiscVault works (web: /help). */
  help?: string;
  /** Connect a vault channel (web: /setup). */
  setup?: string;
  /** Account settings (web: /settings). */
  settings?: string;
  /** An older site to go back to, if the host still has one. */
  classic?: string;
}

export type DialogState =
  | { kind: "newFolder"; at: FolderRef }
  | { kind: "rename"; item: DriveItem }
  | { kind: "move"; items: DriveItem[]; from: FolderRef }
  | { kind: "upload"; to: FolderRef; entries: UploadEntry[]; folders: string[] }
  | { kind: "palette"; query?: string }
  | { kind: "members"; driveId: string }
  | { kind: "invite"; driveId: string }
  | { kind: "join" }
  | { kind: "keys" }
  | {
      kind: "confirm";
      title: string;
      body: string;
      confirm: string;
      danger?: boolean;
      onConfirm: () => Promise<void> | void;
    };

export type Panel = "details" | "transfers" | null;
export type ViewMode = "list" | "grid";

export interface DriveContextValue {
  backend: DriveBackend;
  store: DriveStore;
  nav: DriveNav;
  links: HostLinks;
  pickers: Pickers;
  me: Account | null | undefined;
  drives: Drive[] | undefined;
  /** Set when the drives list failed and none is cached. */
  drivesError?: DriveError;
  reloadDrives: () => void;
  connection: ConnectionState;
  theme: Theme;
  setTheme: (t: Theme) => void;
  view: ViewMode;
  setView: (v: ViewMode) => void;
  /** The sort each kind of view keeps ("folder", "recent", "trash"…), remembered between visits. */
  sorts: Readonly<Record<string, SortState>>;
  setSort: (kind: string, s: SortState) => void;
  panel: Panel;
  setPanel: (p: Panel) => void;
  dialog: DialogState | null;
  openDialog: (d: DialogState) => void;
  closeDialog: () => void;
  transfers: Transfer[];
  /** Ask the store to refetch after a change. */
  refresh: (driveId?: string) => void;
  /** Absolute URL for a route (Copy link). */
  absolute: (href: string) => string;
  /** The clock for relative dates. */
  now: () => Date;
}

export const DriveContext = createContext<DriveContextValue | null>(null);

export function useDrive(): DriveContextValue {
  const ctx = useContext(DriveContext);
  if (!ctx) throw new Error("useDrive() needs <DriveApp> above it");
  return ctx;
}

export function useDriveNav(): DriveNav {
  return useDrive().nav;
}

/* ------------------------------------------------------------- data hooks */

export const placeKey = (p: Place): string =>
  p.view === "folder" ? `list:folder:${p.driveId}:${p.folderId ?? ""}` : p.view === "trash" ? `list:trash:${p.driveId ?? ""}` : `list:${p.view}`;

export function useFolders(driveId: string | null | undefined) {
  const { store, backend } = useDrive();
  return useResource<DriveFolder[]>(store, driveId ? `folders:${driveId}` : null, () => backend.folders(driveId as string));
}

export function useListing(place: Place | null) {
  const { store, backend } = useDrive();
  return useResource<Listing>(store, place ? placeKey(place) : null, () => backend.list(place as Place));
}
