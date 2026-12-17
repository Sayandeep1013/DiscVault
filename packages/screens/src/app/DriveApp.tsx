"use client";
import type { Account, ConnectionState, Drive, DriveBackend, DriveItem, SignedInAccount, Transfer } from "@discvault/drive";
import { Avatar, Button, cx, DvRoot, EmptyState, formatSize, type SortState, type Theme, ToastProvider, useHotkey, useToast } from "@discvault/ui";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog, CopyDialog, JoinDialog, KeysDialog, NewFolderDialog, RenameDialog } from "../dialogs/Simple";
import { MoveDialog } from "../dialogs/MoveDialog";
import { type Command, SearchPalette } from "../dialogs/SearchPalette";
import { InviteDialog, MembersDialog } from "../dialogs/Sharing";
import { UploadDialog } from "../dialogs/UploadDialog";
import { FolderDownloadDialog } from "../dialogs/FolderDownload";
import { itemsByKey } from "../lib/items";
import { browserPickers, nativeDropTargets, type Pickers } from "../lib/pick";
import { LoadFailed } from "../parts/LoadFailed";
import { DetailsPanel, TransfersPanel } from "../parts/Panels";
import { Rail } from "../shell/Rail";
import { TopBar } from "../shell/TopBar";
import { FolderView } from "../views/FolderView";
import { AllAccountsView } from "../views/AllAccountsView";
import { useSettingsEnv } from "../settings/data";
import { SETTINGS, sectionTitle, visibleSettings } from "../settings/registry";
import { SettingsView } from "../settings/SettingsView";
import { PlaceView, SharedView } from "../views/PlaceView";
import { SearchView } from "../views/SearchView";
import { Welcome } from "../views/Welcome";
import { useActions } from "./actions";
import {
  DriveContext,
  type Density,
  type DriveContextValue,
  type DialogState,
  type HostLinks,
  type OpenedAs,
  type Panel,
  useAccounts,
  useAllAccounts,
  useDrive,
  useListing,
  useSearchListing,
  type ViewMode,
} from "./context";
import { isSingleKey, useKeys } from "./keys";
import { defaultDrive, useLoc } from "./location";
import { type DriveNav, hrefOf, type Route } from "./routes";
import { DriveStore, LAST_DRIVE_KEY, type StorageLike, useResource } from "./store";

/**
 * Something the host asks the drive to do now, once per `id` (a new id acts again):
 * - "transfers": open the Transfers panel (desktop: the "uploads were interrupted" note);
 * - "join": the Join dialog with this invite code, already looked up (a `discvault://join/<code>` link);
 * - "open": go to this route (a `discvault://drive/<id>/<folder>?file=<id>` link).
 */
export type HostRequest =
  | { id: number; kind: "transfers" }
  | { id: number; kind: "join"; code: string }
  | { id: number; kind: "open"; route: Route };

/** Opening state for the gallery and tests: what's selected, which dialog or panel is open. */
export interface Scene {
  selected?: string[];
  dialog?: DialogState;
  panel?: Panel;
  view?: ViewMode;
}

export interface DriveAppProps {
  backend: DriveBackend;
  nav: DriveNav;
  links?: HostLinks;
  pickers?: Pickers;
  /** Where lists are cached between visits. Default: localStorage in a browser; null turns it off. */
  storage?: StorageLike | null;
  /** The theme before the person picks one (it's remembered after). */
  theme?: Theme;
  scene?: Scene;
  /** The clock behind "gone in 28 days" and the date columns. Default: the real one. */
  now?: () => Date;
  /** A message for the top of Settings, from the host ("You cancelled on Discord's screen"). */
  settingsNotice?: string | null;
  /** What the host asks for now (a link from outside, a note's button); see HostRequest. */
  request?: HostRequest | null;
  className?: string;
}

const realNow = () => new Date();

const STORE_KEYS = {
  theme: "dv-theme",
  view: "dv-view",
  lastDrive: LAST_DRIVE_KEY,
  panel: "dv-panel",
  sort: "dv-sort",
  singleKeys: "dv-single-keys",
  density: "dv-density",
  motion: "dv-reduce-motion",
};

function readSorts(storage: StorageLike | null): Record<string, SortState> {
  try {
    const raw = JSON.parse(storage?.getItem(STORE_KEYS.sort) ?? "{}") as Record<string, SortState>;
    const ok = (s: SortState) => ["name", "pieces", "size", "modified"].includes(s?.key) && (s.dir === "asc" || s.dir === "desc");
    return Object.fromEntries(Object.entries(raw).filter(([, s]) => ok(s)));
  } catch {
    return {};
  }
}

/** Appearance choices that apply to the whole app (DvRoot), remembered here. */
interface Look {
  theme: Theme;
  setTheme: (t: Theme) => void;
  density: Density;
  setDensity: (d: Density) => void;
  reduceMotion: boolean;
  setReduceMotion: (on: boolean) => void;
}

