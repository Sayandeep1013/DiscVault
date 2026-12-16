"use client";
import type { Drive, DriveItem } from "@discvault/drive";
import { FileGrid, type FileItem, FileList, type MenuEntry, SelectionBar, type SelectionAction, summarize } from "@discvault/ui";
import { type KeyboardEvent, type ReactNode, useMemo } from "react";
import { useActions } from "../app/actions";
import { useDrive } from "../app/context";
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
}

const NOT_YOURS = "Only the uploader or the drive's owner can change this";
const MIXED_DRIVES = "These are in different drives. Move things from one drive at a time.";

/** Why Move is off for these items, or undefined when it's on. */
export function cantMove(its: readonly DriveItem[]): string | undefined {
  if (!its.every((i) => i.canEdit)) return NOT_YOURS;
  if (new Set(its.map((i) => i.driveId)).size > 1) return MIXED_DRIVES;
  return undefined;
}

/** The list or grid of a folder or a view, with the menu, the selection bar and the keys. */
export function ItemsView(p: ItemsViewProps) {
  const ctx = useDrive();
  const actions = useActions();
  const byKey = useMemo(() => itemsByKey(p.items), [p.items]);
  const meId = ctx.me?.id;
  const now = ctx.now();
  const today = now.toDateString();
  const rows = useMemo(
    () => [...p.items.map((i) => toFileItem(i, p.dateField, { me: meId, now })), ...(p.extraRows ?? [])],
    // biome-ignore lint/correctness/useExhaustiveDependencies: the day, not the millisecond, changes what rows say
    [p.items, p.extraRows, p.dateField, meId, today]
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
    const folderDl = hasFolder && !ctx.backend.capabilities.folderDownload;
    return [
      ...(one?.kind === "folder" ? [{ id: "open", label: "Open", icon: "folderOpen" as const, keys: "Enter" }] : []),
      {
        id: "download",
        label: its.length > 1 ? `Download ${its.length} items` : "Download",
        icon: "download",
        disabled: folderDl,
        why: folderDl ? "Folders download in the desktop app" : undefined,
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
      ...(one ? [{ id: "link", label: "Copy link", icon: "link" as const, keys: "Ctrl+L" }] : []),
      { id: "details", label: "Details", icon: "info", keys: "Ctrl+I" },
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
            disabled: files.length < sel.length && !ctx.backend.capabilities.folderDownload,
            disabledReason: files.length < sel.length && !ctx.backend.capabilities.folderDownload ? "Folders download in the desktop app" : undefined,
          },
          { id: "star", label: allStarred ? "Remove from Starred" : "Star", icon: allStarred ? "starFill" : "star", onClick: () => run("star", sel) },
          { id: "move", label: "Move", icon: "move", onClick: () => run("move", sel), disabled: !!cantMove(sel), disabledReason: cantMove(sel) },
          ...(sel.length === 1 ? [{ id: "link", label: "Copy link", icon: "link" as const, onClick: () => run("link", sel) }] : []),
          { id: "trash", label: "Move to Trash", icon: "trash", danger: true, onClick: () => run("trash", sel), disabled: !editable, disabledReason: editable ? undefined : NOT_YOURS },
        ];

  const common = {
    items: rows,
    label: p.label,
    selected: p.selected,
    onSelectionChange: (s: Set<string>) => p.onSelectionChange(new Set([...s].filter((k) => !k.startsWith("upload:")))),
    loading: p.loading,
    empty: p.empty,
    menu,
    onMenuAction: (id: string, fs: FileItem[]) => run(id, pick(fs)),
    onOpen: (f: FileItem) => {
      const it = byKey.get(f.id);
      if (!it) return;
      if (p.mode === "trash") return;
      if (p.mode === "flat" && it.kind === "file") ctx.nav.go(actions.routeOf(it));
      else actions.open(it);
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
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      const k = e.key.toLowerCase();
      if (k === "backspace" && p.onUp) {
        e.preventDefault();
        p.onUp();
      } else if (k === "s" && !e.ctrlKey && !e.metaKey && !e.altKey && sel.length && p.mode !== "trash") {
        e.preventDefault();
        run("star", sel);
      } else if (k === "l" && (e.ctrlKey || e.metaKey) && sel.length === 1) {
        e.preventDefault();
        run("link", sel);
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
