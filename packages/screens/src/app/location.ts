"use client";
import { ancestry, type Drive, type DriveError, type DriveFolder, type FolderIndex, folderAt, type FolderRef, indexFolders, type Place } from "@discvault/drive";
import { useMemo } from "react";
import { useDrive, useFolders } from "./context";
import type { Route } from "./routes";

export interface Loc {
  route: Route;
  /** The drive on screen (drive routes). */
  drive?: Drive;
  /** The folder on screen; null at the top of the drive. */
  folder: DriveFolder | null;
  /** From the top down to the folder. */
  crumbs: DriveFolder[];
  index?: FolderIndex;
  /** Where uploads and new folders go. */
  here?: FolderRef;
  /** What to list. */
  place: Place | null;
  status: "ok" | "loading" | "error" | "no-drive" | "no-folder" | "no-drives";
  /** What failed to load, when status is "error". */
  error?: DriveError;
  /** Try that load again. */
  retry?: () => void;
}

/** Picks the drive for /drive (no id): the last one opened, else your first own drive, else any. */
export function defaultDrive(drives: Drive[], last: string | null): Drive | undefined {
  return drives.find((d) => d.id === last) ?? drives.find((d) => d.role === "owner" && d.id !== "other") ?? drives[0];
}

export function useLoc(route: Route, lastDrive: string | null): Loc {
  const { drives, drivesError, reloadDrives } = useDrive();
  const driveId =
    route.view === "drive" ? (route.driveId ?? (drives ? defaultDrive(drives, lastDrive)?.id : undefined)) : undefined;
  const drive = drives?.find((d) => d.id === driveId);
  const path = route.view === "drive" ? route.path : [];
  const folders = useFolders(drive && path.length ? drive.id : drive ? drive.id : null);
  return useMemo((): Loc => {
    if (route.view !== "drive") {
      // Search results aren't a place: they come from the search (useSearchListing).
      const place: Place | null =
        route.view === "shared" || route.view === "search" || route.view === "all" || route.view === "settings" ? null : route.view === "trash" ? { view: "trash" } : { view: route.view };
      return { route, folder: null, crumbs: [], place, status: "ok" };
    }
    if (!drives) {
      return drivesError
        ? { route, folder: null, crumbs: [], place: null, status: "error", error: drivesError, retry: reloadDrives }
        : { route, folder: null, crumbs: [], place: null, status: "loading" };
    }
    if (!drives.length) return { route, folder: null, crumbs: [], place: null, status: "no-drives" };
    if (!drive) return { route, folder: null, crumbs: [], place: null, status: "no-drive" };
    const here = { driveId: drive.id, folderId: null as string | null };
    if (!path.length) {
      const index = folders.data ? indexFolders(folders.data) : undefined;
      return { route, drive, folder: null, crumbs: [], index, here, place: { view: "folder", driveId: drive.id, folderId: null }, status: "ok" };
    }
    if (!folders.data) {
      if (!folders.error) return { route, drive, folder: null, crumbs: [], place: null, status: "loading" };
      // A 404 means the drive has no such folder; anything else is a failed load worth retrying.
      return folders.error.status === 404
        ? { route, drive, folder: null, crumbs: [], place: null, status: "no-folder" }
        : { route, drive, folder: null, crumbs: [], place: null, status: "error", error: folders.error, retry: folders.reload };
    }
    const index = indexFolders(folders.data);
    const folder = folderAt(index, path);
    if (!folder) return { route, drive, folder: null, crumbs: [], index, place: null, status: "no-folder" };
    return {
      route,
      drive,
      folder,
      crumbs: ancestry(index, folder.id),
      index,
      here: { driveId: drive.id, folderId: folder.id },
      place: { view: "folder", driveId: drive.id, folderId: folder.id },
      status: "ok",
    };
    // biome-ignore lint/correctness/useExhaustiveDependencies: path is compared by value through the route
  }, [route, drives, drivesError, reloadDrives, drive, folders.data, folders.error, folders.reload, path.join("/")]);
}
