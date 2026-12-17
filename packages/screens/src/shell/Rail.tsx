"use client";
import { type Drive, type DriveFolder, indexFolders } from "@discvault/drive";
import {
  ariaKeys,
  Avatar,
  Badge,
  cx,
  DiscMark,
  formatSize,
  Icon,
  type IconName,
  initials,
  MenuPopup,
  type PieceState,
  PiecesStrip,
  piecesOf,
  plural,
  Skeleton,
  Tree,
  type TreeNode,
  type MenuEntry,
} from "@discvault/ui";
import { type KeyboardEvent, type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { useActions } from "../app/actions";
import { useAccounts, useAllAccounts, useDrive, useFolders } from "../app/context";
import { useKeys } from "../app/keys";
import type { Route, ViewName } from "../app/routes";

export function driveSub(d: Drive): string {
  if (d.id === "other") return "Files in no drive";
  return `${d.role === "owner" ? "Yours" : "Shared with you"}, ${formatSize(d.totalBytes)}`;
}

function DriveGlyph({ drive }: { drive: Drive }) {
  return <span className={cx("dv-app__glyph", drive.role === "owner" && "is-own")}>{initials(drive.name)}</span>;
}

/** The menu of accounts: each signed-in one (avatar, tick on the active), All accounts, add and sign out. */
export function useAccountMenu(): MenuEntry[] {
  const { nav } = useDrive();
  const route = nav.route;
  const actions = useActions();
  const { multi, accounts, many } = useAccounts();
  const { backend } = useDrive();
  if (!multi) return [];
  const active = accounts.find((a) => a.active);
  return [
    { type: "heading", label: "Signed in" },
    ...accounts.map(
      (a): MenuEntry => ({
        id: `account:${a.id}`,
        label: a.name,
        sub: a.active && route.view !== "all" ? "Using now" : a.hasDrives ? undefined : "No drives yet",
        lead: <Avatar name={a.name} src={a.avatarUrl ?? undefined} size={26} decorative />,
        checked: a.active && route.view !== "all",
        onSelect: () => void actions.switchTo(a.id),
      })
    ),
    ...(many
      ? [
          {
            id: "all-accounts",
            label: "All accounts",
            sub: "Every account's drives together",
            icon: "users" as const,
            lead: (
              <span className="dv-app__all-av" aria-hidden="true">
                <Icon name="users" size={15} />
              </span>
            ),
            checked: route.view === "all",
            onSelect: () => nav.go({ view: "all" }),
          },
        ]
      : []),
    { type: "separator" },
    ...(backend.addAccount ? [{ id: "add-account", label: "Add another account", icon: "userPlus" as const, onSelect: () => void actions.addAccount() }] : []),
    { id: "manage-accounts", label: "Manage accounts", icon: "settings" as const, onSelect: () => nav.go({ view: "settings", section: "accounts" }) },
    ...(many && active
      ? [
          { type: "separator" as const },
          { id: "signout-one", label: `Sign out of ${active.name}`, icon: "logout" as const, onSelect: () => actions.signOutAccount(active.id) },
          { id: "signout-all", label: "Sign out of all accounts", icon: "logout" as const, onSelect: () => void actions.signOut() },
        ]
      : []),
  ];
}

/** Which account the drive acts as, and the way to another (desktop, several accounts). Hidden on one-account backends. */
function AccountSwitcher() {
  const { me, nav } = useDrive();
  const { multi, accounts, many } = useAccounts();
  const items = useAccountMenu();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement | null>(null);
  if (!multi) return null;
  if (!me) {
    // Between accounts (a switch is loading): keep the row, so the sidebar doesn't jump.
    return (
      <div className="dv-app__acct is-loading" aria-hidden="true">
        <Skeleton width={24} height={24} radius={12} />
        <span className="dv-app__acct-t">
          <Skeleton width="55%" height={9} />
        </span>
      </div>
    );
  }
  const all = nav.route.view === "all";
  return (
    <>
      <button
        ref={btn}
        type="button"
        className="dv-app__acct"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account: ${all ? "All accounts" : me.name}. Switch account`}
        onClick={() => setOpen((o) => !o)}
      >
        {all ? (
          <span className="dv-app__all-av" aria-hidden="true">
            <Icon name="users" size={14} />
          </span>
        ) : (
          <Avatar name={me.name} src={me.avatarUrl ?? undefined} size={24} decorative />
        )}
        <span className="dv-app__acct-t">
          <b>{all ? "All accounts" : me.name}</b>
          <span>{many ? plural(accounts.length, "account") + " signed in" : "Add another account"}</span>
        </span>
        <Icon name="chevUpDown" size={15} />
      </button>
      <MenuPopup open={open} anchor={btn.current} onClose={() => setOpen(false)} label="Accounts" returnFocus={btn.current} items={items} />
    </>
  );
}

function DriveSwitcher({ drive, drives }: { drive: Drive | undefined; drives: Drive[] | undefined }) {
  const { nav, openDialog, drivesError, reloadDrives } = useDrive();
  const allView = nav.route.view === "all";
  const everything = useAllAccounts();
  const { accounts } = useAccounts();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement | null>(null);
  if (!drives && drivesError) {
    // The list didn't come: say so and offer another try, never a skeleton that waits forever.
    return (
      <button type="button" className="dv-app__drive is-error" onClick={reloadDrives} title="Try loading your drives again">
        <span className="dv-app__glyph" aria-hidden="true">
          <Icon name="warn" size={16} />
        </span>
        <span className="dv-app__drive-t">
          <b>Drives didn't load</b>
          <span>Try again</span>
        </span>
        <Icon name="refresh" size={16} />
      </button>
    );
  }
  if (!drives) {
    return (
      <div className="dv-app__drive is-loading" aria-hidden="true">
        <Skeleton width={32} height={32} radius={9} />
        <span className="dv-app__drive-t">
          <Skeleton width="70%" height={10} />
          <Skeleton width="45%" height={8} />
        </span>
      </div>
    );
  }
  const listed = drives.filter((d) => d.id !== "other");
  const mine = drives.filter((d) => d.role === "owner");
  const shared = drives.filter((d) => d.role !== "owner");
  const go = (d: Drive) => nav.go({ view: "drive", driveId: d.id, path: [] });
  return (
    <>
      <button
        ref={btn}
        type="button"
        className="dv-app__drive"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        title={drive ? "Switch drive" : "Open a drive"}
      >
        {allView ? (
          <>
            <span className="dv-app__glyph" aria-hidden="true">
              <Icon name="users" size={17} />
            </span>
            <span className="dv-app__drive-t">
              <b>All accounts</b>
              <span>
                {plural(accounts.length, "account")}
                {everything.data ? `, ${plural(everything.data.drives.filter((d) => d.id !== "other").length, "drive")}` : ""}
              </span>
            </span>
          </>
        ) : drive ? (
          <>
            <DriveGlyph drive={drive} />
            <span className="dv-app__drive-t">
              <b>{drive.name}</b>
              <span>{driveSub(drive)}</span>
            </span>
          </>
        ) : (
          // Recent, Starred, Shared and Trash span every drive.
          <>
            <span className="dv-app__glyph" aria-hidden="true">
              <Icon name="drive" size={17} />
            </span>
            <span className="dv-app__drive-t">
              <b>All drives</b>
              <span>
                {listed.length
                  ? `${plural(listed.length, "drive")}, ${formatSize(listed.reduce((n, d) => n + d.totalBytes, 0))}`
                  : "None yet"}
              </span>
            </span>
          </>
        )}
        <Icon name="chevUpDown" size={16} />
      </button>
      <MenuPopup
        open={open}
        anchor={btn.current}
        onClose={() => setOpen(false)}
        label="Drives"
        returnFocus={btn.current}
        items={[
          ...(mine.length ? [{ type: "heading" as const, label: "Your drives" }] : []),
          ...mine.map((d) => ({
            id: `drive:${d.id}`,
            label: d.name,
            icon: "drive" as IconName,
            checked: d.id === drive?.id,
            onSelect: () => go(d),
          })),
          ...(shared.length ? [{ type: "heading" as const, label: "Shared with you" }] : []),
          ...shared.map((d) => ({
            id: `drive:${d.id}`,
            label: d.name,
            icon: "users" as IconName,
            checked: d.id === drive?.id,
            onSelect: () => go(d),
          })),
          ...(drives.length ? [{ type: "separator" as const }] : []),
          { id: "join", label: "Join a drive with a link…", icon: "link", onSelect: () => openDialog({ kind: "join" }) },
        ]}
      />
    </>
  );
}

function toNodes(index: ReturnType<typeof indexFolders>, parent: string, uploading: Set<string>): TreeNode[] {
  return (index.children.get(parent) ?? []).map((f) => {
    const kids = toNodes(index, f.id, uploading);
    return {
      id: f.id,
      label: f.name,
      icon: "folder",
      iconOpen: "folderOpen",
      children: kids.length ? kids : undefined,
      meta: uploading.has(f.path.toLowerCase()) ? (
        <span className="dv-app__up" role="img" aria-label="Uploading">
          <Icon name="upload" size={13} />
        </span>
      ) : undefined,
    };
  });
}

function FolderTree({ drive, current }: { drive: Drive; current: DriveFolder | null }) {
  const { nav, transfers } = useDrive();
  const folders = useFolders(drive.id);
  const index = useMemo(() => indexFolders(folders.data ?? []), [folders.data]);
  // Folders with uploads going into them (or below them) show an arrow, as in the mockup.
  const uploading = useMemo(() => {
    const s = new Set<string>();
    for (const t of transfers) {
      if (t.direction !== "up" || t.driveId !== drive.id || (t.status !== "running" && t.status !== "queued")) continue;
      const parts = t.folder.split("/").filter(Boolean);
      for (let i = 1; i <= parts.length; i++) s.add(parts.slice(0, i).join("/").toLowerCase());
    }
    return s;
  }, [transfers, drive.id]);
  const nodes = useMemo(() => toNodes(index, "", uploading), [index, uploading]);
  const [expanded, setExpanded] = useState<string[]>([]);
  // Open the way down to the current folder whenever it changes.
  useEffect(() => {
    if (!current) return;
    const need: string[] = [];
    let p = current.parentId ? index.byId.get(current.parentId) : undefined;
    while (p) {
      need.push(p.id);
      p = p.parentId ? index.byId.get(p.parentId) : undefined;
    }
    if (current.id && index.children.get(current.id)?.length) need.push(current.id);
    setExpanded((e) => (need.every((id) => e.includes(id)) ? e : [...new Set([...e, ...need])]));
  }, [current, index]);

  if (folders.loading) {
    return (
      <div className="dv-app__tree-skel" aria-hidden="true">
        {[62, 48, 70, 55].map((w, i) => (
          <Skeleton key={w} width={`${w}%`} height={9} index={i} />
        ))}
      </div>
    );
  }
  if (folders.error && !folders.data) {
    return (
      <button type="button" className="dv-app__tree-err" onClick={folders.reload}>
        <Icon name="warn" size={14} /> Folders didn't load. Try again
      </button>
    );
  }
  if (!nodes.length) return null;
  return (
    <Tree
      label={`Folders in ${drive.name}`}
      nodes={nodes}
      selectedId={current?.id ?? null}
      expanded={expanded}
      onExpandedChange={setExpanded}
      onSelect={(id) => {
        const f = index.byId.get(id);
        if (f) nav.go({ view: "drive", driveId: drive.id, path: f.path.split("/") });
      }}
    />
  );
}

/** What Tab can reach in the drawer, in order. */
function focusables(el: HTMLElement | null): HTMLElement[] {
  if (!el) return [];
  return Array.from(el.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter(
    (n) => n.tabIndex >= 0 && !n.closest("[inert]") && n.getAttribute("aria-hidden") !== "true"
  );
}

/**
 * A real link (new tab, middle-click, copy address) that stays in the app on a plain click: the
 * browser handles modified and middle clicks itself.
 */
function followLink(e: MouseEvent<HTMLAnchorElement>, go: () => void) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  go();
}

const PLACES: Array<[ViewName, IconName, string]> = [
  ["recent", "clock", "Recent"],
  ["starred", "star", "Starred"],
  ["shared", "users", "Shared with me"],
  ["trash", "trash", "Trash"],
];

export interface RailProps {
  drive: Drive | undefined;
  folder: DriveFolder | null;
  route: Route;
  trashCount?: number;
  open?: boolean;
  onNavigate?: () => void;
  /** Escape in the open drawer. */
  onClose?: () => void;
}

export function Rail({ drive, folder, route, trashCount, open, onNavigate, onClose }: RailProps) {
  const { nav, drives, transfers, setPanel } = useDrive();
  const keys = useKeys();
  const aside = useRef<HTMLElement | null>(null);
  // The phone drawer is modal: focus goes in (to where you are), Tab stays inside, Escape closes it.
  useEffect(() => {
    if (!open) return;
    const el = aside.current;
    const first = el?.querySelector<HTMLElement>('[aria-current="page"], [aria-selected="true"][role="treeitem"]') ?? focusables(el)[0];
    first?.focus({ preventScroll: true });
  }, [open]);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose?.();
    } else if (e.key === "Tab") {
      const all = focusables(aside.current);
      const first = all[0];
      const last = all[all.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  const atTop = route.view === "drive" && !!drive && route.path.length === 0;
  const active = transfers.filter((t) => t.status === "running" || t.status === "queued");
  const failed = transfers.filter((t) => t.status === "failed");
  // Stopped when the app closed: they wait for Resume (the card opens the panel that has it).
  const paused = transfers.filter((t) => t.status === "paused");
  const ups = transfers.filter((t) => t.direction === "up" && t.status !== "cancelled");
  const batch = active[0]?.batchId;
  const inBatch = batch ? transfers.filter((t) => t.batchId === batch) : [];
  const batchDone = inBatch.filter((t) => t.status === "done").length;
  const root = inBatch[0]?.folder.split("/")[0] || inBatch[0]?.name;
  // The uploads as one reel: sent frames solid, the one in flight breathes, the rest wait. Past 64 pieces
  // a frame stands for several; the count beside it is exact.
  const piecesAll = ups.reduce((s, t) => s + (t.pieces || piecesOf(t.size)), 0);
  const piecesSent = ups.reduce((s, t) => s + Math.min(t.piecesDone, t.pieces || piecesOf(t.size)), 0);
  const frames = Math.min(64, piecesAll);
  const sentFrames = piecesAll ? Math.floor((frames * piecesSent) / piecesAll) : 0;
  const reel: PieceState[] = Array.from({ length: frames }, (_, i) =>
    i < sentFrames ? "done" : i > sentFrames ? "pending" : active.length ? "active" : failed.length ? "failed" : paused.length ? "pending" : "done"
  );

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: closes the narrow-screen drawer after a pick
    <aside
      ref={aside}
      className={cx("dv-app__rail", open && "is-open")}
      data-surface="rail"
      aria-label="Drives and folders"
      role={open ? "dialog" : undefined}
      aria-modal={open || undefined}
      onKeyDown={onKeyDown}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("a, button, [role=treeitem]") && !(e.target as HTMLElement).closest("[aria-haspopup]")) onNavigate?.();
      }}
    >
      <div className="dv-app__brand">
        <DiscMark size={28} variant="reverse" />
        <span>DiscVault</span>
      </div>
      <AccountSwitcher />
      <DriveSwitcher drive={drive} drives={drives} />
      <div className="dv-app__scroll">
        {drive ? (
          <nav className="dv-app__nav" aria-label="This drive">
            <a
              href={nav.href({ view: "drive", driveId: drive.id, path: [] })}
              className={cx("dv-nav-item", atTop && "is-current")}
              aria-current={atTop ? "page" : undefined}
              onClick={(e) => followLink(e, () => nav.go({ view: "drive", driveId: drive.id, path: [] }))}
            >
              <Icon name="home" size={18} />
              <span>All files</span>
            </a>
          </nav>
        ) : null}
        <div className="dv-app__tree">{drive ? <FolderTree drive={drive} current={folder} /> : null}</div>
        <div className="dv-app__sep" />
        <nav className="dv-app__nav" aria-label="Views">
          {PLACES.map(([view, icon, label]) => {
            const here = route.view === view;
            return (
              <a
                key={view}
                href={nav.href({ view })}
                className={cx("dv-nav-item", here && "is-current")}
                aria-current={here ? "page" : undefined}
                onClick={(e) => followLink(e, () => nav.go({ view }))}
              >
                <Icon name={icon} size={18} />
                <span>{label}</span>
                {view === "trash" && trashCount ? <span className="dv-nav-item__count">{trashCount}</span> : null}
              </a>
            );
          })}
        </nav>
      </div>
      {transfers.length ? (
        <button type="button" className="dv-app__tr" onClick={() => setPanel("transfers")} aria-keyshortcuts={ariaKeys(keys.transfers)}>
          <span className="dv-app__tr-top">
            {active.length ? plural(active.length, "transfer") : failed.length || paused.length ? "Transfers" : "Transfers done"}
            {failed.length || paused.length ? (
              <Badge tone="marigold">{failed.length + paused.length} need you</Badge>
            ) : piecesAll ? (
              <span className="dv-app__tr-count">
                {piecesSent.toLocaleString("en-GB")} of {piecesAll.toLocaleString("en-GB")}
              </span>
            ) : null}
          </span>
          <span className="dv-app__tr-name">
            {active.length && root
              ? `${root}, ${batchDone} of ${plural(inBatch.length, "file")}`
              : failed.length
                ? `${plural(failed.length, "file")} couldn't go up`
                : paused.length
                  ? `${plural(paused.length, "transfer")} stopped. Resume`
                  : `${plural(transfers.filter((t) => t.status === "done").length, "file")} done`}
          </span>
          {frames ? (
            active.length || failed.length || paused.length ? (
              <PiecesStrip states={reel} max={64} label={`${piecesSent.toLocaleString("en-GB")} of ${plural(piecesAll, "piece")} sent`} />
            ) : (
              <PiecesStrip total={frames} max={64} label={`${plural(piecesAll, "piece")} sent`} />
            )
          ) : null}
        </button>
      ) : null}
    </aside>
  );
}