function readPref<T extends string>(storage: StorageLike | null, key: string, ok: readonly T[], fallback: T): T {
  try {
    const v = storage?.getItem(key) as T | null;
    return v && ok.includes(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * The whole drive as one client component: rail, top bar, the folder or view on screen, the details
 * and transfers panel, and every dialog. Data comes only through `backend`; routes only through `nav`.
 */
export function DriveApp(props: DriveAppProps) {
  const storage = props.storage === undefined ? defaultStorage() : props.storage;
  const [theme, setThemeState] = useState<Theme>(() => readPref(storage, STORE_KEYS.theme, ["light", "dark", "system"], props.theme ?? "system"));
  const [density, setDensityState] = useState<Density>(() => readPref(storage, STORE_KEYS.density, ["comfortable", "compact"], "comfortable"));
  const [reduceMotion, setMotionState] = useState(() => readPref(storage, STORE_KEYS.motion, ["on", "off"], "off") === "on");
  const remember = useCallback(
    (key: string, value: string) => {
      try {
        storage?.setItem(key, value);
      } catch {
        /* ignore */
      }
    },
    [storage]
  );
  const look: Look = useMemo(
    () => ({
      theme,
      setTheme: (t: Theme) => {
        setThemeState(t);
        remember(STORE_KEYS.theme, t);
      },
      density,
      setDensity: (d: Density) => {
        setDensityState(d);
        remember(STORE_KEYS.density, d);
      },
      reduceMotion,
      setReduceMotion: (on: boolean) => {
        setMotionState(on);
        remember(STORE_KEYS.motion, on ? "on" : "off");
      },
    }),
    [theme, density, reduceMotion, remember]
  );
  return (
    <DvRoot theme={theme} density={density} reduceMotion={reduceMotion} className={cx("dv-app-root", props.className)}>
      <ToastProvider>
        <Shell {...props} storage={storage} look={look} />
      </ToastProvider>
    </DvRoot>
  );
}

function Shell({
  backend,
  nav,
  links = {},
  pickers = browserPickers,
  storage = null,
  scene,
  look,
  now = realNow,
  settingsNotice = null,
  request = null,
}: DriveAppProps & { look: Look; storage: StorageLike | null }) {
  const { theme, setTheme } = look;
  const [settingFocus, setSettingFocus] = useState<string | null>(null);
  const [notice, setNotice] = useState(settingsNotice);
  const [store] = useState(() => new DriveStore(storage));
  const [connection, setConnection] = useState<ConnectionState>(() => backend.connection());
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [view, setViewState] = useState<ViewMode>(() => scene?.view ?? readPref(storage, STORE_KEYS.view, ["list", "grid"], "list"));
  const [sorts, setSorts] = useState<Record<string, SortState>>(() => readSorts(storage));
  const setSort = useCallback(
    (kind: string, s: SortState) =>
      setSorts((all) => {
        const next = { ...all, [kind]: s };
        try {
          storage?.setItem(STORE_KEYS.sort, JSON.stringify(next));
        } catch {
          /* ignore */
        }
        return next;
      }),
    [storage]
  );
  const [singleKeys, setSingleKeysState] = useState(() => readPref(storage, STORE_KEYS.singleKeys, ["on", "off"], "on") === "on");
  const setSingleKeys = useCallback(
    (on: boolean) => {
      setSingleKeysState(on);
      try {
        storage?.setItem(STORE_KEYS.singleKeys, on ? "on" : "off");
      } catch {
        /* ignore */
      }
    },
    [storage]
  );
  const [panel, setPanel] = useState<Panel>(() => scene?.panel ?? null);
  const [dialog, setDialog] = useState<DialogState | null>(() => scene?.dialog ?? null);
  const [drawer, setDrawer] = useState(false);
  const [openedAs, setOpenedAsState] = useState<OpenedAs | null>(null);
  const openedAsRef = useRef<OpenedAs | null>(null);
  const setOpenedAs = useCallback((o: OpenedAs | null) => {
    openedAsRef.current = o;
    setOpenedAsState(o);
  }, []);
  const [lastDrive, setLastDrive] = useState<string | null>(() => {
    try {
      return storage?.getItem(STORE_KEYS.lastDrive) ?? null;
    } catch {
      return null;
    }
  });

  const setView = useCallback(
    (v: ViewMode) => {
      setViewState(v);
      try {
        storage?.setItem(STORE_KEYS.view, v);
      } catch {
        /* ignore */
      }
    },
    [storage]
  );

  // Push from the backend: transfers, changes, the connection.
  useEffect(
    () =>
      backend.subscribe((e) => {
        if (e.type === "transfer") {
          setTransfers((list) => {
            const i = list.findIndex((t) => t.id === e.transfer.id);
            if (i < 0) return [...list, e.transfer];
            const next = [...list];
            next[i] = e.transfer;
            return next;
          });
        } else if (e.type === "changed") {
          store.invalidate((k) => k !== "me" && !k.startsWith("members:") && !k.startsWith("invites:"));
        } else if (e.type === "connection") {
          setConnection(e.state);
          if (e.state === "connected") store.retryFailed();
        } else if (e.type === "update") {
          store.set("updates", () => e.status);
        } else if (e.type === "account") {
          // Someone else's drives now: drop every list and load again as them. "Open as" ends
          // unless this is the account it opened.
          if (openedAsRef.current && openedAsRef.current.as !== e.accountId) setOpenedAs(null);
          setLastDrive(null);
          store.reset();
        }
      }),
    [backend, store, setOpenedAs]
  );

  // Wake the server as soon as the app opens (Render's free tier sleeps). Saved lists stay on screen
  // meanwhile, under a small "Connecting…"; never a blocking spinner.
  useEffect(() => {
    let live = true;
    const started = Date.now();
    const loop = async () => {
      while (live) {
        const ok = await backend.ping(8000);
        if (!live) return;
        if (ok) {
          setConnection("connected");
          store.retryFailed();
          return;
        }
        setConnection(Date.now() - started > 90_000 ? "offline" : "connecting");
        await new Promise((r) => setTimeout(r, 3000));
      }
    };
    void loop();
    return () => {
      live = false;
    };
  }, [backend, store]);

  const me = useResource<Account | null>(store, "me", () => backend.me());
  // Only a backend that holds several accounts has a list worth loading (the web has the one in `me`).
  const accounts = useResource<SignedInAccount[]>(
    store,
    me.data && backend.capabilities.multiAccount && backend.accounts ? "accounts" : null,
    () => backend.accounts?.() ?? Promise.resolve([])
  );
  const drivesRes = useResource<Drive[]>(store, "drives", () => backend.drives());
  const drives = drivesRes.data;
  // Someone else signed in (the store has dropped the other person's saved lists): forget their last drive too.
  const meId = me.data === undefined ? undefined : (me.data?.id ?? null);
  const seenMe = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (meId === undefined || me.stale) return;
    if (seenMe.current !== undefined && seenMe.current !== meId) setLastDrive(null);
    seenMe.current = meId;
  }, [meId, me.stale]);

  const refresh = useCallback(
    (_driveId?: string) => store.invalidate((k) => k !== "me" && !k.startsWith("members:") && !k.startsWith("invites:")),
    [store]
  );
  const site = links.site?.replace(/\/+$/, "");
  const absolute = useCallback(
    (href: string) => {
      if (!href.startsWith("/")) return href;
      if (site) return `${site}${href}`;
      return typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
    },
    [site]
  );

  // The host's request, once per id: a link from outside the app, or a note's button.
  const doneRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!request || doneRequest.current === request.id) return;
    doneRequest.current = request.id;
    if (request.kind === "transfers") setPanel("transfers");
    else if (request.kind === "join") setDialog({ kind: "join", code: request.code });
    else nav.go(request.route);
  }, [request, nav]);

  const route = nav.route;
  const ctx: DriveContextValue = {
    backend,
    store,
    nav,
    links,
    pickers,
    me: me.data,
    accounts: accounts.data,
    drives,
    drivesError: drivesRes.data ? undefined : drivesRes.error,
    reloadDrives: drivesRes.reload,
    connection,
    theme,
    setTheme,
    view,
    setView,
    sorts,
    setSort,
    singleKeys,
    setSingleKeys,
    panel,
    setPanel,
    dialog,
    openDialog: setDialog,
    closeDialog: () => setDialog(null),
    transfers,
    refresh,
    absolute,
    now,
    openedAs,
    setOpenedAs,
    density: look.density,
    setDensity: look.setDensity,
    reduceMotion: look.reduceMotion,
    setReduceMotion: look.setReduceMotion,
    openSetting: (id: string) => {
      const def = SETTINGS.find((x) => x.id === id);
      setSettingFocus(id);
      nav.go({ view: "settings", section: def?.section });
    },
    settingFocus,
    clearSettingFocus: () => setSettingFocus(null),
    settingsNotice: notice,
    dismissSettingsNotice: () => setNotice(null),
  };

  return (
    <DriveContext.Provider value={ctx}>
      <Screen
        route={route}
        lastDrive={lastDrive}
        setLastDrive={(id) => {
          setLastDrive(id);
          try {
            storage?.setItem(STORE_KEYS.lastDrive, id);
          } catch {
            /* ignore */
          }
        }}
        drivesFresh={!!drives && !drivesRes.stale}
        meLoading={me.loading}
        meUnreachable={!!me.error?.unreachable}
        drawer={drawer}
        setDrawer={setDrawer}
        scene={scene}
        setTransfers={setTransfers}
      />
    </DriveContext.Provider>
  );
}

