"use client";
import type { Drive, DriveItem } from "@discvault/drive";
import {
  FileGrid,
  type FileItem,
  FileList,
  IconButton,
  type MenuEntry,
  MenuButton,
  SegmentedControl,
  SelectionBar,
  type SelectionAction,
  matchKeys,
  type SortState,
  summarize,
} from "@discvault/ui";
import { type KeyboardEvent, type ReactNode, useMemo } from "react";
import { useActions } from "../app/actions";
import { useDrive } from "../app/context";
import { isSingleKey, useKeys } from "../app/keys";
import type { Route } from "../app/routes";
import { type DateField, itemsByKey, keyOf, toFileItem } from "../lib/items";

export type ItemsMode = "drive" | "flat" | "trash";

export interface ItemsViewProps {
  items: DriveItem[];
  label: string;
  mode: ItemsMode;
  drive?: Drive;
  loading?: boolean;
  empty?: ReactNode;
  /** Rows for files still uploading here. */
  extraRows?: FileItem[];
  dateField?: DateField;
  selected: ReadonlySet<string>;
  onSelectionChange: (s: Set<string>) => void;
  /** Backspace: up one folder. */
  onUp?: () => void;
  /** The command bar (New, Share, view…). While something is selected, the selection's actions take its place. */
  commands?: ReactNode;
  /** A Location column (drive / folder), for lists that span folders: search results. */
  showWhere?: boolean;
}

/** "Sayan's vault / The Series / Book 1": where an item is. */
export function whereOf(it: DriveItem, drives: readonly Drive[] | undefined): string {
  const d = drives?.find((x) => x.id === it.driveId)?.name ?? "";
  const folder = it.kind === "folder" ? it.path.split("/").slice(0, -1) : it.folderPath.split("/");
  return [d, ...folder].filter(Boolean).join(" / ");
}

const NOT_YOURS = "Only the uploader or the drive's owner can change this";
const ONE_FOLDER = "Here, folders download one at a time. The desktop app takes several at once.";
const MIXED_DRIVES = "These are in different drives. Move things from one drive at a time.";

/** Why Move is off for these items, or undefined when it's on. */
export function cantMove(its: readonly DriveItem[]): string | undefined {
  if (!its.every((i) => i.canEdit)) return NOT_YOURS;
  if (new Set(its.map((i) => i.driveId)).size > 1) return MIXED_DRIVES;
  return undefined;
}

/** Which remembered sort a route uses: one for every folder, one per view. */
export function sortKindOf(route: Route): string {
  return route.view === "drive" ? "folder" : route.view;
}

/** Recent and Trash start newest first; everything else by name. */
export function defaultSortFor(kind: string): SortState {
  return kind === "recent" || kind === "trash" ? { key: "modified", dir: "desc" } : { key: "name", dir: "asc" };
}

const DATE_WORD: Record<string, string> = { recent: "Date opened", trash: "Date deleted" };

/** The sort of the view on screen, and a setter that remembers it. */
export function useViewSort(): [SortState, (s: SortState) => void, string] {
  const { nav, sorts, setSort } = useDrive();
  const kind = sortKindOf(nav.route);
  return [sorts[kind] ?? defaultSortFor(kind), (s) => setSort(kind, s), kind];
}

