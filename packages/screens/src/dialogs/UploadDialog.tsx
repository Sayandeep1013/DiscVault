"use client";
import { type FolderRef, indexFolders, OTHER_DRIVE } from "@discvault/drive";
import { Button, Checkbox, cx, Dialog, formatCount, formatSize, Icon, piecesOf, plural, Tree, type TreeNode } from "@discvault/ui";
import { useMemo, useState } from "react";
import { useActions } from "../app/actions";
import { useDrive, useFolders } from "../app/context";
import { LoadFailed } from "../parts/LoadFailed";
import { driveSub } from "../shell/Rail";
import { summarizeUpload, type TreeSummary, type UploadEntry } from "../lib/pick";

const TOP = "__top__";

/** Folders and files in `n`. `withSelf` counts `n` too: the folder being uploaded is one of them. */
function counts(n: TreeSummary, withSelf = false): string {
  const folders = n.folders + (withSelf ? 1 : 0);
  const parts = [];
  if (folders) parts.push(plural(folders, "folder"));
  parts.push(plural(n.files, "file"));
  return parts.join(", ");
}

function toNodes(list: TreeSummary[]): TreeNode[] {
  return list.map((c) => ({
    id: c.path,
    label: c.name,
    icon: "folder",
    iconOpen: "folderOpen",
    children: c.children.length ? toNodes(c.children) : undefined,
    meta: (
      <span className="dv-up__meta">
        <span>{counts(c)}</span>
        <span className="dv-num">{formatSize(c.bytes)}</span>
      </span>
    ),
  }));
}

/**
 * The folder-upload confirmation (the series case): the tree with counts and size before anything
 * goes up, where it goes, and whether to skip files already there.
 */