function Screen({
  route,
  lastDrive,
  setLastDrive,
  drivesFresh,
  meLoading,
  meUnreachable,
  drawer,
  setDrawer,
  scene,
  setTransfers,
}: {
  route: Route;
  lastDrive: string | null;
  setLastDrive: (id: string) => void;
  /** The drives list came from the server, not from the saved cache. */
  drivesFresh: boolean;
  meLoading: boolean;
  meUnreachable: boolean;
  drawer: boolean;
  setDrawer: (o: boolean) => void;
  scene?: Scene;
  setTransfers: (fn: (t: Transfer[]) => Transfer[]) => void;
}) {
  const ctx = useDrive();
  const { nav, me, drives, panel, setPanel, dialog, openDialog, closeDialog, pickers, transfers, backend, theme, setTheme, view, setView, links } = ctx;
  const actions = useActions();
  const { multi, accounts, many } = useAccounts();
  const all = useAllAccounts();
  const settingsEnv = useSettingsEnv();
  // Every setting this backend has, by its label (Ctrl+K opens it and highlights it).
  const settingCommands = useMemo(
    (): Command[] =>
      visibleSettings(settingsEnv).map((d) => ({
        id: `set-${d.id}`,
        label: d.label,
        icon: "settings",
        hint: sectionTitle(d.section),
        words: `${d.words ?? ""} setting`,
        searchOnly: true,
        run: () => ctx.openSetting(d.id),
      })),
    // biome-ignore lint/correctness/useExhaustiveDependencies: openSetting only closes over nav
    [settingsEnv, nav]
  );
  const toast = useToast();
  // An Explorer drop where no folder is open (Starred, Trash…): say where to drop instead.
  const toastRef = useRef(toast);
  toastRef.current = toast;
  useEffect(() => {
    if (!backend.onNativeDrop) return;
    return backend.onNativeDrop((e) => {
      if (e.type !== "drop" || !e.paths.length || (nativeDropTargets.get(backend) ?? 0) > 0) return;
      toastRef.current.show({ icon: "upload", message: "To upload, open a drive or a folder, then drop the files on it." });
    });
  }, [backend]);
  const loc = useLoc(route, lastDrive);
  const placeListing = useListing(loc.place);
  const searchListing = useSearchListing(route.view === "search" ? route : null);
  const listing = route.view === "search" ? searchListing : placeListing;
  const trash = useListing(me ? { view: "trash" } : null);

  // Selection belongs to the place on screen: it clears when you go somewhere else.
  const placeHref = hrefOf(route.view === "drive" ? { ...route, select: undefined } : route);
  const [selection, setSelection] = useState<{ at: string; keys: Set<string> }>(() => ({ at: placeHref, keys: new Set(scene?.selected ?? []) }));
  const selected = selection.at === placeHref ? selection.keys : EMPTY;
  const setSelected = useCallback((keys: Set<string>) => setSelection({ at: placeHref, keys }), [placeHref]);
  useEffect(() => setSelection((s) => (s.at === placeHref ? s : { at: placeHref, keys: new Set() })), [placeHref]);
  // Going somewhere (from the drawer's drive menu too) closes the phone drawer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on a new place only
  useEffect(() => setDrawer(false), [placeHref]);

  // A link with ?file= selects that file and opens its details once the folder is loaded.
  const pendingSelect = route.view === "drive" ? route.select : undefined;
  const selectDone = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingSelect || selectDone.current === pendingSelect || !listing.data) return;
    if (listing.data.files.some((f) => f.id === pendingSelect)) {
      selectDone.current = pendingSelect;
      setSelection({ at: placeHref, keys: new Set([`file:${pendingSelect}`]) });
      setPanel("details");
    }
  }, [pendingSelect, listing.data, placeHref, setPanel]);

  // /drive with no drive: settle on one, and remember the last one opened. Only on the server's list:
  // a saved one may be someone else's from before, and its drive may not be yours.
  useEffect(() => {
    if (!drivesFresh) return;
    if (route.view === "drive" && !route.driveId && loc.drive) nav.go({ view: "drive", driveId: loc.drive.id, path: [] }, { replace: true });
    if (route.view === "drive" && loc.drive && loc.drive.id !== lastDrive) setLastDrive(loc.drive.id);
  }, [route, loc.drive, nav, lastDrive, setLastDrive, drivesFresh]);

  const items: DriveItem[] = useMemo(() => (listing.data ? [...listing.data.folders, ...listing.data.files] : []), [listing.data]);
  const byKey = useMemo(() => itemsByKey(items), [items]);
  const selItems = useMemo(() => [...selected].map((k) => byKey.get(k)).filter((x): x is DriveItem => !!x), [selected, byKey]);

  const here = loc.here;
  const folderPath = loc.folder?.path ?? "";
  const canUpload = !!loc.drive?.canUpload;
  const noUpload = () =>
    toast.show({
      tone: "warn",
      icon: "warn",
      message: loc.drive
        ? `You can download from ${loc.drive.name}. Uploading needs a channel of yours in its Discord server.`
        : "Open one of your drives first, then upload.",
    });
  const uploadFiles = async () => {
    if (!here || !canUpload) return noUpload();
    const entries = await pickers.files();
    if (entries?.length) await actions.uploadFiles(here, folderPath, entries, loc.drive);
  };
  const uploadFolder = async () => {
    if (!here || !canUpload) return noUpload();
    const entries = await pickers.folder();
    if (entries?.length) openDialog({ kind: "upload", to: here, entries, folders: [] });
  };
  const newFolder = () => {
    if (!here || !canUpload) return noUpload();
    openDialog({ kind: "newFolder", at: here });
  };

  const noDialog = !dialog;
  // The website's keys avoid the browser's own; the desktop keeps Explorer's (app/keys.ts). Keys
  // without Ctrl or Alt can be turned off in the shortcuts list.
  const keys = useKeys();
  const may = (k: string | undefined) => !!k && (ctx.singleKeys || !isSingleKey(k));
  useHotkey(keys.search, () => openDialog({ kind: "palette" }));
  useHotkey("/", () => openDialog({ kind: "palette" }), noDialog && ctx.singleKeys);
  useHotkey(keys.upload, () => void uploadFiles(), noDialog && may(keys.upload));
  useHotkey(keys.uploadFolder, () => void uploadFolder(), noDialog && may(keys.uploadFolder));
  useHotkey(keys.newFolder, newFolder, noDialog && may(keys.newFolder));
  // A single-key Details ("I") belongs to the list, which handles it while it has focus.
  useHotkey(isSingleKey(keys.details) ? undefined : keys.details, () => setPanel(panel === "details" ? null : "details"));
  useHotkey(keys.transfers, () => setPanel(panel === "transfers" ? null : "transfers"));
  useHotkey(keys.help, () => openDialog({ kind: "keys" }), noDialog);
  useHotkey("?", () => openDialog({ kind: "keys" }), noDialog && ctx.singleKeys);
  useHotkey("Ctrl+,", () => nav.go({ view: "settings" }), noDialog);

  // The phone drawer: closing it gives focus back to the menu button. A window widened past the
  // drawer's breakpoint closes it, so nothing stays inert behind a rail that isn't a drawer anymore.
  const menuBtn = useRef<HTMLButtonElement | null>(null);
  const closeDrawer = useCallback(() => setDrawer(false), [setDrawer]);
  const drawerWasOpen = useRef(false);
  useEffect(() => {
    if (drawer) {
      drawerWasOpen.current = true;
      return;
    }
    if (!drawerWasOpen.current) return;
    drawerWasOpen.current = false;
    // After the render that lifts `inert` from the page, or the focus call would be refused.
    const at = document.activeElement;
    if (!at || at === document.body || at.closest(".dv-app__rail")) menuBtn.current?.focus({ preventScroll: true });
  }, [drawer]);
  useEffect(() => {
    if (!drawer || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(max-width: 820px)");
    const onChange = () => {
      if (!mq.matches) setDrawer(false);
    };
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, [drawer, setDrawer]);

  // The mouse's back and forward buttons, where the drive keeps its own history (desktop).
  useEffect(() => {
    if (!nav.back || !nav.forward) return;
    const onUp = (e: MouseEvent) => {
      if (e.button === 3) nav.back?.();
      else if (e.button === 4) nav.forward?.();
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, [nav]);

  const commands = useMemo((): Command[] => {
    const list: Command[] = [
      { id: "upload", label: "Upload files", icon: "upload", keys: keys.upload, words: "add send put", run: () => void uploadFiles() },
      { id: "upload-folder", label: "Upload a folder", icon: "folderUp", keys: keys.uploadFolder, words: "tree directory series", run: () => void uploadFolder() },
      { id: "new-folder", label: "New folder", icon: "folderPlus", keys: keys.newFolder, words: "make create directory", run: newFolder },
      { id: "join", label: "Join a drive with a link", icon: "link", words: "invite accept friend shared", run: () => openDialog({ kind: "join" }) },
      { id: "keys", label: "Keyboard shortcuts", icon: "keyboard", keys: keys.help, words: "keys hotkeys help", run: () => openDialog({ kind: "keys" }) },
      { id: "transfers", label: "Show transfers", icon: "transfer", keys: keys.transfers, words: "uploads downloads progress queue", run: () => setPanel("transfers") },
      { id: "go-starred", label: "Starred", icon: "star", words: "favourites favorites", run: () => nav.go({ view: "starred" }) },
      { id: "go-recent", label: "Recent", icon: "clock", words: "opened downloaded history", run: () => nav.go({ view: "recent" }) },
      { id: "go-shared", label: "Shared with me", icon: "users", words: "friends drives", run: () => nav.go({ view: "shared" }) },
      { id: "go-trash", label: "Trash", icon: "trash", words: "deleted bin restore", run: () => nav.go({ view: "trash" }) },
      ...(drives ?? []).map(
        (d): Command => ({ id: `go-drive-${d.id}`, label: d.name, icon: "drive", hint: d.role === "owner" ? "Your drive" : "Shared with you", words: "drive server", run: () => nav.go({ view: "drive", driveId: d.id, path: [] }) })
      ),
      ...(loc.drive && loc.drive.id !== "other"
        ? loc.drive.role === "owner"
          ? [{ id: "invite", label: `Invite people to ${loc.drive.name}`, icon: "userPlus" as const, words: "share friends link", run: () => loc.drive && openDialog({ kind: "invite", driveId: loc.drive.id }) }]
          : []
        : []),
      ...(loc.drive && loc.drive.id !== "other"
        ? [{ id: "people", label: `People in ${loc.drive.name}`, icon: "users" as const, words: "members share remove leave", run: () => loc.drive && openDialog({ kind: "members", driveId: loc.drive.id }) }]
        : []),
      ...(loc.folder
        ? [{ id: "download-folder", label: "Download this folder", icon: "download" as const, hint: loc.folder.name, words: "save folder tree disk computer whole", run: () => loc.folder && void actions.download([loc.folder]) }]
        : []),
      { id: "set-theme-dark", label: "Dark theme", icon: "moon", words: "dark mode appearance night colours", hint: theme === "dark" ? "On" : "Appearance", run: () => setTheme("dark") },
      { id: "set-theme-light", label: "Light theme", icon: "sun", words: "light mode appearance day colours", hint: theme === "light" ? "On" : "Appearance", run: () => setTheme("light") },
      { id: "set-theme-system", label: "Theme: match the system", icon: "monitor", words: "system windows mac appearance auto", hint: theme === "system" ? "On" : "Appearance", run: () => setTheme("system") },
      { id: "set-view-list", label: "Show as a list", icon: "list", words: "view rows details layout", hint: view === "list" ? "On" : "View", run: () => setView("list") },
      { id: "set-view-grid", label: "Show as a grid", icon: "grid", words: "view tiles thumbnails layout", hint: view === "grid" ? "On" : "View", run: () => setView("grid") },
      { id: "set-details", label: panel === "details" ? "Hide details" : "Show details", icon: "details", keys: keys.details, words: "info panel pieces", run: () => setPanel(panel === "details" ? null : "details") },
      { id: "go-settings", label: "Settings", icon: "settings", keys: "Ctrl+,", words: "settings preferences options account", run: () => nav.go({ view: "settings" }) },
      ...settingCommands,
      ...(links.help ? [{ id: "help", label: "Help: how DiscVault works", icon: "info" as const, words: "help guide pieces faq how", run: () => window.location.assign(links.help as string) }] : []),
      ...(links.classic ? [{ id: "classic", label: "Open the classic site", icon: "external" as const, words: "old previous", run: () => window.location.assign(links.classic as string) }] : []),
      ...accountCommands(),
      {
        id: "signout",
        label: many ? "Sign out of all accounts" : "Sign out",
        icon: "logout",
        words: "log out leave account",
        run: () => void actions.signOut(),
      },
    ];
    return list;
    // biome-ignore lint/correctness/useExhaustiveDependencies: rebuilt when what it shows changes
  }, [drives, loc.drive, loc.folder, theme, view, panel, links, nav, backend, keys, accounts, me, all.data, settingCommands]);

  /** Switch to each other account, All accounts, Add another account, and Open this drive as… */
  function accountCommands(): Command[] {
    if (!multi) return [];
    const out: Command[] = [];
    for (const a of accounts) {
      if (a.active) continue;
      out.push({ id: `account-${a.id}`, label: `Switch to ${a.name}`, icon: "user", words: "account use change switch", hint: "Account", run: () => void actions.switchTo(a.id) });
    }
    if (many) out.push({ id: "go-all", label: "All accounts", icon: "users", words: "accounts every together merged", run: () => nav.go({ view: "all" }) });
    if (backend.addAccount) out.push({ id: "add-account", label: "Add another account", icon: "userPlus", words: "sign in login second account discord", run: () => void actions.addAccount() });
    const here = loc.drive && all.data?.drives.find((d) => d.id === loc.drive?.id);
    for (const id of here?.viaAccounts ?? []) {
      const who = accounts.find((a) => a.id === id);
      if (!who || who.active || !here) continue;
      out.push({ id: `open-as-${id}`, label: `Open ${here.name} as ${who.name}`, icon: "eye", words: "test sharing see view as account preview", run: () => void actions.openAs(here.id, id) });
    }
    return out;
  }

  // All accounts is for a backend that holds several: elsewhere (the website) /drive/all goes to your files.
  useEffect(() => {
    if (route.view === "all" && !multi) nav.go({ view: "drive", path: [] }, { replace: true });
  }, [route.view, multi, nav]);

  // Signed out, or signed in with nowhere to keep files: the first-run guide.
  // Settings stays open to anyone signed in: a new account comes back there from Pick the channel,
  // with what went wrong at the top.
  const needsWelcome =
    me === null || (me && route.view !== "settings" && !me.hasVault && !me.hasDrives && drives !== undefined && drives.length === 0);

  const dialogEl = (() => {
    if (!dialog) return null;
    switch (dialog.kind) {
      case "newFolder":
        return <NewFolderDialog at={dialog.at} where={loc.folder?.name ?? loc.drive?.name ?? "this drive"} onClose={closeDialog} />;
      case "rename":
        return <RenameDialog item={dialog.item} onClose={closeDialog} />;
      case "move":
        return <MoveDialog items={dialog.items} from={dialog.from} onClose={closeDialog} />;
      case "upload":
        return <UploadDialog to={dialog.to} entries={dialog.entries} folders={dialog.folders} onClose={closeDialog} />;
      case "palette":
        return <SearchPalette initial={dialog.query} commands={commands} onClose={closeDialog} />;
      case "members":
        return <MembersDialog driveId={dialog.driveId} onClose={closeDialog} />;
      case "invite":
        return <InviteDialog driveId={dialog.driveId} onClose={closeDialog} />;
      case "join":
        return <JoinDialog key={dialog.code ?? ""} code={dialog.code} onClose={closeDialog} />;
      case "keys":
        return <KeysDialog onClose={closeDialog} />;
      case "folderDownload":
        return <FolderDownloadDialog folder={dialog.folder} onClose={closeDialog} />;
      case "confirm":
        return <ConfirmDialog {...dialog} onClose={closeDialog} />;
      case "copy":
        return <CopyDialog title={dialog.title} url={dialog.url} onClose={closeDialog} />;
    }
  })();

  if (needsWelcome && !meLoading) {
    return (
      <>
        <Welcome me={me ?? null} />
        {dialogEl}
      </>
    );
  }

  // Only the keys that work here: no upload in Trash or on a download-only drive, no path outside a drive.
  const inDrive = route.view === "drive";
  const inTrash = route.view === "trash";
  const mine = selItems.every((i) => i.canEdit);
  const hints = (
    selItems.length
      ? inTrash
        ? ["Del delete forever", "Esc clear"]
        : [
            selItems.length === 1 && mine ? "F2 rename" : "",
            mine ? "Del to Trash" : "",
            "S star",
            selItems.length === 1 ? `${keys.copyLink} copy link` : "",
            "Esc clear",
          ]
      : [
          `${keys.search} search`,
          // A key turned off in the shortcuts list isn't offered here either.
          inDrive && canUpload && may(keys.upload) ? `${keys.upload} upload` : "",
          inDrive ? `${keys.editPath} type a location` : "",
          `${keys.help} all keys`,
        ]
  )
    .filter(Boolean)
    .join(" · ");

  let content: ReactNode;
  if (route.view === "settings") content = <SettingsView />;
  else if (route.view === "all") content = <AllAccountsView />;
  else if (route.view === "shared") content = <SharedView />;
  else if (route.view === "search") content = <SearchView route={route} selected={selected} onSelectionChange={setSelected} />;
  else if (route.view !== "drive") content = <PlaceView loc={loc} selected={selected} onSelectionChange={setSelected} />;
  else if (loc.status === "error") {
    content = (
      <div className="dv-app__content">
        <LoadFailed what={loc.drive ? `“${route.path[route.path.length - 1] ?? loc.drive.name}”` : "Your drives"} error={loc.error} onRetry={() => loc.retry?.()} />
      </div>
    );
  } else if (loc.status === "no-drive") {
    content = (
      <div className="dv-app__content">
        <EmptyState
          art="lock"
          title="You can't open this drive"
          actions={
            <Button variant="primary" onClick={() => nav.go({ view: "drive", path: [] })}>
              Go to My files
            </Button>
          }
        >
          You may have left it, or the link is for a drive you're not in. Ask its owner for an invite link.
        </EmptyState>
      </div>
    );
  } else if (loc.status === "no-folder") {
    const name = route.path[route.path.length - 1] ?? "";
    content = (
      <div className="dv-app__content">
        <EmptyState
          art="folder"
          title={`“${name}” isn't here`}
          actions={
            <>
              <Button variant="primary" onClick={() => loc.drive && nav.go({ view: "drive", driveId: loc.drive.id, path: [] })}>
                Go to {loc.drive?.name ?? "the drive"}
              </Button>
              <Button icon="search" onClick={() => openDialog({ kind: "palette", query: name })}>
                Search for it
              </Button>
            </>
          }
        >
          It may have been moved, renamed or deleted. Deleted folders wait in Trash for 30 days.
        </EmptyState>
      </div>
    );
  } else if (loc.status === "no-drives") {
    content = (
      <div className="dv-app__content">
        <EmptyState
          title="No drives yet"
          actions={
            <>
              {links.setup ? (
                <Button variant="primary" icon="hash" onClick={() => window.location.assign(links.setup as string)}>
                  Connect a channel
                </Button>
              ) : null}
              <Button icon="link" onClick={() => openDialog({ kind: "join" })}>
                Join with a link
              </Button>
            </>
          }
        >
          Connect a channel in a Discord server you own to keep your files there, or join a friend's drive with their invite link.
        </EmptyState>
      </div>
    );
  } else {
    content = (
      <FolderView
        loc={loc}
        selected={selected}
        onSelectionChange={setSelected}
        onUploadFiles={() => void uploadFiles()}
        onUploadFolder={() => void uploadFolder()}
        onNewFolder={newFolder}
      />
    );
  }

  // The rail keeps the same shape everywhere: in Recent, Starred, Shared and Trash it still shows
  // the drive you were last in (All files and its folders), with nothing marked as current.
  const railDrive = loc.drive ?? (drives ? defaultDrive(drives, lastDrive) : undefined);
  const trashCount = trash.data ? trash.data.files.length + trash.data.folders.length : undefined;
  const status = meUnreachable && !me ? "connecting" : null;

  return (
    <div className={cx("dv-app", panel && "has-panel")} data-status={status ?? undefined}>
      {/* The first stop for the keyboard: straight to the files, past the rail and the top bar. */}
      <a
        href="#dv-files"
        className="dv-skip"
        onClick={(e) => {
          e.preventDefault();
          const main = e.currentTarget.parentElement?.querySelector<HTMLElement>(".dv-app__main");
          const list = main?.querySelector<HTMLElement>('.dv-app__list [tabindex="0"]') ?? main?.querySelector<HTMLElement>("h1");
          if (list && !list.hasAttribute("tabindex")) list.tabIndex = -1;
          list?.focus();
        }}
      >
        Skip to files
      </a>
      <Rail drive={railDrive} folder={loc.folder} route={route} trashCount={trashCount} open={drawer} onNavigate={closeDrawer} onClose={closeDrawer} />
      {drawer ? <div className="dv-app__veil" aria-hidden="true" onClick={closeDrawer} /> : null}
      {/* While the phone drawer is open, the page behind it can't be reached (it's modal). */}
      <main className="dv-app__main" inert={drawer || undefined}>
        <TopBar onMenu={() => setDrawer(!drawer)} menuOpen={drawer} menuRef={menuBtn} />
        <OpenedAsBanner />
        {content}
        {route.view === "settings" ? null : <StatusLine count={items.length} selection={selItems} hints={hints} />}
      </main>
      {panel === "details" ? (
        <DetailsPanel loc={loc} selection={selItems} drives={drives} onClose={() => setPanel(null)} />
      ) : panel === "transfers" ? (
        <TransfersPanel
          transfers={transfers}
          onClose={() => setPanel(null)}
          onClear={() => setTransfers((list) => list.filter((t) => t.status !== "done" && t.status !== "cancelled"))}
        />
      ) : null}
      {dialogEl}
    </div>
  );
}

const EMPTY: ReadonlySet<string> = new Set();

/** While a drive is open as another of your accounts: whose eyes these are, and the way back. */
function OpenedAsBanner() {
  const { openedAs, me, accounts, drives, nav } = useDrive();
  const actions = useActions();
  if (!openedAs || !me || me.id !== openedAs.as) return null;
  const r = nav.route;
  const back = r.view === "drive" && r.driveId === openedAs.driveId ? r : { view: "drive" as const, driveId: openedAs.driveId, path: [] };
  const who = accounts?.find((a) => a.id === openedAs.as);
  const drive = drives?.find((d) => d.id === openedAs.driveId);
  return (
    <div className="dv-app__as" role="status">
      <Avatar name={me.name} src={who?.avatarUrl ?? me.avatarUrl ?? undefined} size={24} decorative />
      <span className="dv-app__as-t">
        You're seeing {drive ? <b>{drive.name}</b> : "this drive"} as <b>{me.name}</b>: only what {me.name} can open and change.
      </span>
      <Button size="s" icon="arrowLeft" onClick={() => void actions.switchTo(openedAs.from, back)}>
        Back to {openedAs.fromName}
      </Button>
    </div>
  );
}

/** Explorer's quiet status line: what's here, what's selected, the next useful keys. */
function StatusLine({ count, selection, hints }: { count: number; selection: DriveItem[]; hints: string }) {
  const size = selection.reduce((s, i) => s + (i.kind === "file" ? i.size : (i.stats?.bytes ?? 0)), 0);
  return (
    <div className="dv-app__statusline">
      <span>{count === 1 ? "1 item" : `${count.toLocaleString("en-GB")} items`}</span>
      {selection.length ? (
        <span>
          {selection.length} selected ({formatSize(size)})
        </span>
      ) : null}
      <span className="dv-app__grow" />
      {hints ? <span>{hints}</span> : null}
    </div>
  );
}