/** The right end of every command bar: sort (the grid has no headers to click), list or grid, Details. */
export function ViewControls() {
  const { view, setView, panel, setPanel } = useDrive();
  const keys = useKeys();
  const [sort, setSort, kind] = useViewSort();
  const by = (key: SortState["key"], label: string): MenuEntry => ({
    id: `sort-${key}`,
    label,
    checked: sort.key === key,
    // A new key starts the way people expect: names A to Z, dates and sizes biggest first.
    onSelect: () => setSort({ key, dir: key === "name" ? "asc" : "desc" }),
  });
  const words = sort.key === "name" ? (["A to Z", "Z to A"] as const) : sort.key === "modified" ? (["Oldest first", "Newest first"] as const) : (["Smallest first", "Largest first"] as const);
  const dateWord = DATE_WORD[kind] ?? "Date added";
  const keyWord = sort.key === "modified" ? dateWord : sort.key === "pieces" ? "Pieces" : sort.key === "size" ? "Size" : "Name";
  return (
    <>
      <MenuButton
        icon="sort"
        label={`Sort: ${keyWord}, ${sort.dir === "asc" ? words[0] : words[1]}`}
        iconOnly
        placement="bottom-end"
        menuLabel="Sort by"
        items={[
          { type: "heading", label: "Sort by" },
          by("name", "Name"),
          by("modified", dateWord),
          by("size", "Size"),
          { type: "separator" },
          { id: "sort-asc", label: words[0], checked: sort.dir === "asc", onSelect: () => setSort({ ...sort, dir: "asc" }) },
          { id: "sort-desc", label: words[1], checked: sort.dir === "desc", onSelect: () => setSort({ ...sort, dir: "desc" }) },
        ]}
      />
      <SegmentedControl
        label="View"
        value={view}
        onChange={setView}
        options={[
          { value: "list", label: "List", icon: "list", iconOnly: true },
          { value: "grid", label: "Grid", icon: "grid", iconOnly: true },
        ]}
      />
      <IconButton icon="details" label="Details" keys={keys.details} pressed={panel === "details"} onClick={() => setPanel(panel === "details" ? null : "details")} />
    </>
  );
}

