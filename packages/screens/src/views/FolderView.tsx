"use client";
import { type DriveItem, folderAt } from "@discvault/drive";
import { Avatar, Breadcrumbs, type BreadcrumbsHandle, Button, type Crumb, cx, EmptyState, formatCount, formatSize, Icon, IconButton, MenuButton, piecesOf, Skeleton, useToast, plural } from "@discvault/ui";
import { type DragEvent, useEffect, useMemo, useRef, useState } from "react";
import { useActions } from "../app/actions";
import { useAccounts, useAllAccounts, useDrive, useListing } from "../app/context";
import { useKeys } from "../app/keys";
import type { Loc } from "../app/location";
import type { Route } from "../app/routes";
import { totals, uploadRow } from "../lib/items";
import { type DroppedTree, entriesFromDrop, entriesFromPaths, NO_PATH_WALK, nativeDropTargets } from "../lib/pick";
import { ItemsView, ViewControls } from "../parts/ItemsView";

export { ViewControls };
import { LoadFailed } from "../parts/LoadFailed";

/** "4.24 GB" as the mockup sets it: the number in Bahnschrift, the unit quiet. */
export function SizeNum({ bytes }: { bytes: number }) {
  const [n, unit] = formatSize(bytes).split(" ");
  return (
    <span>
      <b className="dv-num">{n}</b> {unit}
    </span>
  );
}

export interface FolderViewProps {
  loc: Loc;
  selected: ReadonlySet<string>;
  onSelectionChange: (s: Set<string>) => void;
  onUploadFiles: () => void;
  onUploadFolder: () => void;
  onNewFolder: () => void;
}

