"use client";
/**
 * @discvault/screens: DiscVault's drive screens, shared by the website (/drive) and the desktop app.
 * Client-only React on @discvault/ui; data only through a @discvault/drive DriveBackend.
 *
 *   import "@discvault/ui/styles.css";
 *   import "@discvault/screens/styles.css";
 *   <DriveApp backend={backend} nav={nav} />
 */
export { DriveApp, type DriveAppProps, type HostRequest, type Scene } from "./app/DriveApp";
export { useDrive, useDriveNav, type DialogState, type HostLinks, type Panel, type ViewMode } from "./app/context";
export {
  type DriveNav,
  hrefOf,
  type Route,
  routeFromSegments,
  sameRoute,
  segmentsFromPathname,
  segmentsOf,
  type SearchKind,
  type SearchRoute,
  type ViewName,
} from "./app/routes";
export { useMemoryNav } from "./app/useMemoryNav";
export { CACHE_PREFIX, clearDriveCache, DriveStore, LAST_DRIVE_KEY, type StorageLike } from "./app/store";
export {
  baseName,
  browserPickers,
  type DroppedTree,
  entriesFromDrop,
  entriesFromPaths,
  type Pickers,
  summarizeUpload,
  type TreeSummary,
  type UploadEntry,
} from "./lib/pick";
export { keyOf, refFromKey, toFileItem } from "./lib/items";
export { KEYS as KEYBOARD_SHORTCUTS } from "./dialogs/Simple";
