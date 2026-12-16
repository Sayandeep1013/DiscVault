"use client";
import type { Drive, DriveItem, Transfer } from "@discvault/drive";
import {
  Badge,
  Button,
  cx,
  EmptyState,
  formatCount,
  formatDate,
  formatSize,
  Icon,
  IconButton,
  kindIcon,
  kindOf,
  MenuButton,
  PiecesStrip,
  plural,
  ProgressBar,
} from "@discvault/ui";
import { type ReactNode, useMemo, useState } from "react";
import { useActions } from "../app/actions";
import { useDrive } from "../app/context";
import { useKeys } from "../app/keys";
import type { Loc } from "../app/location";
import { totals, whoCanChange } from "../lib/items";

function Props({ rows }: { rows: Array<[string, ReactNode] | null | false> }) {
  return (
    <dl className="dv-props">
      {rows.filter((r): r is [string, ReactNode] => !!r).map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One line about the pieces; the map of every piece only when asked for. */
function PiecesMap({ pieces }: { pieces: number }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="dv-ink">
      <h4>Pieces on Discord</h4>
      <p>
        {plural(pieces, "piece")} of up to 9 MB. A download fetches them in parallel and checks each one before joining them back.
      </p>
      <Button size="s" variant="quiet" icon={open ? "chevDown" : "chevRight"} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide map" : "Show map"}
      </Button>
      {open ? <PiecesStrip variant="map" total={pieces} max={600} label={plural(pieces, "piece")} /> : null}
    </div>
  );
}

const NOT_YOURS = "Only the uploader or the drive's owner can change this";

const TYPE: Record<string, string> = {
  video: "Video",
  image: "Picture",
  audio: "Audio",
  doc: "Document",
  archive: "Archive",
  file: "File",
  folder: "Folder",
};

export interface DetailsPanelProps {
  loc: Loc;
  selection: DriveItem[];
  drives: Drive[] | undefined;
  onClose: () => void;
}

/** Details: what's selected (or the folder on screen), with its pieces. */
export function DetailsPanel({ loc, selection, drives, onClose }: DetailsPanelProps) {
  const actions = useActions();
  const keys = useKeys();
  const { openDialog, backend } = useDrive();
  const one = selection.length === 1 ? selection[0] : undefined;
  const driveOf = (id: string) => drives?.find((d) => d.id === id);
  const head = (title: string) => (
    <div className="dv-panel__head">
      <h2 className="dv-title dv-panel__t" title={title}>
        {title}
      </h2>
      <IconButton icon="x" label="Close details" keys={keys.details} size="s" onClick={onClose} />
    </div>
  );

  if (selection.length > 1) {
    const sum = totals(selection);
    const folders = selection.some((i) => i.kind === "folder");
    return (
      <aside className="dv-panel" aria-label="Details">
        {head(`${selection.length} items selected`)}
        <Props
          rows={[
            ["Total size", <span className="dv-num" key="s">{formatSize(sum.bytes)}</span>],
            ["Files", <span className="dv-num" key="f">{formatCount(sum.files)}</span>],
            ["Pieces", <span className="dv-num" key="p">{formatCount(sum.pieces)}</span>],
          ]}
        />
        <Button
          variant="primary"
          icon="download"
          className="dv-panel__wide"
          disabled={folders && !backend.capabilities.folderDownload}
          disabledReason={folders && !backend.capabilities.folderDownload ? "Folders download in the desktop app" : undefined}
          onClick={() => void actions.download(selection)}
        >
          Download {selection.length} items
        </Button>
        {sum.pieces ? <PiecesMap pieces={sum.pieces} /> : null}
      </aside>
    );
  }

  const item = one;
  if (!item) {
    // Nothing selected: the folder (or drive) on screen.
    const d = loc.drive;
    if (!d) {
      return (
        <aside className="dv-panel" aria-label="Details">
          {head("Details")}
          <EmptyState art="info" title="Select something" size="s">
            Pick a file or a folder to see its size, its pieces and who can change it.
          </EmptyState>
        </aside>
      );
    }
    const stats = loc.folder?.stats;
    return (
      <aside className="dv-panel" aria-label="Details">
        {head(loc.folder?.name ?? d.name)}
        <Props
          rows={[
            ["Type", loc.folder ? "Folder" : "Drive"],
            stats ? ["Size", formatSize(stats.bytes)] : !loc.folder && ["Size", formatSize(d.totalBytes)],
            stats ? ["Contains", plural(stats.files, "file")] : !loc.folder && ["Contains", plural(d.fileCount, "file")],
            stats ? ["Pieces", `${formatCount(stats.pieces)} of up to 9 MB each`] : null,
            !loc.folder && ["People", plural(d.memberCount, "person", "people")],
            ["Stored in", storedIn(d)],
            loc.folder?.createdBy ? ["Made by", loc.folder.createdBy.name] : null,
          ]}
        />
        <h3 className="dv-panel__h">Who can change it</h3>
        <p className="dv-panel__p">
          {d.role === "owner"
            ? "You own this drive: you can change anything in it. Members can download everything, and upload if they have a channel here."
            : d.canUpload
              ? "You can upload here and change what you uploaded. The drive's owner can change everything."
              : "You can download everything here. Uploading needs a channel of yours in this Discord server."}
        </p>
        {d.id !== "other" ? (
          <Button icon="users" className="dv-panel__wide" onClick={() => openDialog({ kind: "members", driveId: d.id })}>
            People in {d.name}
          </Button>
        ) : null}
      </aside>
    );
  }

  const d = driveOf(item.driveId);
  const isFolder = item.kind === "folder";
  const kind = isFolder ? "folder" : kindOf(item.name);
  const pieces = isFolder ? (item.stats?.pieces ?? 0) : item.pieces;
  const where = d ? [d.name, ...(isFolder ? item.path.split("/").slice(0, -1) : item.folderPath.split("/"))].filter(Boolean).join(" / ") : "";
  const folderDl = isFolder && !backend.capabilities.folderDownload;
  return (
    <aside className="dv-panel" aria-label="Details">
      {head(item.name)}
      <div className={cx("dv-panel__preview", `is-${kind}`)} aria-hidden="true">
        <Icon name={kindIcon[kind]} size={40} />
      </div>
      <div className="dv-panel__row">
        {item.trashedAt ? (
          <Button
            variant="primary"
            icon="restore"
            className="dv-panel__grow"
            disabled={!item.canEdit}
            disabledReason={item.canEdit ? undefined : NOT_YOURS}
            onClick={() => void actions.restore([item])}
          >
            Restore
          </Button>
        ) : (
          <Button
            variant="primary"
            icon="download"
            className="dv-panel__grow"
            disabled={folderDl}
            disabledReason={folderDl ? "Folders download in the desktop app. Open it and select its files to download them here." : undefined}
            onClick={() => void actions.download([item])}
          >
            Download
          </Button>
        )}
        {!item.trashedAt ? (
          <>
            <IconButton
              icon={item.starred ? "starFill" : "star"}
              label={item.starred ? "Remove from Starred" : "Star"}
              keys="S"
              pressed={item.starred}
              onClick={() => void actions.star([item], !item.starred)}
            />
            <IconButton icon="link" label="Copy link" keys={keys.copyLink} onClick={() => void actions.copyLink(item)} />
            <MenuButton
              iconOnly
              label="More actions"
              items={[
                { id: "rename", label: "Rename…", icon: "rename", keys: "F2", disabled: !item.canEdit, why: item.canEdit ? undefined : NOT_YOURS, onSelect: () => openDialog({ kind: "rename", item }) },
                {
                  id: "move",
                  label: "Move…",
                  icon: "move",
                  disabled: !item.canEdit,
                  why: item.canEdit ? undefined : NOT_YOURS,
                  onSelect: () =>
                    openDialog({ kind: "move", items: [item], from: { driveId: item.driveId, folderId: isFolder ? item.parentId : item.folderId } }),
                },
                { type: "separator" },
                {
                  id: "trash",
                  label: "Move to Trash",
                  icon: "trash",
                  danger: true,
                  keys: "Del",
                  disabled: !item.canEdit,
                  why: item.canEdit ? undefined : NOT_YOURS,
                  onSelect: () => void actions.trash([item]),
                },
              ]}
              placement="bottom-end"
            />
          </>
        ) : null}
      </div>
      <Props
        rows={[
          ["Type", TYPE[kind] ?? "File"],
          isFolder ? (item.stats ? ["Size", formatSize(item.stats.bytes)] : null) : ["Size", formatSize(item.size)],
          isFolder && item.stats ? ["Contains", plural(item.stats.files, "file")] : null,
          ["Pieces", `${formatCount(pieces)} of up to 9 MB each`],
          [isFolder ? "Made" : "Added", formatDate(isFolder ? item.createdAt : item.addedAt)],
          !isFolder && item.openedAt ? ["Opened", formatDate(item.openedAt)] : null,
          item.trashedAt ? ["Deleted", formatDate(item.trashedAt)] : null,
          !isFolder && item.uploader ? ["Added by", item.uploader.name] : null,
          isFolder && item.createdBy ? ["Made by", item.createdBy.name] : null,
          where ? ["Folder", where] : null,
          d ? ["Stored in", storedIn(d)] : null,
          !isFolder ? ["SHA-256", <code key="sha" className="dv-panel__sha" title={item.sha256}>{item.sha256.slice(0, 16)}…</code>] : null,
        ]}
      />
      {pieces ? <PiecesMap pieces={pieces} /> : null}
      <h3 className="dv-panel__h">Who can change it</h3>
      <p className="dv-panel__p">{whoCanChange(item, null)}</p>
    </aside>
  );
}

function TransferRow({ t }: { t: Transfer }) {
  const { backend } = useDrive();
  const running = t.status === "running" || t.status === "queued";
  return (
    <li className={cx("dv-tx", `is-${t.status}`)}>
      <Icon name={kindIcon[kindOf(t.name)]} size={16} className="dv-tx__icon" />
      <div className="dv-tx__body">
        <div className="dv-tx__top">
          <b title={t.name}>{t.name}</b>
          <span className="dv-tx__size">{formatSize(t.size)}</span>
        </div>
        {t.status === "failed" ? (
          <p className="dv-tx__err">{t.error ?? "Couldn't finish"}</p>
        ) : (
          <ProgressBar
            label={t.name}
            done={t.piecesDone}
            total={Math.max(1, t.pieces)}
            size="s"
            status={t.status === "done" ? "done" : t.status === "cancelled" ? "paused" : "running"}
          />
        )}
        <span className="dv-tx__sub">
          {t.status === "done"
            ? t.direction === "up"
              ? `Uploaded to ${t.folder || "the top"}`
              : "Downloaded"
            : t.status === "queued"
              ? "Waiting"
              : t.status === "cancelled"
                ? "Cancelled"
                : t.status === "failed"
                  ? "Failed"
                  : `${formatCount(t.piecesDone)} of ${plural(t.pieces, "piece")}`}
        </span>
      </div>
      {running ? (
        <IconButton icon="x" size="s" label={`Cancel ${t.name}`} onClick={() => void backend.cancel(t.id)} />
      ) : t.status === "failed" ? (
        <IconButton icon="retry" size="s" label={`Retry ${t.name}`} onClick={() => void backend.retry(t.id)} />
      ) : null}
    </li>
  );
}

/** Transfers: uploads and downloads, grouped by the folder upload they belong to. */
export function TransfersPanel({ transfers, onClose, onClear }: { transfers: Transfer[]; onClose: () => void; onClear: () => void }) {
  const keys = useKeys();
  const groups = useMemo(() => {
    const m = new Map<string, Transfer[]>();
    for (const t of transfers) {
      const g = m.get(t.batchId);
      if (g) g.push(t);
      else m.set(t.batchId, [t]);
    }
    return [...m.values()].reverse();
  }, [transfers]);
  const finished = transfers.filter((t) => t.status === "done" || t.status === "cancelled").length;
  return (
    <aside className="dv-panel" aria-label="Transfers">
      <div className="dv-panel__head">
        <h2 className="dv-title dv-panel__t">Transfers</h2>
        <IconButton icon="x" label="Close transfers" keys={keys.transfers} size="s" onClick={onClose} />
      </div>
      {groups.length ? (
        <>
          {groups.map((g) => {
            const done = g.filter((t) => t.status === "done").length;
            const failed = g.filter((t) => t.status === "failed").length;
            const name = g[0]?.folder.split("/")[0] || (g.length === 1 ? g[0]?.name : `${g.length} files`);
            return (
              <section key={g[0]?.batchId} className="dv-txgroup">
                <h3 className="dv-txgroup__h">
                  <span>{name}</span>
                  <span className="dv-dim">
                    {done} of {plural(g.length, "file")}
                  </span>
                  {failed ? <Badge tone="warn">{failed} failed</Badge> : null}
                </h3>
                <ul className="dv-txlist">
                  {g.map((t) => (
                    <TransferRow key={t.id} t={t} />
                  ))}
                </ul>
              </section>
            );
          })}
          {finished ? (
            <Button variant="quiet" size="s" onClick={onClear} className="dv-panel__clear">
              Clear finished
            </Button>
          ) : null}
        </>
      ) : (
        <EmptyState art="transfer" title="No transfers" size="s">
          Uploads and downloads show here with their pieces, so you can see each one land.
        </EmptyState>
      )}
    </aside>
  );
}

/** Whose Discord server the pieces are in. */
function storedIn(d: { name: string; role: string }): string {
  return d.role === "owner" ? `Your Discord server “${d.name}”` : `“${d.name}”, a friend's Discord server`;
}