export function UploadDialog({ to, entries, folders, onClose }: { to: FolderRef; entries: UploadEntry[]; folders: string[]; onClose: () => void }) {
  const { drives } = useDrive();
  const actions = useActions();
  const tree = useMemo(() => summarizeUpload(entries, folders), [entries, folders]);
  const roots = tree.children;
  const single = roots.length === 1 && roots[0] && tree.files === roots[0].files ? roots[0] : null;
  // Every folder that will exist after the upload, the top one included: the same number everywhere.
  const folderTotal = single ? single.folders + 1 : tree.folders;
  const pieces = useMemo(() => entries.reduce((s, e) => s + piecesOf(e.size), 0), [entries]);
  const targets = (drives ?? []).filter((d) => d.canUpload);
  const [driveId, setDriveId] = useState(to.driveId);
  const [folderPick, setFolderPick] = useState<string>(driveId === to.driveId ? (to.folderId ?? TOP) : TOP);
  const [skip, setSkip] = useState(true);
  const [busy, setBusy] = useState(false);
  const drive = targets.find((d) => d.id === driveId);
  const dest = useFolders(driveId);
  const index = useMemo(() => indexFolders(dest.data ?? []), [dest.data]);
  const folderId = folderPick === TOP ? null : folderPick;
  const destFolder = folderId ? index.byId.get(folderId) : undefined;
  const destName = destFolder?.name ?? drive?.name ?? "";
  const clash = single ? (index.children.get(folderId ?? "") ?? []).find((f) => f.name.toLowerCase() === single.name.toLowerCase()) : undefined;
  const limit = drive?.uploadLimitBytes ?? null;
  const tooBig = limit ? entries.filter((e) => e.size > limit).length : 0;

  const destNodes = useMemo((): TreeNode[] => {
    const build = (pid: string): TreeNode[] =>
      (index.children.get(pid) ?? []).map((f) => {
        const kids = build(f.id);
        return { id: f.id, label: f.name, icon: "folder", iconOpen: "folderOpen", children: kids.length ? kids : undefined };
      });
    return [{ id: TOP, label: `${drive?.name ?? "Drive"} (top level)`, icon: "drive", children: build("") }];
  }, [index, drive?.name]);

  const expandedDest = useMemo(() => {
    const out = [TOP];
    let cur = folderId ? index.byId.get(folderId) : undefined;
    while (cur?.parentId) {
      out.push(cur.parentId);
      cur = index.byId.get(cur.parentId);
    }
    return out;
  }, [folderId, index]);

  const title = single ? `Upload “${single.name}”` : `Upload ${plural(entries.length, "file")}`;
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      description={single ? `${counts(single, true)}, with every folder kept as it is.` : "Folders keep their tree."}
      size="l"
      className="dv-up"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            icon="upload"
            data-autofocus
            busy={busy}
            disabled={!drive || entries.length === 0}
            disabledReason={!drive ? "Pick a drive you can upload into" : undefined}
            onClick={async () => {
              if (!drive) return;
              setBusy(true);
              await actions.uploadTree({ driveId: drive.id, folderId }, entries, folders, skip);
              setBusy(false);
              onClose();
            }}
          >
            Upload {plural(entries.length, "file")}
          </Button>
        </>
      }
    >
      <div className="dv-up__cols">
        <div className="dv-up__left">
          <div className="dv-up__stats">
            <div>
              <b className="dv-num">{formatCount(tree.files)}</b>
              <span>files</span>
            </div>
            <div>
              <b className="dv-num">{formatSize(tree.bytes)}</b>
              <span>in total</span>
            </div>
            <div>
              <b className="dv-num">{formatCount(pieces)}</b>
              <span>pieces</span>
            </div>
            <div>
              <b className="dv-num">{formatCount(folderTotal)}</b>
              <span>{folderTotal === 1 ? "folder" : "folders"}</span>
            </div>
          </div>
          <div className="dv-up__tree">
            {single ? (
              <div className="dv-up__root">
                <Icon name="folderOpen" size={17} />
                <b>{single.name}</b>
                <span className="dv-dim">{counts(single, true)}</span>
                <span className="dv-num dv-up__rootsize">{formatSize(single.bytes)}</span>
              </div>
            ) : null}
            <Tree
              label="What will go up"
              nodes={toNodes(single ? single.children : roots)}
              defaultExpanded={(single ? single.children : roots).slice(0, 1).map((c) => c.path)}
              className="dv-up__t"
            />
            {single && single.children.length === 0 ? <p className="dv-dim dv-up__flat">{plural(single.files, "file")}, no folders inside.</p> : null}
          </div>
          <Checkbox
            checked={skip}
            onChange={setSkip}
            label="Skip files that are already there (same name and size), so a stopped upload carries on"
          />
        </div>
        <div className="dv-up__right">
          <h3 className="dv-up__h">Upload into</h3>
          <div className="dv-up__drives" role="radiogroup" aria-label="Drive">
            {targets.length ? (
              (drives ?? []).filter((d) => d.id !== OTHER_DRIVE).map((d) =>
                !d.canUpload ? (
                  <div key={d.id} className="dv-up__drive is-off" aria-disabled="true">
                    <Icon name="drive" size={17} />
                    <span>
                      <b>{d.name}</b>
                      <span>Download only. Uploading needs a channel of yours in its server.</span>
                    </span>
                  </div>
                ) : (
                // biome-ignore lint/a11y/useSemanticElements: a card-shaped radio
                <button
                  key={d.id}
                  type="button"
                  role="radio"
                  aria-checked={d.id === driveId}
                  className={cx("dv-up__drive", d.id === driveId && "is-on")}
                  onClick={() => {
                    setDriveId(d.id);
                    setFolderPick(d.id === to.driveId ? (to.folderId ?? TOP) : TOP);
                  }}
                >
                  <Icon name="drive" size={17} />
                  <span>
                    <b>{d.name}</b>
                    <span>{driveSub(d)}</span>
                  </span>
                </button>
                )
              )
            ) : (
              <p className="dv-dim">You have no drive to upload into yet. Connect a channel first.</p>
            )}
          </div>
          <h3 className="dv-up__h">Folder</h3>
          <div className="dv-up__dest">
            {dest.error && !dest.data ? (
              <LoadFailed size="s" what={`The folders in ${drive?.name ?? "this drive"}`} error={dest.error} onRetry={dest.reload} />
            ) : null}
            <Tree
              key={driveId}
              label={`Folders in ${drive?.name ?? "the drive"}`}
              nodes={destNodes}
              selectedId={folderPick}
              defaultExpanded={expandedDest}
              onSelect={(id) => setFolderPick(id)}
            />
          </div>
          <p className="dv-up__note">
            <Icon name="info" size={14} />
            <span>
              {clash
                ? `“${clash.name}” already exists in ${destName}. New files go into it, keeping their folders.`
                : `A new folder “${single?.name ?? "…"}” is made in ${destName}.`}{" "}
              {tooBig
                ? `${plural(tooBig, "file")} over ${formatSize(limit ?? 0)} can't go up from the website; use the desktop app for those.`
                : "You can keep working while it uploads."}
            </span>
          </p>
        </div>
      </div>
    </Dialog>
  );
}
