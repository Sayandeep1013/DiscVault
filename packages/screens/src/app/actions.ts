"use client";
import { type ActionResult, type Drive, DriveError, type DriveItem, type FolderRef, refOf } from "@discvault/drive";
import { formatSize, plural, useToast } from "@discvault/ui";
import { useMemo } from "react";
import { describe } from "../lib/items";
import type { UploadEntry } from "../lib/pick";
import { useDrive } from "./context";
import type { Route } from "./routes";

const message = (err: unknown): string =>
  err instanceof DriveError || err instanceof Error ? err.message : "Something went wrong. Try again.";

/** "3 folders with 12 files inside, and 2 files": what emptying Trash deletes, folders' contents included. */
export function trashCount(items: readonly DriveItem[]): string {
  const folders = items.filter((i) => i.kind === "folder");
  const files = items.length - folders.length;
  const inside = folders.reduce((n, f) => n + (f.kind === "folder" ? (f.stats?.files ?? 0) : 0), 0);
  if (!folders.length) return plural(files, "file");
  const head = inside ? `${plural(folders.length, "folder")} with ${plural(inside, "file")} inside` : plural(folders.length, "folder");
  return files ? `${head}, and ${plural(files, "file")}` : head;
}

/** Every action the screens offer, with its toast. Dialogs call these too. */
export function useActions() {
  const ctx = useDrive();
  const toast = useToast();
  const { backend, refresh, nav } = ctx;

  return useMemo(() => {
    const warnRefused = (r: ActionResult, verb: string) => {
      if (!r.refused.length) return;
      const first = r.refused[0]?.error ?? "Not allowed";
      toast.show({
        tone: "warn",
        icon: "warn",
        message:
          r.refused.length === 1 ? `Couldn't ${verb} 1 item: ${first}` : `Couldn't ${verb} ${r.refused.length} items. ${first}`,
        duration: 8000,
      });
    };
    const fail = (err: unknown) => toast.show({ tone: "warn", icon: "warn", message: message(err), duration: 8000 });

    const routeOf = (it: DriveItem): Route => {
      if (it.kind === "folder") return { view: "drive", driveId: it.driveId, path: it.path.split("/").filter(Boolean) };
      return { view: "drive", driveId: it.driveId, path: it.folderPath.split("/").filter(Boolean), select: it.id };
    };

    const a = {
      routeOf,
      open(it: DriveItem) {
        if (it.kind === "folder") nav.go(routeOf(it));
        else void a.download([it]);
      },
      async download(items: DriveItem[]) {
        if (!items.length) return;
        // The website saves one folder at a time, through the browser (FolderDownloadDialog).
        const only = items.length === 1 ? items[0] : undefined;
        if (only?.kind === "folder" && !backend.capabilities.folderDownload) {
          ctx.openDialog({ kind: "folderDownload", folder: only });
          return;
        }
        try {
          await backend.download(items.map(refOf));
          toast.show({
            icon: "download",
            message: items.length === 1 ? `Downloading ${items[0]?.name}` : `Downloading ${plural(items.length, "file")}`,
          });
          refresh();
        } catch (err) {
          fail(err);
        }
      },
      async rename(item: DriveItem, name: string): Promise<string | null> {
        try {
          await backend.rename(refOf(item), name);
          refresh(item.driveId);
          toast.show({ icon: "check", tone: "ok", message: `Renamed to “${name}”` });
          return null;
        } catch (err) {
          return message(err);
        }
      },
      async move(items: DriveItem[], to: FolderRef, toName: string) {
        try {
          const r = await backend.move(items.map(refOf), to);
          refresh(to.driveId);
          if (r.done) toast.show({ icon: "move", message: `Moved ${describe(items)} to ${toName}` });
          warnRefused(r, "move");
        } catch (err) {
          fail(err);
        }
      },
      async star(items: DriveItem[], on: boolean) {
        try {
          const r = await backend.star(items.map(refOf), on);
          refresh();
          if (r.done) toast.show({ icon: on ? "starFill" : "star", message: on ? `Starred ${describe(items)}` : `Removed ${describe(items)} from Starred` });
          warnRefused(r, on ? "star" : "unstar");
        } catch (err) {
          fail(err);
        }
      },
      async trash(items: DriveItem[]) {
        if (!items.length) return;
        try {
          const r = await backend.trash(items.map(refOf));
          refresh();
          if (r.done) {
            const gone = items.filter((i) => !r.refused.some((x) => x.id === i.id));
            toast.show({
              icon: "trash",
              message: `Moved ${describe(gone)} to Trash`,
              action: {
                label: "Undo",
                onClick: () => {
                  void backend
                    .restore(gone.map(refOf))
                    .then((u) => {
                      refresh();
                      warnRefused(u, "put back");
                    })
                    .catch((err: unknown) => {
                      refresh();
                      toast.show({ tone: "warn", icon: "warn", message: `Couldn't undo, so it's still in Trash. ${message(err)}`, duration: 8000 });
                    });
                },
              },
            });
          }
          warnRefused(r, "delete");
        } catch (err) {
          fail(err);
        }
      },
      async restore(items: DriveItem[]) {
        try {
          const r = await backend.restore(items.map(refOf));
          refresh();
          if (r.done) toast.show({ icon: "restore", tone: "ok", message: `Restored ${describe(items)}` });
          warnRefused(r, "restore");
        } catch (err) {
          fail(err);
        }
      },
      deleteForever(items: DriveItem[]) {
        ctx.openDialog({
          kind: "confirm",
          title: `Delete ${describe(items)} forever?`,
          body: "Their pieces leave Discord now. This can't be undone.",
          confirm: "Delete forever",
          danger: true,
          onConfirm: async () => {
            try {
              const r = await backend.deleteForever(items.map(refOf));
              refresh();
              if (r.done) toast.show({ icon: "trash", message: `Deleted ${describe(items)} forever` });
              warnRefused(r, "delete");
            } catch (err) {
              fail(err);
            }
          },
        });
      },
      /** `items`: Trash's rows. Folders count with what's inside them. */
      emptyTrash(items: DriveItem[]) {
        ctx.openDialog({
          kind: "confirm",
          title: "Empty Trash?",
          body: `${trashCount(items)} will be deleted for good, and their pieces leave Discord. This can't be undone.`,
          confirm: "Empty Trash",
          danger: true,
          onConfirm: async () => {
            try {
              const r = await backend.emptyTrash();
              refresh();
              toast.show({ icon: "trash", message: "Trash is empty" });
              warnRefused(r, "delete");
            } catch (err) {
              fail(err);
            }
          },
        });
      },
      /** Signs out on the server, and forgets this person's saved lists here even if that fails. */
      async signOut() {
        let failed: unknown = null;
        try {
          await backend.signOut();
        } catch (err) {
          failed = err;
        }
        ctx.store.clear();
        if (failed) {
          toast.show({
            tone: "warn",
            icon: "warn",
            message: `Couldn't reach DiscVault to sign out, so try again to end the session. This browser has forgotten your files. ${message(failed)}`,
            duration: 10000,
          });
          return false;
        }
        const to = ctx.links.signedOutFor ? ctx.links.signedOutFor(nav.href(nav.route)) : backend.signInUrl();
        if (to && typeof window !== "undefined") window.location.assign(to);
        return true;
      },
      /** Acts as another signed-in account, then opens `to` (default: its first drive). */
      async switchTo(id: string, to?: Route): Promise<boolean> {
        if (!backend.switchAccount) return false;
        const name = ctx.accounts?.find((a) => a.id === id)?.name;
        try {
          if (id !== ctx.me?.id) await backend.switchAccount(id);
          nav.go(to ?? { view: "drive", path: [] });
          if (id !== ctx.me?.id && name) toast.show({ icon: "user", message: `Using ${name}'s account` });
          return true;
        } catch (err) {
          fail(err);
          return false;
        }
      },
      /** "Open as…": the drive the way another of your accounts sees it, with a way back. */
      async openAs(driveId: string, account: string, to?: Route) {
        const me = ctx.me;
        if (!me || account === me.id) return;
        ctx.setOpenedAs({ from: me.id, fromName: me.name, as: account, driveId });
        if (!(await a.switchTo(account, to ?? { view: "drive", driveId, path: [] }))) ctx.setOpenedAs(null);
      },
      async addAccount() {
        if (!backend.addAccount) return;
        try {
          const added = await backend.addAccount();
          if (!added) return;
          nav.go({ view: "drive", path: [] });
          toast.show({ icon: "userPlus", tone: "ok", message: `Signed in as ${added.name}. Switch accounts from the top of the sidebar.` });
        } catch (err) {
          fail(err);
        }
      },
      /** Signs out one of several accounts, after asking. The others stay signed in. */
      signOutAccount(id: string) {
        const who = ctx.accounts?.find((x) => x.id === id);
        if (!backend.signOutAccount || !who) return;
        ctx.openDialog({
          kind: "confirm",
          title: `Sign out of ${who.name}?`,
          body: "DiscVault forgets this account on this computer. Its files stay in Discord, and you can sign in again any time.",
          confirm: "Sign out",
          onConfirm: async () => {
            try {
              await backend.signOutAccount?.(id);
              if (who.active) nav.go({ view: "drive", path: [] });
              toast.show({ icon: "logout", message: `Signed out of ${who.name}` });
            } catch (err) {
              fail(err);
            }
          },
        });
      },
      async copyLink(it: DriveItem) {
        const url = ctx.absolute(nav.href(routeOf(it)));
        try {
          await navigator.clipboard.writeText(url);
          toast.show({ icon: "link", message: "Link copied. People in this drive can open it." });
        } catch {
          // A toast can't be selected and goes away: give the link a field to copy it from.
          ctx.openDialog({ kind: "copy", title: `Copy the link to “${it.name}”`, url });
        }
      },
      async createFolder(at: FolderRef, name: string): Promise<string | null> {
        try {
          const f = await backend.createFolder(at, name);
          refresh(at.driveId);
          toast.show({ icon: "folderPlus", message: `Made “${f.name}”` });
          return null;
        } catch (err) {
          return message(err);
        }
      },
      /** Files into a folder (no tree): straight up, no confirmation. */
      async uploadFiles(to: FolderRef, folderPath: string, entries: UploadEntry[], drive: Drive | undefined) {
        if (!entries.length) return;
        if (drive && !drive.canUpload) {
          fail(new DriveError(`You can download from ${drive.name}, but not upload: you have no channel there.`));
          return;
        }
        // Files over the website's limit would only fail later: say so before anything starts.
        const limit = drive?.uploadLimitBytes ?? null;
        const over = limit ? entries.filter((e) => e.size > limit) : [];
        if (limit && over.length) {
          const fine = entries.filter((e) => e.size <= limit);
          const what =
            over.length === 1
              ? `“${over[0]?.path.split("/").pop()}” is over ${formatSize(limit)}`
              : `${over.length} files are over ${formatSize(limit)}`;
          if (!fine.length) {
            fail(new DriveError(`${what}, so ${over.length === 1 ? "it" : "they"} can only go up from the desktop app.`));
            return;
          }
          ctx.openDialog({
            kind: "confirm",
            title: `Upload the other ${plural(fine.length, "file")}?`,
            body: `${what} and can only go up from the desktop app. The rest can go up now.`,
            confirm: `Upload ${plural(fine.length, "file")}`,
            onConfirm: () => a.uploadFiles(to, folderPath, fine, drive),
          });
          return;
        }
        try {
          await backend.upload(
            to,
            entries.map((e) => ({ name: e.path.split("/").pop() ?? e.path, size: e.size, folder: folderPath, source: e.source }))
          );
          ctx.setPanel("transfers");
          toast.show({ icon: "upload", message: entries.length === 1 ? `Uploading ${entries[0]?.path}` : `Uploading ${plural(entries.length, "file")}` });
        } catch (err) {
          fail(err);
        }
      },
      /** A folder tree, after the confirmation: announce it, then upload each file into its folder. */
      async uploadTree(to: FolderRef, entries: UploadEntry[], folders: string[], skipExisting: boolean) {
        try {
          const plan = await backend.planUpload({ to, files: entries.map((e) => ({ path: e.path, size: e.size })), folders });
          refresh(to.driveId);
          const byPath = new Map(entries.map((e) => [e.path.toLowerCase(), e]));
          const items = plan.files
            .filter((f) => !(skipExisting && f.existing && f.existing.size === f.size))
            .map((f) => {
              const e = byPath.get(f.path.toLowerCase());
              return e ? { name: f.name, size: f.size, folder: f.folder, source: e.source } : null;
            })
            .filter((x): x is NonNullable<typeof x> => !!x);
          const skipped = plan.files.length - items.length;
          if (items.length) await backend.upload(to, items);
          ctx.setPanel("transfers");
          const root = entries[0]?.path.split("/")[0] ?? "the folder";
          toast.show({
            icon: "upload",
            message: `${root} is uploading: ${plural(items.length, "file")}${skipped ? `, ${formatSkipped(skipped)}` : ""}`,
          });
        } catch (err) {
          fail(err);
        }
      },
    };
    return a;
  }, [backend, refresh, nav, toast, ctx]);
}

const formatSkipped = (n: number) => `${n} already there`;

export type Actions = ReturnType<typeof useActions>;