export function FolderView({ loc, selected, onSelectionChange, onUploadFiles, onUploadFolder, onNewFolder }: FolderViewProps) {
  const ctx = useDrive();
  const { nav, transfers, openDialog, drives } = ctx;
  const actions = useActions();
  const toast = useToast();
  const listing = useListing(loc.place);
  const [dropping, setDropping] = useState(false);
  const drive = loc.drive;
  const folderPath = loc.folder?.path ?? "";
  const title = loc.folder?.name ?? drive?.name ?? "";

  const items: DriveItem[] = useMemo(
    () => (listing.data ? [...listing.data.folders, ...listing.data.files] : []),
    [listing.data]
  );
  const ups = useMemo(
    () =>
      transfers.filter(
        (t) =>
          t.direction === "up" &&
          t.driveId === drive?.id &&
          (t.status === "running" || t.status === "queued" || t.status === "failed")
      ),
    [transfers, drive?.id]
  );
  // Files going up straight into this folder show as rows whose pieces fill in.
  const here = ups.filter((t) => t.folder.toLowerCase() === folderPath.toLowerCase() && !items.some((i) => i.kind === "file" && i.id === t.fileId));
  const below = ups.filter((t) => (folderPath === "" ? true : t.folder.toLowerCase().startsWith(`${folderPath.toLowerCase()}/`) || t.folder.toLowerCase() === folderPath.toLowerCase()));
  const sum = loc.folder?.stats ?? totals(items);
  const pendingPieces = below.reduce((s, t) => s + Math.max(0, (t.pieces || piecesOf(t.size)) - t.piecesDone), 0);
  const subfolders = items.filter((i) => i.kind === "folder").length;

  // The location is one row: the folders above as links, then this folder's name as the page title.
  // The drive's name shows once (as the title at its top, as the first crumb below that).
  const crumbs: Crumb[] = drive
    ? [{ id: "", label: drive.name, icon: "drive" }, ...loc.crumbs.map((f) => ({ id: f.id, label: f.name }))]
    : [];
  const above = crumbs.slice(0, -1);
  const crumbRoute = (id: string): Route | undefined => {
    if (!drive) return undefined;
    if (!id) return { view: "drive", driveId: drive.id, path: [] };
    const f = loc.index?.byId.get(id);
    return f ? { view: "drive", driveId: drive.id, path: f.path.split("/") } : undefined;
  };
  const goCrumb = (id: string) => {
    const r = crumbRoute(id);
    if (r) nav.go(r);
  };
  const keys = useKeys();
  const crumbsRef = useRef<BreadcrumbsHandle | null>(null);
  // Type a location ("Sayan's vault / The Series / Book 2", or just "The Series/Book 2").
  const submitPath = (text: string) => {
    const parts = text.split(/\s*[/\\>]\s*/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length || !drive) return;
    const named = (d: { name: string }) => d.name.toLowerCase() === parts[0]?.toLowerCase();
    // This drive's own name first, then its folders: "Movies/2024" stays here when this drive has a
    // "Movies" folder, even if a friend's drive is called "Movies".
    const rest = named(drive) ? parts.slice(1) : parts;
    if (!rest.length) return nav.go({ view: "drive", driveId: drive.id, path: [] });
    const f = loc.index ? folderAt(loc.index, rest) : undefined;
    if (f) return nav.go({ view: "drive", driveId: drive.id, path: f.path.split("/") });
    const other = rest === parts ? drives?.find((d) => d.id !== drive.id && named(d)) : undefined;
    if (other) return nav.go({ view: "drive", driveId: other.id, path: parts.slice(1) });
    toast.show({ icon: "warn", tone: "warn", message: `There's no folder “${rest.join(" / ")}” in ${drive.name}` });
  };

  const canUpload = !!drive?.canUpload;
  const noUpload = drive
    ? `You can download from ${drive.name}. Uploading needs a channel of yours in its Discord server.`
    : undefined;

  /** A drop, from the page (web) or from Explorer as paths (desktop): files upload, a folder asks first. */
  const dropped = async (read: () => Promise<DroppedTree>) => {
    setDropping(false);
    if (!loc.here || !drive) return;
    if (!canUpload) {
      toast.show({ icon: "warn", tone: "warn", message: noUpload ?? "" });
      return;
    }
    let tree: DroppedTree;
    try {
      tree = await read();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      toast.show({ icon: "warn", tone: "warn", message: why === NO_PATH_WALK ? why : `Couldn't read what was dropped. ${why}` });
      return;
    }
    const { entries, folders, hasFolders } = tree;
    if (!entries.length && !folders.length) return;
    if (hasFolders) openDialog({ kind: "upload", to: loc.here, entries, folders });
    else void actions.uploadFiles(loc.here, folderPath, entries, drive);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const dt = e.dataTransfer;
    void dropped(() => entriesFromDrop(dt));
  };

  // The desktop app: Explorer drags arrive from the backend as paths, not as page events.
  // The latest handler and pickers in refs: one subscription for the life of the view.
  const nativeDrop = useRef(dropped);
  nativeDrop.current = dropped;
  const pickersRef = useRef(ctx.pickers);
  pickersRef.current = ctx.pickers;
  const { backend } = ctx;
  useEffect(() => {
    if (!backend.onNativeDrop) return;
    nativeDropTargets.set(backend, (nativeDropTargets.get(backend) ?? 0) + 1);
    const off = backend.onNativeDrop((e) => {
      if (e.type === "enter" || e.type === "over") setDropping(true);
      else if (e.type === "leave") setDropping(false);
      else if (e.paths.length) void nativeDrop.current(() => entriesFromPaths(e.paths, pickersRef.current));
      else setDropping(false);
    });
    return () => {
      off();
      nativeDropTargets.set(backend, Math.max(0, (nativeDropTargets.get(backend) ?? 1) - 1));
    };
  }, [backend]);

  const failed = !!listing.error && !listing.data;
  const empty = failed ? (
    <LoadFailed what={`“${title}”`} error={listing.error} onRetry={listing.reload} />
  ) : drive ? (
    loc.folder ? (
      <EmptyState
        title="This folder is empty"
        actions={
          canUpload ? (
            <>
              <Button variant="primary" icon="upload" onClick={onUploadFiles}>
                Upload files
              </Button>
              <Button icon="folderPlus" onClick={onNewFolder}>
                New folder
              </Button>
            </>
          ) : undefined
        }
      >
        {canUpload
          ? "Drop files or a folder here, or upload them. Each file goes to Discord in 9 MB pieces."
          : `Nothing here yet. When someone adds files to “${loc.folder.name}”, they show up here.`}
      </EmptyState>
    ) : (
      <EmptyState
        title={drive.role === "owner" ? "Upload your first file" : `${drive.name} has no files yet`}
        actions={
          canUpload ? (
            <>
              <Button variant="primary" icon="upload" onClick={onUploadFiles} keys={keys.upload}>
                Upload files
              </Button>
              <Button icon="folderUp" onClick={onUploadFolder}>
                Upload a folder
              </Button>
              <Button icon="folderPlus" onClick={onNewFolder}>
                New folder
              </Button>
            </>
          ) : undefined
        }
      >
        {canUpload
          ? "Drop files or whole folders here. DiscVault cuts each file into 9 MB pieces and keeps them in your Discord server; downloads join them back and check every piece."
          : "When its owner or a member uploads something, it shows up here. You can download everything in it."}
      </EmptyState>
    )
  ) : null;

  return (
    <div
      className={cx("dv-app__content", dropping && "is-dropping")}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes("Files")) return;
        e.preventDefault();
        if (!dropping) setDropping(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDropping(false);
      }}
      onDrop={onDrop}
    >
      <header className="dv-app__head">
        <div className="dv-app__loc">
          {drive ? (
            <Breadcrumbs
              size="s"
              items={above}
              trail
              onNavigate={goCrumb}
              hrefFor={(id) => {
                const r = crumbRoute(id);
                return r ? nav.href(r) : undefined;
              }}
              editable
              editKeys={keys.editPath}
              handle={crumbsRef}
              editPath={crumbs.map((c) => c.label).join(" / ")}
              onSubmitPath={submitPath}
              maxVisible={4}
              className="dv-app__crumbs"
            />
          ) : (
            <Skeleton width={120} height={10} />
          )}
          <h1 className="dv-title dv-app__h1" title={title}>
            {title}
          </h1>
          {drive ? (
            <IconButton icon="rename" label="Type a location" keys={keys.editPath} size="s" className="dv-app__editpath" onClick={() => crumbsRef.current?.edit()} />
          ) : null}
        </div>
        <p className="dv-app__meta">
          {failed ? null : (!loc.place || listing.loading) && !loc.folder?.stats ? (
            <span className="dv-shimmer dv-loop">Reading the shelf</span>
          ) : (
            <>
              {/* One sentence, joined with commas; the numbers are mono, the words Geist. */}
              {sum.files ? (
                <span>
                  <b className="dv-num">{formatCount(sum.files)}</b> {sum.files === 1 ? "file" : "files"}, <SizeNum bytes={sum.bytes} />
                </span>
              ) : subfolders ? (
                <span>
                  <b className="dv-num">{formatCount(subfolders)}</b> {subfolders === 1 ? "folder" : "folders"}
                </span>
              ) : null}
              {below.length ? (
                <span className="dv-app__uploading">
                  <Icon name="upload" size={14} /> {plural(below.filter((t) => t.status !== "failed").length, "file")} still uploading,{" "}
                  {plural(pendingPieces, "piece")} to go
                </span>
              ) : null}
            </>
          )}
        </p>
      </header>
      <ItemsView
        commands={
          <>
            <MenuButton
              variant="primary"
              icon="plus"
              label="New"
              disabled={!canUpload}
              disabledReason={canUpload ? undefined : noUpload}
              items={[
                { id: "new", label: "New folder", icon: "folderPlus", keys: keys.newFolder, onSelect: onNewFolder },
                { type: "separator" },
                { id: "files", label: "Upload files", icon: "upload", keys: keys.upload, onSelect: onUploadFiles },
                { id: "folder", label: "Upload a folder", icon: "folderUp", keys: keys.uploadFolder, onSelect: onUploadFolder },
              ]}
            />
            {drive && drive.id !== "other" ? (
              <Button icon="share" onClick={() => openDialog({ kind: "members", driveId: drive.id })}>
                Share
              </Button>
            ) : null}
            {drive ? <OpenAs driveId={drive.id} /> : null}
            <span className="dv-app__grow" />
            <ViewControls />
          </>
        }
        items={items}
        label={`Files in ${title}`}
        mode="drive"
        drive={drive}
        loading={listing.loading}
        empty={empty}
        extraRows={here.map(uploadRow)}
        selected={selected}
        onSelectionChange={onSelectionChange}
        onUp={() => {
          if (drive && loc.folder) nav.go({ view: "drive", driveId: drive.id, path: loc.folder.path.split("/").slice(0, -1) });
        }}
      />
      {dropping ? (
        <div className="dv-app__drop" aria-hidden="true">
          <Icon name="upload" size={28} />
          <b>Drop to upload into {title}</b>
          <span>Folders keep their tree. You'll see the files and the total size before anything goes up.</span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * "Open as…" (T4): when another of your signed-in accounts can open this drive too, see it the way
 * that account does (its rights, its Starred), for testing sharing. Hidden with one account.
 */
function OpenAs({ driveId }: { driveId: string }) {
  const { me, nav } = useDrive();
  const route = nav.route;
  // The same folder, as the other account.
  const here = route.view === "drive" && route.driveId === driveId ? { view: "drive" as const, driveId, path: route.path } : undefined;
  const actions = useActions();
  const { accounts, many } = useAccounts();
  const all = useAllAccounts();
  if (!many || !me) return null;
  const others = (all.data?.drives.find((d) => d.id === driveId)?.viaAccounts ?? []).filter((id) => id !== me.id);
  if (!others.length) return null;
  return (
    <MenuButton
      icon="eye"
      label="Open as…"
      items={[
        { type: "heading", label: "See this drive as" },
        ...others.map((id) => {
          const a = accounts.find((x) => x.id === id);
          return {
            id: `as:${id}`,
            label: a?.name ?? id,
            sub: "Their rights, their Starred",
            lead: <Avatar name={a?.name ?? "?"} src={a?.avatarUrl ?? undefined} size={24} decorative />,
            onSelect: () => void actions.openAs(driveId, id, here),
          };
        }),
      ]}
    />
  );
}
