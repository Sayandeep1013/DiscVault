"use client";
import {
  type Account,
  type AllAccountsListing,
  type ConnectionState,
  type Drive,
  type DriveBackend,
  DriveError,
  type DriveFile,
  type DriveFolder,
  type DriveItem,
  type FolderRef,
  folderAt,
  indexFolders,
  type Listing,
  type Place,
  type SignedInAccount,
  type Transfer,
} from "@discvault/drive";
import type { SortState, Theme } from "@discvault/ui";
import { createContext, useContext } from "react";
import type { Pickers, UploadEntry } from "../lib/pick";
import type { DriveNav, SearchRoute } from "./routes";
import { type DriveStore, useResource } from "./store";

/** Links to pages the host app owns (the website's sign-in, setup, settings and help pages). */
export interface HostLinks {
  /** Where "Sign in with Discord" goes (default: backend.signInUrl()). */
  signIn?: string;
  /**
   * Where "Sign in with Discord" goes from the page on screen (`href`: nav.href of the route), so
   * sign-in comes back to it (web: /api/auth/login?next=…). Wins over `signIn`.
   */
  signInFor?: (href: string) => string;
  /** Where signing out lands, from the page on screen (web: /login?next=…). Default: backend.signInUrl(). */
  signedOutFor?: (href: string) => string;
  /** How DiscVault works (web: /help). */
  help?: string;
  /** Connect a vault channel (web: /setup). */
  setup?: string;
  /** "Pick the channel": Discord's own screen for the vault channel (web: /api/vault/connect?return=web). */
  pickChannel?: string;
  /** Add a server through a bot of your own (web: /setup?advanced=1). */
  addBot?: string;
  /** Open or import an old DISCVAULT: share code (web: /codes). */
  codes?: string;
  /** An older site to go back to, if the host still has one. */
  classic?: string;
  /**
   * The website's address, for Copy link from a host that isn't the website (desktop:
   * https://discvault.onrender.com), so the link opens in anyone's browser. Default: this page's origin.
   */
  site?: string;
}

export type DialogState =
  | { kind: "newFolder"; at: FolderRef }
  | { kind: "rename"; item: DriveItem }
  | { kind: "move"; items: DriveItem[]; from: FolderRef }
  | { kind: "upload"; to: FolderRef; entries: UploadEntry[]; folders: string[] }
  | { kind: "palette"; query?: string }
  | { kind: "members"; driveId: string }
  | { kind: "invite"; driveId: string }
  /** `code`: from a link (desktop: `discvault://join/<code>`), looked up straight away. */
  | { kind: "join"; code?: string }
  | { kind: "keys" }
  /** Copy didn't work (no clipboard permission): the link in a field to copy by hand. */
  | { kind: "copy"; title: string; url: string }
  | { kind: "folderDownload"; folder: DriveFolder }
  | {
      kind: "confirm";
      title: string;
      body: string;
      confirm: string;
      danger?: boolean;
      onConfirm: () => Promise<void> | void;
    };

/** "Open as…": a drive seen through another of your accounts, with the way back. */
export interface OpenedAs {
  /** The account you came from. */
  from: string;
  fromName: string;
  /** The account you're seeing it as. */
  as: string;
  driveId: string;
}

export type Panel = "details" | "transfers" | null;
export type ViewMode = "list" | "grid";

export interface DriveContextValue {
  backend: DriveBackend;
  store: DriveStore;
  nav: DriveNav;
  links: HostLinks;
  pickers: Pickers;
  me: Account | null | undefined;
  /** The accounts signed in here (one on the web). */
  accounts: SignedInAccount[] | undefined;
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
  /** Shortcuts without Ctrl or Alt ("Shift+F", "/", "?") are on; they can be turned off (remembered). */
  singleKeys: boolean;
  setSingleKeys: (on: boolean) => void;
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
  /** Set while a drive is open as another of your accounts. */
  openedAs: OpenedAs | null;
  setOpenedAs: (o: OpenedAs | null) => void;
  /** Settings > Appearance. */
  density: Density;
  setDensity: (d: Density) => void;
  reduceMotion: boolean;
  setReduceMotion: (on: boolean) => void;
  /** Opens Settings at one setting and highlights it (Ctrl+K). */
  openSetting: (id: string) => void;
  /** The setting to scroll to and highlight, until it has been shown. */
  settingFocus: string | null;
  clearSettingFocus: () => void;
  /** A message from the host for the top of Settings ("You cancelled on Discord's screen"). */
  settingsNotice: string | null;
  /** Gone for good once dismissed (it doesn't come back on the next visit to Settings). */
  dismissSettingsNotice: () => void;
}

