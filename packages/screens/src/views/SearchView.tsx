"use client";
import type { DriveItem } from "@discvault/drive";
import { Button, EmptyState, formatSize, type MenuEntry, MenuButton, plural } from "@discvault/ui";
import { useMemo } from "react";
import { useDrive, useSearchListing } from "../app/context";
import type { SearchKind, SearchRoute } from "../app/routes";
import { totals } from "../lib/items";
import { ItemsView, ViewControls } from "../parts/ItemsView";
import { LoadFailed } from "../parts/LoadFailed";

const KINDS: Array<[SearchKind | undefined, string]> = [
  [undefined, "Any type"],
  ["folder", "Folders"],
  ["video", "Videos"],
  ["image", "Pictures"],
  ["audio", "Audio"],
  ["document", "Documents"],
  ["archive", "Archives"],
];

export interface SearchViewProps {
  route: SearchRoute;
  selected: ReadonlySet<string>;
  onSelectionChange: (s: Set<string>) => void;
}

/**
 * Search results (Ctrl+K, then "See all results"): a list like any other (select, sort, download
 * together, the menu), with a Location column, a type filter, and where to look.
 */
export function SearchView({ route, selected, onSelectionChange }: SearchViewProps) {
  const { nav, drives, openDialog } = useDrive();
  const listing = useSearchListing(route);
  const items: DriveItem[] = useMemo(() => (listing.data ? [...listing.data.folders, ...listing.data.files] : []), [listing.data]);
  const sum = totals(items);
  const q = route.q.trim();
  const drive = route.driveId ? drives?.find((d) => d.id === route.driveId) : undefined;
  const folder = route.path?.length ? route.path[route.path.length - 1] : undefined;
  const scopeName = folder ?? drive?.name;
  const go = (change: Partial<SearchRoute>) => nav.go({ ...route, ...change }, { replace: true });

  const typeLabel = KINDS.find(([k]) => k === route.type)?.[1] ?? "Any type";
  const typeItems: MenuEntry[] = KINDS.map(([k, label]) => ({ id: `type-${k ?? "any"}`, label, checked: route.type === k, onSelect: () => go({ type: k }) }));
  const whereItems: MenuEntry[] = [
    { id: "in-all", label: "Everywhere", checked: !route.driveId, onSelect: () => go({ driveId: undefined, path: undefined }) },
    ...(drive ? [{ id: "in-drive", label: `In ${drive.name}`, checked: !!route.driveId && !route.path?.length, onSelect: () => go({ path: undefined }) }] : []),
    ...(folder ? [{ id: "in-folder", label: `In ${folder}`, checked: true, onSelect: () => undefined }] : []),
  ];

  const failed = !!listing.error && !listing.data;
  const title = q ? `Results for “${q}”` : "Search";
  const empty = failed ? (
    <LoadFailed what="The search" error={listing.error} onRetry={listing.reload} />
  ) : !q && !route.type ? (
    <EmptyState art="search" title="Search your drives" actions={<Button icon="search" onClick={() => openDialog({ kind: "palette" })}>Search</Button>}>
      Type a name, or part of one. Search looks in every drive you're in.
    </EmptyState>
  ) : (
    <EmptyState
      art="search"
      title="Nothing found"
      actions={
        route.driveId || route.type ? (
          <Button onClick={() => go({ driveId: undefined, path: undefined, type: undefined })}>Search everywhere, any type</Button>
        ) : undefined
      }
    >
      Nothing {scopeName ? `in ${scopeName} ` : ""}is called “{q}”{route.type ? ` (${typeLabel.toLowerCase()})` : ""}. Try fewer letters, or look in Trash: deleted
      things aren't searched.
    </EmptyState>
  );

  return (
    <div className="dv-app__content">
      <header className="dv-app__head">
        <div className="dv-app__loc">
          <h1 className="dv-title dv-app__h1" title={title}>
            {title}
          </h1>
        </div>
        <p className="dv-app__meta">
          {listing.loading || failed || !items.length ? null : (
            <span>
              {plural(items.length, "result")} · {formatSize(sum.bytes)} · {scopeName ? `in ${scopeName}` : "in every drive"}
            </span>
          )}
        </p>
      </header>
      <ItemsView
        commands={
          <>
            <Button icon="search" onClick={() => openDialog({ kind: "palette", query: route.q })}>
              Change search
            </Button>
            <MenuButton icon="filter" label={`Type: ${typeLabel}`} items={typeItems} menuLabel="Type" />
            <MenuButton icon="folder" label={scopeName ? `In ${scopeName}` : "Everywhere"} items={whereItems} menuLabel="Where" />
            <span className="dv-app__grow" />
            <ViewControls />
          </>
        }
        items={items}
        label={q ? `Results for ${q}` : "Search results"}
        mode="flat"
        loading={listing.loading}
        empty={empty}
        showWhere
        selected={selected}
        onSelectionChange={onSelectionChange}
      />
    </div>
  );
}
