"use client";
import { descendants, type DriveItem, type FolderRef, indexFolders } from "@discvault/drive";
import { Button, Dialog, Icon, SkeletonRows, Tree, type TreeNode } from "@discvault/ui";
import { useMemo, useState } from "react";
import { useActions } from "../app/actions";
import { LoadFailed } from "../parts/LoadFailed";
import { useDrive, useFolders } from "../app/context";
import { describe } from "../lib/items";

const TOP = "__top__";

/**
 * Move to another folder of the same drive (the server keeps a file in its Discord server).
 * The items themselves, and the folders inside a moved folder, can't be picked.
 */
export function MoveDialog({ items, from, onClose }: { items: DriveItem[]; from: FolderRef; onClose: () => void }) {
  const { drives } = useDrive();
  const actions = useActions();
  const drive = drives?.find((d) => d.id === from.driveId);
  const folders = useFolders(from.driveId);
  const index = useMemo(() => indexFolders(folders.data ?? []), [folders.data]);
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Folders being moved, and everything below them, are not places to move into.
  const blocked = useMemo(() => {
    const s = new Set<string>();
    for (const it of items) {
      if (it.kind !== "folder") continue;
      s.add(it.id);
      for (const d of descendants(index, it.id)) s.add(d.id);
    }
    return s;
  }, [items, index]);

  const nodes = useMemo((): TreeNode[] => {
    const build = (pid: string): TreeNode[] =>
      (index.children.get(pid) ?? [])
        .filter((f) => !blocked.has(f.id))
        .map((f) => {
          const kids = build(f.id);
          return {
            id: f.id,
            label: f.name,
            icon: "folder",
            iconOpen: "folderOpen",
            children: kids.length ? kids : undefined,
            meta: (from.folderId ?? TOP) === f.id ? <span className="dv-dim">Here now</span> : undefined,
          };
        });
    return [
      {
        id: TOP,
        label: `${drive?.name ?? "This drive"} (top level)`,
        icon: "drive",
        children: build(""),
        meta: from.folderId === null ? <span className="dv-dim">Here now</span> : undefined,
      },
    ];
  }, [index, blocked, drive?.name, from.folderId]);

  const target = pick === TOP ? null : pick;
  const same = pick !== null && (target ?? null) === (from.folderId ?? null);
  const targetName = pick === TOP ? (drive?.name ?? "the top") : pick ? (index.byId.get(pick)?.name ?? "") : "";
  const expanded = useMemo(() => {
    const out = [TOP];
    let cur = from.folderId ? index.byId.get(from.folderId) : undefined;
    while (cur) {
      out.push(cur.id);
      cur = cur.parentId ? index.byId.get(cur.parentId) : undefined;
    }
    return out;
  }, [from.folderId, index]);

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Move ${describe(items)}`}
      description={drive ? `Pick a folder in ${drive.name}. The pieces on Discord don't move; only the folder does.` : undefined}
      size="m"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            icon="move"
            busy={busy}
            disabled={pick === null || same}
            disabledReason={pick === null ? "Pick a folder first" : same ? "They're already there" : undefined}
            onClick={async () => {
              setBusy(true);
              await actions.move(items, { driveId: from.driveId, folderId: target }, targetName);
              setBusy(false);
              onClose();
            }}
          >
            {pick && !same ? `Move to ${targetName}` : "Move here"}
          </Button>
        </>
      }
    >
      <div className="dv-move">
        {folders.loading ? (
          <SkeletonRows rows={5} label="Loading folders" />
        ) : folders.error && !folders.data ? (
          <LoadFailed size="s" what="The folders" error={folders.error} onRetry={folders.reload} />
        ) : (
          <Tree
            label={`Folders in ${drive?.name ?? "this drive"}`}
            nodes={nodes}
            selectedId={pick}
            defaultExpanded={expanded}
            onSelect={(id) => setPick(id)}
            className="dv-move__tree"
          />
        )}
      </div>
      {pick && same ? (
        <p className="dv-move__note">
          <Icon name="info" size={14} /> {describe(items)} {items.length === 1 ? "is" : "are"} already in {targetName}.
        </p>
      ) : null}
    </Dialog>
  );
}