export type Density = "comfortable" | "compact";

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

/** Several accounts signed in at once: the switcher shows when the backend can hold them; All accounts and Open as need two. */
export function useAccounts(): { multi: boolean; accounts: SignedInAccount[]; many: boolean } {
  const { backend, accounts } = useDrive();
  const multi = backend.capabilities.multiAccount && !!backend.switchAccount;
  const list = accounts ?? [];
  return { multi, accounts: list, many: multi && list.length > 1 && !!backend.allAccounts };
}

/** Every signed-in account's drives, Recent and Starred (null key: one account, nothing to load). */
export function useAllAccounts() {
  const { store, backend } = useDrive();
  const { many } = useAccounts();
  return useResource<AllAccountsListing>(store, many ? "all-accounts" : null, () =>
    backend.allAccounts ? backend.allAccounts() : Promise.reject(new DriveError("Only one account is signed in"))
  );
}

export function useListing(place: Place | null) {
  const { store, backend } = useDrive();
  return useResource<Listing>(store, place ? placeKey(place) : null, () => backend.list(place as Place));
}

/** The type filter, for results filtered here (the server filters its own). */
function kindMatches(type: SearchRoute["type"], it: DriveItem): boolean {
  if (!type) return true;
  if (type === "folder") return it.kind === "folder";
  if (it.kind !== "file") return false;
  if (type === "file") return true;
  const m = it.mimeType;
  if (type === "video" || type === "audio" || type === "image") return m.startsWith(`${type}/`);
  if (type === "document") return m.startsWith("text/") || m === "application/pdf" || m.includes("officedocument");
  return /zip|rar|7z|tar|gzip/.test(m);
}

/**
 * Search results as a listing (folders, files), for the results view and its selection. Everywhere
 * or in a drive: the server's search. In a folder: that folder and the ones below it, read here, so
 * nothing is lost to the server's top-200 cut (a very big folder tree falls back to the server).
 */
export function useSearchListing(route: SearchRoute | null) {
  const { store, backend } = useDrive();
  const q = route?.q.trim() ?? "";
  const key = route && (q || route.type) ? `search:${route.type ?? ""}:${route.driveId ?? ""}:${(route.path ?? []).join("/")}:${q}` : null;
  return useResource<Listing>(store, key, async () => {
    const r = route as SearchRoute;
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const named = (name: string) => words.every((w) => name.toLowerCase().includes(w));
    if (r.driveId && r.path?.length) {
      const all = await backend.folders(r.driveId);
      const start = folderAt(indexFolders(all), r.path);
      if (!start) return { folders: [], files: [] };
      const below = all.filter((f) => f.path === start.path || f.path.startsWith(`${start.path}/`));
      if (below.length <= 60) {
        const lists = await Promise.all(below.map((f) => backend.list({ view: "folder", driveId: r.driveId as string, folderId: f.id })));
        return {
          folders: below.filter((f) => f.id !== start.id && named(f.name) && kindMatches(r.type, f)),
          files: lists.flatMap((l) => l.files).filter((f) => named(f.name) && kindMatches(r.type, f)),
        };
      }
    }
    const hits = await backend.search({ q, type: r.type, driveId: r.driveId, limit: 200 });
    const under = (r.path ?? []).join("/");
    const inScope = (it: DriveItem) => {
      if (!under) return true;
      const at = it.kind === "folder" ? it.path : it.folderPath;
      return at === under ? it.kind !== "folder" : at.startsWith(`${under}/`) || at === under;
    };
    const items = hits.map((h) => h.item).filter(inScope);
    return {
      folders: items.filter((i): i is DriveFolder => i.kind === "folder"),
      files: items.filter((i): i is DriveFile => i.kind === "file"),
    };
  });
}