/** The list or grid of a folder or a view, with the menu, the selection bar and the keys. */
export function ItemsView(p: ItemsViewProps) {
  const ctx = useDrive();
  const actions = useActions();
  const keys = useKeys();
  const byKey = useMemo(() => itemsByKey(p.items), [p.items]);
  const meId = ctx.me?.id;
  const now = ctx.now();
  const today = now.toDateString();
  const drives = ctx.drives;
  const rows = useMemo(
    () => [
      ...p.items.map((i) => {
        const f = toFileItem(i, p.dateField, { me: meId, now });
        return p.showWhere ? { ...f, where: whereOf(i, drives) } : f;
      }),
      ...(p.extraRows ?? []),
    ],
    // biome-ignore lint/correctness/useExhaustiveDependencies: the day, not the millisecond, changes what rows say
    [p.items, p.extraRows, p.dateField, meId, today, p.showWhere, drives]
  );
  const pick = (fs: FileItem[]) => fs.map((f) => byKey.get(f.id)).filter((x): x is DriveItem => !!x);
  const sel = useMemo(() => [...p.selected].map((k) => byKey.get(k)).filter((x): x is DriveItem => !!x), [p.selected, byKey]);
  const sum = summarize(rows, p.selected);
  const allStarred = sel.length > 0 && sel.every((i) => i.starred);
  const editable = sel.every((i) => i.canEdit);
  const files = sel.filter((i) => i.kind === "file");

  const menu = (fs: FileItem[]): MenuEntry[] => {
    const its = pick(fs);
    if (!its.length) return [];
    const one = its.length === 1 ? its[0] : undefined;
    const canEdit = its.every((i) => i.canEdit);
    if (p.mode === "trash") {
      return [
        { id: "restore", label: "Restore", icon: "restore", disabled: !canEdit, why: canEdit ? undefined : NOT_YOURS },
        { type: "separator" },
        { id: "forever", label: "Delete forever", icon: "trash", danger: true, keys: "Del", disabled: !canEdit, why: canEdit ? undefined : NOT_YOURS },
      ];
    }
    const starred = its.every((i) => i.starred);
    const hasFolder = its.some((i) => i.kind === "folder");
    const folderDl = hasFolder && its.length > 1 && !ctx.backend.capabilities.folderDownload;
    return [
      ...(one?.kind === "folder" ? [{ id: "open", label: "Open", icon: "folderOpen" as const, keys: "Enter" }] : []),
      {
        id: "download",
        label: its.length > 1 ? `Download ${its.length} items` : "Download",
        icon: "download",
        disabled: folderDl,
        why: folderDl ? ONE_FOLDER : undefined,
      },
      ...(one && p.mode === "flat"
        ? [{ id: "reveal", label: "Show in folder", icon: "folder" as const }]
        : []),
      { type: "separator" },
      ...(one
        ? [{ id: "rename", label: "Rename…", icon: "rename" as const, keys: "F2", disabled: !canEdit, why: canEdit ? undefined : NOT_YOURS }]
        : []),
      { id: "move", label: "Move…", icon: "move", disabled: !!cantMove(its), why: cantMove(its) },
      { id: "star", label: starred ? "Remove from Starred" : "Star", icon: starred ? "starFill" : "star", keys: "S" },
      ...(one ? [{ id: "link", label: "Copy link", icon: "link" as const, keys: keys.copyLink }] : []),
      { id: "details", label: "Details", icon: "info", keys: keys.details },
      { type: "separator" },
      { id: "trash", label: "Move to Trash", icon: "trash", danger: true, keys: "Del", disabled: !canEdit, why: canEdit ? undefined : NOT_YOURS },
    ];
  };

  const run = (id: string, its: DriveItem[]) => {
    const one = its[0];
    switch (id) {
      case "open":
        if (one) actions.open(one);
        break;
      case "reveal":
        if (one) ctx.nav.go(actions.routeOf(one));
        break;
      case "download":
        void actions.download(its);
        break;
      case "rename":
        if (one) ctx.openDialog({ kind: "rename", item: one });
        break;
      case "move":
        if (one && !cantMove(its)) ctx.openDialog({ kind: "move", items: its, from: { driveId: one.driveId, folderId: one.kind === "folder" ? one.parentId : one.folderId } });
        break;
      case "star":
        void actions.star(its, !its.every((i) => i.starred));
        break;
      case "link":
        if (one) void actions.copyLink(one);
        break;
      case "details":
        ctx.setPanel("details");
        break;
      case "trash":
        void actions.trash(its);
        break;
      case "restore":
        void actions.restore(its);
        break;
      case "forever":
        actions.deleteForever(its);
        break;
    }
  };

  const barActions: SelectionAction[] =
    p.mode === "trash"
      ? [
          { id: "restore", label: "Restore", icon: "restore", onClick: () => run("restore", sel), disabled: !editable, disabledReason: editable ? undefined : NOT_YOURS },
          { id: "forever", label: "Delete forever", icon: "trash", danger: true, onClick: () => run("forever", sel), disabled: !editable, disabledReason: editable ? undefined : NOT_YOURS },
        ]
      : [
          {
            id: "download",
            label: "Download",
            icon: "download",
            onClick: () => run("download", sel),
            disabled: files.length < sel.length && sel.length > 1 && !ctx.backend.capabilities.folderDownload,
            disabledReason: files.length < sel.length && sel.length > 1 && !ctx.backend.capabilities.folderDownload ? ONE_FOLDER : undefined,
          },
          { id: "star", label: allStarred ? "Remove from Starred" : "Star", icon: allStarred ? "starFill" : "star", onClick: () => run("star", sel) },
          { id: "move", label: "Move", icon: "move", onClick: () => run("move", sel), disabled: !!cantMove(sel), disabledReason: cantMove(sel) },
          ...(sel.length === 1 ? [{ id: "link", label: "Copy link", icon: "link" as const, onClick: () => run("link", sel) }] : []),
          { id: "trash", label: "Move to Trash", icon: "trash", danger: true, onClick: () => run("trash", sel), disabled: !editable, disabledReason: editable ? undefined : NOT_YOURS },
        ];

  const [sort, setSort] = useViewSort();
  const common = {
    items: rows,
    label: p.label,
    sort,
    onSortChange: setSort,
    selected: p.selected,
    onSelectionChange: (s: Set<string>) => p.onSelectionChange(new Set([...s].filter((k) => !k.startsWith("upload:")))),
    loading: p.loading,
    empty: p.empty,
    menu,
    onMenuAction: (id: string, fs: FileItem[]) => run(id, pick(fs)),
    // Double-click and Enter do the same everywhere: a folder opens; a file (or anything in Trash)
    // is selected and shown in Details. Nothing big downloads by accident: Download is a command.
    onOpen: (f: FileItem) => {
      const it = byKey.get(f.id);
      if (!it) return;
      if (it.kind === "folder" && p.mode !== "trash") {
        actions.open(it);
        return;
      }
      p.onSelectionChange(new Set([f.id]));
      ctx.setPanel("details");
    },
    onRename: (f: FileItem) => {
      const it = byKey.get(f.id);
      if (it && it.canEdit && p.mode !== "trash") ctx.openDialog({ kind: "rename", item: it });
    },
    onDelete: (fs: FileItem[]) => {
      const its = pick(fs);
      if (!its.length) return;
      if (p.mode === "trash") actions.deleteForever(its);
      else void actions.trash(its.filter((i) => i.canEdit));
    },
    rowAction: p.mode === "trash" ? ({ id: "restore", label: "Restore", icon: "restore" } as const) : undefined,
    // Drag onto a folder here to move there (same drive, yours to move). Move… is the other way.
    ...(p.mode === "drive"
      ? {
          canMoveInto: (folder: FileItem, fs: FileItem[]) => {
            const to = byKey.get(folder.id);
            const its = pick(fs);
            return !!to && to.kind === "folder" && its.length > 0 && !cantMove(its) && its.every((i) => i.driveId === to.driveId);
          },
          onMoveInto: (folder: FileItem, fs: FileItem[]) => {
            const to = byKey.get(folder.id);
            if (to?.kind === "folder") void actions.move(pick(fs), { driveId: to.driveId, folderId: to.id }, to.name);
          },
        }
      : {}),
    // Keys that belong to the list (it has focus): Backspace or Alt+Up, S, copy link, and Details
    // where Details is a single key ("I" on the website).
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      const k = e.key.toLowerCase();
      if ((k === "backspace" || (k === "arrowup" && e.altKey)) && p.onUp) {
        e.preventDefault();
        p.onUp();
      } else if (k === "s" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && sel.length && p.mode !== "trash") {
        e.preventDefault();
        run("star", sel);
      } else if (matchKeys(e, keys.copyLink) && sel.length === 1) {
        e.preventDefault();
        run("link", sel);
      } else if (isSingleKey(keys.details) && matchKeys(e, keys.details)) {
        e.preventDefault();
        ctx.setPanel(ctx.panel === "details" ? null : "details");
      }
    },
  };

  return (
    <>
      {/* One row of fixed height: the commands, or the selection's actions in their place. Nothing below moves. */}
      <div className="dv-app__bar">
        {sel.length ? (
          <SelectionBar count={sel.length} size={sum.size} onClear={() => p.onSelectionChange(new Set())} actions={barActions} className="dv-app__selbar" />
        ) : (
          <div className="dv-app__cmd" role="toolbar" aria-label="Commands">
            {p.commands}
          </div>
        )}
      </div>
      <div className="dv-app__list">
        {ctx.view === "grid" ? (
          <FileGrid {...common} />
        ) : (
          <FileList
            {...common}
            now={now}
            // "Added by" only where more than one person adds things.
            columns={
              p.showWhere
                ? ["name", "location", "size", "modified", "more"]
                : p.drive && p.drive.memberCount <= 1
                  ? ["name", "pieces", "size", "modified", "more"]
                  : undefined
            }
            {...(p.mode === "trash"
              ? { columnLabels: { modified: "Deleted" }, columnWidths: { pieces: "minmax(90px, 170px)", modified: "minmax(220px, 300px)" } }
              : p.dateField === "opened"
                ? { columnLabels: { modified: "Opened" } }
                : {})}
          />
        )}
      </div>
    </>
  );
}

export { keyOf };
