"use client";
import { type Drive, type DriveItem, TRASH_DAYS } from "@discvault/drive";
import {
  Badge,
  Button,
  cx,
  EmptyState,
  formatCount,
  formatSize,
  IconButton,
  initials,
  SegmentedControl,
  SkeletonRows,
} from "@discvault/ui";
import { useMemo } from "react";
import { useActions } from "../app/actions";
import { useDrive, useListing } from "../app/context";
import type { Loc } from "../app/location";
import { totals } from "../lib/items";
import { ItemsView } from "../parts/ItemsView";
import { LoadFailed } from "../parts/LoadFailed";
import { SizeNum } from "./FolderView";

const TITLES = { starred: "Starred", recent: "Recent", trash: "Trash" } as const;

export interface PlaceViewProps {
  loc: Loc;
  selected: ReadonlySet<string>;
  onSelectionChange: (s: Set<string>) => void;
}

/** Starred, Recent and Trash: lists across every drive. */
export function PlaceView({ loc, selected, onSelectionChange }: PlaceViewProps) {
  const { view, setView, panel, setPanel, nav } = useDrive();
  const actions = useActions();
  const listing = useListing(loc.place);
  const which = loc.route.view as keyof typeof TITLES;
  const items: DriveItem[] = useMemo(
    () => (listing.data ? [...listing.data.folders, ...listing.data.files] : []),
    [listing.data]
  );
  const sum = totals(items);

  const failed = !!listing.error && !listing.data;
  const empty = failed ? (
    <LoadFailed what={TITLES[which]} error={listing.error} onRetry={listing.reload} />
  ) : which === "starred" ? (
      <EmptyState art="star" title="Nothing starred yet">
        Star the files and folders you open often: select them and press S, or pick Star in their menu. They'll wait for you here, from every drive.
      </EmptyState>
    ) : which === "recent" ? (
      <EmptyState art="clock" title="Nothing opened yet" actions={<Button onClick={() => nav.go({ view: "drive", path: [] })}>Go to your files</Button>}>
        Files you download show up here, newest first, so you can find them again.
      </EmptyState>
    ) : (
      <EmptyState art="trash" title="Trash is empty">
        Deleted files and folders stay here for {TRASH_DAYS} days, so you can restore them. After that, their pieces leave Discord for good.
      </EmptyState>
    );

  return (
    <div className="dv-app__content">
      <header className="dv-app__head">
        <div className="dv-app__titlerow">
          <div className="dv-app__titles">
            <h1 className="dv-title dv-app__h1">{TITLES[which]}</h1>
            <div className="dv-app__nums">
              {which === "trash" ? (
                <span>
                  Things stay here {TRASH_DAYS} days, then they're deleted for good and their pieces leave Discord. Restore puts one back where it was.
                </span>
              ) : listing.loading || failed ? null : (
                <>
                  <span>
                    <b className="dv-num">{formatCount(items.length)}</b> {items.length === 1 ? "item" : "items"}
                  </span>
                  <SizeNum bytes={sum.bytes} />
                  <span className="dv-dim">from every drive</span>
                </>
              )}
            </div>
          </div>
          <div className="dv-app__actions">
            {which === "trash" && items.length ? (
              <Button variant="danger" icon="trash" onClick={() => actions.emptyTrash(items)}>
                Empty Trash
              </Button>
            ) : null}
            <SegmentedControl
              label="View"
              value={view}
              onChange={setView}
              options={[
                { value: "list", label: "List", icon: "list", iconOnly: true },
                { value: "grid", label: "Grid", icon: "grid", iconOnly: true },
              ]}
            />
            <IconButton icon="details" label="Details" keys="Ctrl+I" pressed={panel === "details"} onClick={() => setPanel(panel === "details" ? null : "details")} />
          </div>
        </div>
      </header>
      <ItemsView
        items={items}
        label={TITLES[which]}
        mode={which === "trash" ? "trash" : "flat"}
        loading={listing.loading}
        empty={empty}
        dateField={which === "recent" ? "opened" : which === "trash" ? "trashed" : "added"}
        selected={selected}
        onSelectionChange={onSelectionChange}
      />
    </div>
  );
}

function DriveCard({ drive }: { drive: Drive }) {
  const { nav, openDialog } = useDrive();
  return (
    <div className="dv-drivecard">
      <button type="button" className="dv-drivecard__main" onClick={() => nav.go({ view: "drive", driveId: drive.id, path: [] })}>
        <span className={cx("dv-app__glyph", "dv-drivecard__glyph", drive.role === "owner" && "is-own")}>{initials(drive.name)}</span>
        <span className="dv-drivecard__t">
          <b>{drive.name}</b>
          <span>
            {formatCount(drive.fileCount)} files · {formatSize(drive.totalBytes)} · {formatCount(drive.memberCount)} people
          </span>
        </span>
      </button>
      <span className="dv-drivecard__foot">
        {drive.canUpload ? <Badge tone="ok">You can upload</Badge> : <Badge>Download only</Badge>}
        <Button size="s" variant="quiet" icon="users" onClick={() => openDialog({ kind: "members", driveId: drive.id })}>
          People
        </Button>
      </span>
    </div>
  );
}

/** Drives other people shared with you. */
export function SharedView() {
  const { drives, drivesError, reloadDrives, openDialog } = useDrive();
  const shared = (drives ?? []).filter((d) => d.role === "member");
  return (
    <div className="dv-app__content">
      <header className="dv-app__head">
        <div className="dv-app__titlerow">
          <div className="dv-app__titles">
            <h1 className="dv-title dv-app__h1">Shared with me</h1>
            <div className="dv-app__nums">
              <span>Drives your friends invited you to. Everything in them is yours to download.</span>
            </div>
          </div>
          <div className="dv-app__actions">
            <Button icon="link" onClick={() => openDialog({ kind: "join" })}>
              Join with a link
            </Button>
          </div>
        </div>
      </header>
      {!drives && drivesError ? (
        <LoadFailed what="Your drives" error={drivesError} onRetry={reloadDrives} />
      ) : !drives ? (
        <SkeletonRows rows={3} label="Loading drives" />
      ) : shared.length ? (
        <div className="dv-drivecards">
          {shared.map((d) => (
            <DriveCard key={d.id} drive={d} />
          ))}
        </div>
      ) : (
        <EmptyState
          art="users"
          title="Nothing shared with you yet"
          actions={
            <Button variant="primary" icon="link" onClick={() => openDialog({ kind: "join" })}>
              Join with a link
            </Button>
          }
        >
          When a friend sends you an invite link, open it, or paste it here, to join their drive. You'll see their files here.
        </EmptyState>
      )}
    </div>
  );
}

