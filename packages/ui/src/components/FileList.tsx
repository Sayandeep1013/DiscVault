"use client";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSelectionModel } from "../hooks/useSelectionModel";
import { cx } from "../lib/cx";
import { type FileItem, kindIcon, piecesFor, type SortKey, type SortState, sortItems } from "../lib/files";
import { formatCount, formatDate, formatSize } from "../lib/format";
import { Checkbox } from "./Controls";
import { SkeletonRows } from "./Feedback";
import type { IconName } from "../icons";
import { Icon } from "./Icon";
import { type MenuAnchor, type MenuEntry, MenuPopup } from "./Menu";
import { Avatar } from "./People";
import { PiecesStrip } from "./PiecesStrip";

export type FileColumn = "name" | "pieces" | "size" | "modified" | "uploader" | "more";

const COL_LABEL: Record<FileColumn, string> = {
  name: "Name",
  pieces: "Pieces",
  size: "Size",
  modified: "Added",
  uploader: "Uploaded by",
  more: "Actions",
};
const COL_WIDTH: Record<FileColumn, string> = {
  name: "minmax(180px, 1fr)",
  pieces: "minmax(120px, 230px)",
  size: "78px",
  modified: "120px",
  uploader: "30px",
  more: "32px",
};
const SORTABLE: Partial<Record<FileColumn, SortKey>> = { name: "name", pieces: "pieces", size: "size", modified: "modified" };

/** Shared by FileList and FileGrid. */
export interface FileCollectionProps {
  items: readonly FileItem[];
  /** Accessible name: "Files in Session 1". */
  label: string;
  /** Controlled selection (ids). */
  selected?: ReadonlySet<string>;
  defaultSelected?: Iterable<string>;
  onSelectionChange?: (selected: Set<string>) => void;
  /** Double-click or Enter. */
  onOpen?: (item: FileItem) => void;
  /** F2 on the active item. */
  onRename?: (item: FileItem) => void;
  /** Del with a selection. */
  onDelete?: (items: FileItem[]) => void;
  /** The right-click / Shift+F10 / "…" menu for these items (the selection, or the one under the pointer). */
  menu?: (items: FileItem[]) => MenuEntry[];
  onMenuAction?: (id: string, items: FileItem[]) => void;
  /** Skeleton rows instead of items. */
  loading?: boolean;
  /** Shown when there are no items (an EmptyState). */
  empty?: ReactNode;
  sort?: SortState;
  defaultSort?: SortState;
  onSortChange?: (sort: SortState) => void;
  className?: string;
  style?: CSSProperties;
  /** Extra keys for the host app (Backspace to go up, S to star…), after the list's own. */
  onKeyDown?: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  /**
   * One action shown on each row (and tile) on hover, beside "…", so the main thing to do there is
   * in plain sight: Restore, in Trash. Clicking it calls onMenuAction(id, [item]).
   */
  rowAction?: RowAction;
}

export interface RowAction {
  id: string;
  label: string;
  icon: IconName;
}

export interface FileListProps extends FileCollectionProps {
  columns?: FileColumn[];
  /** Row height in px: 42 (default), 34 when compact. Rows must all be the same height for virtualising. */
  rowHeight?: number;
  /** Rows drawn beyond the visible ones, each way. */
  overscan?: number;
  /** Height assumed before the list is measured (and in tests, where nothing has a size). */
  initialHeight?: number;
  /** Most ticks in a row's piece strip. */
  stripMax?: number;
  now?: Date;
  /** Header text per column: { modified: "Deleted" }. */
  columnLabels?: Partial<Record<FileColumn, string>>;
  /** Track sizes per column: { modified: "minmax(150px, 260px)" }. */
  columnWidths?: Partial<Record<FileColumn, string>>;
}

const HEADER_H = 34;
/** Lists narrower than this (phones) draw one stacked line per item instead of columns. */
const STACK_BELOW = 600;

/** Internal: sorting, selection, menus and keys shared by the list and the grid. */
export function useFileCollection(p: FileCollectionProps) {
  const [ownSort, setOwnSort] = useState<SortState>(p.defaultSort ?? { key: "name", dir: "asc" });
  const sort = p.sort ?? ownSort;
  const setSort = (s: SortState) => {
    if (!p.sort) setOwnSort(s);
    p.onSortChange?.(s);
  };
  const rows = useMemo(() => sortItems(p.items, sort), [p.items, sort]);
  const order = useMemo(() => rows.map((r) => r.id), [rows]);
  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const sel = useSelectionModel({
    order,
    selected: p.selected,
    defaultSelected: p.defaultSelected,
    onSelectionChange: p.onSelectionChange,
  });
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; items: FileItem[]; kb: boolean } | null>(null);
  const active = sel.focus && byId.has(sel.focus) ? sel.focus : null;

  const selectedItems = () => rows.filter((r) => sel.selected.has(r.id));

  const openMenuFor = (item: FileItem | null, anchor: MenuAnchor, kb: boolean) => {
    if (!p.menu) return;
    let targets: FileItem[];
    if (item && !sel.selected.has(item.id)) {
      sel.dispatch({ type: "click", id: item.id });
      targets = [item];
    } else targets = selectedItems();
    if (targets.length === 0) return;
    setMenu({ anchor, items: targets, kb });
  };

  // Touch works like Drive and Files on a phone: a tap opens, a long-press (or the checkbox) selects,
  // and while anything is selected a tap adds or removes. A mouse click still selects.
  const press = useRef<{ type: string; timer: ReturnType<typeof setTimeout> | null; long: boolean; x: number; y: number }>({
    type: "mouse",
    timer: null,
    long: false,
    x: 0,
    y: 0,
  });
  const stopPress = () => {
    if (press.current.timer) clearTimeout(press.current.timer);
    press.current.timer = null;
  };
  useEffect(() => stopPress, []);
  const longPress = (item: FileItem) => {
    stopPress();
    if (press.current.long) return;
    press.current.long = true;
    if (!sel.selected.has(item.id)) sel.dispatch({ type: "toggle", id: item.id });
  };

  const onClickItem = (e: ReactMouseEvent, item: FileItem) => {
    if (press.current.type === "touch") {
      if (press.current.long) {
        press.current.long = false;
        return;
      }
      if (sel.selected.size) sel.dispatch({ type: "toggle", id: item.id });
      else p.onOpen?.(item);
      return;
    }
    sel.dispatch({ type: "click", id: item.id, ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey });
  };

  /** Pointer handlers for a row or a tile: click, double-click, touch, long-press and right-click. */
  const itemProps = (item: FileItem) => ({
    onPointerDown: (e: ReactPointerEvent) => {
      press.current.type = e.pointerType || "mouse";
      press.current.long = false;
      stopPress();
      if (press.current.type !== "touch") return;
      press.current.x = e.clientX;
      press.current.y = e.clientY;
      press.current.timer = setTimeout(() => longPress(item), 500);
    },
    onPointerMove: (e: ReactPointerEvent) => {
      if (press.current.timer && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > 10) stopPress();
    },
    onPointerUp: stopPress,
    onPointerCancel: stopPress,
    onClick: (e: ReactMouseEvent) => onClickItem(e, item),
    onDoubleClick: () => {
      // A tap already opened it.
      if (press.current.type !== "touch") p.onOpen?.(item);
    },
    onContextMenu: (e: ReactMouseEvent) => {
      if (press.current.type === "touch") {
        // Android's long-press: select, as the timer would (iOS never sends this).
        e.preventDefault();
        longPress(item);
        return;
      }
      if (!p.menu) return;
      e.preventDefault();
      openMenuFor(item, { x: e.clientX, y: e.clientY }, false);
    },
  });

  /** Keys common to both views. `step` maps a key to the index to move to (or null). */
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>, step: (key: string, i: number) => number | null, rowEl: () => HTMLElement | null) => {
    if (e.target !== e.currentTarget) return; // keys typed into header buttons stay theirs
    const i = active ? order.indexOf(active) : -1;
    const ctrl = e.ctrlKey || e.metaKey;
    const to = step(e.key, i);
    if (to != null && order.length) {
      e.preventDefault();
      const id = order[Math.max(0, Math.min(order.length - 1, to))] as string;
      sel.dispatch({ type: "move", to: id, shift: e.shiftKey, ctrl });
      return;
    }
    const item = active ? byId.get(active) : undefined;
    if (ctrl && e.key.toLowerCase() === "a") {
      e.preventDefault();
      sel.dispatch({ type: "all" });
    } else if (e.key === " " && item) {
      e.preventDefault();
      sel.dispatch({ type: "space" });
    } else if (e.key === "Enter" && item) {
      e.preventDefault();
      p.onOpen?.(item);
    } else if (e.key === "F2" && item && p.onRename) {
      e.preventDefault();
      p.onRename(item);
    } else if (e.key === "Delete" && sel.selected.size && p.onDelete) {
      e.preventDefault();
      p.onDelete(selectedItems());
    } else if (e.key === "Escape" && sel.selected.size) {
      e.preventDefault();
      sel.dispatch({ type: "clear" });
    } else if ((e.shiftKey && e.key === "F10") || e.key === "ContextMenu") {
      e.preventDefault();
      const el = rowEl();
      const r = el?.getBoundingClientRect();
      openMenuFor(item ?? null, r ? { x: r.left + 40, y: r.top + r.height } : { x: 0, y: 0 }, true);
    } else {
      p.onKeyDown?.(e);
    }
  };

  const menuPopup = (
    <MenuPopup
      open={!!menu}
      anchor={menu?.anchor ?? null}
      items={menu ? (p.menu?.(menu.items) ?? []) : []}
      onAction={(id) => menu && p.onMenuAction?.(id, menu.items)}
      onClose={() => setMenu(null)}
      autoFocus={menu?.kb ? "first" : "menu"}
      label={menu && menu.items.length > 1 ? `${menu.items.length} items` : (menu?.items[0]?.name ?? "Actions")}
    />
  );

  return { rows, order, byId, sort, setSort, sel, active, onClickItem, itemProps, onKey, openMenuFor, menuPopup };
}

/**
 * The file list: sortable columns, row checkboxes, Shift/Ctrl selection, a piece strip per row, and
 * virtualised rows so thousands of files scroll smoothly. One tab stop; the active row is announced
 * with aria-activedescendant.
 */
export function FileList(props: FileListProps) {
  const {
    label,
    columns: wanted = ["name", "pieces", "size", "modified", "uploader", "more"],
    rowHeight: tableRowHeight = 42,
    overscan = 8,
    initialHeight = 560,
    stripMax,
    loading,
    empty,
    className,
    style,
    now,
    rowAction,
  } = props;
  const labelOf = (col: FileColumn) => props.columnLabels?.[col] ?? COL_LABEL[col];
  const widthOf = (col: FileColumn) => props.columnWidths?.[col] ?? (col === "more" && rowAction ? "132px" : COL_WIDTH[col]);
  const c = useFileCollection(props);
  const uid = useId();
  const scroller = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ top: 0, height: initialHeight });
  // 0 until measured (and in tests): the full table.
  const [width, setWidth] = useState(0);
  // A phone-width list: one line per item, the name over "size · date", and "…". No sideways scroll.
  const stacked = width > 0 && width < STACK_BELOW;
  const columns = stacked ? wanted.filter((c) => c === "name" || c === "more") : wanted;
  const rowHeight = stacked ? Math.max(tableRowHeight, 56) : tableRowHeight;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight;
      if (h > 0) setView((v) => (v.height === h ? v : { ...v, height: h }));
      const w = el.clientWidth;
      if (w > 0) setWidth((old) => (old === w ? old : w));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
    // The scroller only exists once loaded.
  }, [loading]);

  const n = c.rows.length;
  const first = Math.max(0, Math.floor(view.top / rowHeight) - overscan);
  const last = Math.min(n, Math.ceil((view.top + view.height) / rowHeight) + overscan);
  const rowId = (id: string) => `${uid}-r-${id}`;
  const activeIndex = c.active ? c.order.indexOf(c.active) : -1;

  // Keep the active row in view when the keyboard moves it.
  useEffect(() => {
    const el = scroller.current;
    if (!el || activeIndex < 0) return;
    const top = HEADER_H + activeIndex * rowHeight;
    const visTop = el.scrollTop + HEADER_H;
    const visBottom = el.scrollTop + (el.clientHeight || view.height);
    if (top < visTop) el.scrollTop = activeIndex * rowHeight;
    else if (top + rowHeight > visBottom) el.scrollTop = top + rowHeight - (el.clientHeight || view.height);
  }, [activeIndex, rowHeight, view.height]);

  const template = `22px ${columns.map(widthOf).join(" ")}`;
  const allState = c.sel.selected.size === 0 ? false : c.sel.selected.size === n ? true : "mixed";

  const step = (key: string, i: number): number | null => {
    const page = Math.max(1, Math.floor(view.height / rowHeight) - 1);
    switch (key) {
      case "ArrowDown":
        return i + 1;
      case "ArrowUp":
        return i < 0 ? 0 : i - 1;
      case "Home":
        return 0;
      case "End":
        return n - 1;
      case "PageDown":
        return i + page;
      case "PageUp":
        return i - page;
      default:
        return null;
    }
  };

  const header = (
    <div role="row" aria-rowindex={1} className="dv-filelist__head" style={{ gridTemplateColumns: template }}>
      <div role="columnheader" className="dv-filelist__hcheck">
        <Checkbox
          checked={allState}
          aria-label={allState === true ? "Deselect all" : "Select all"}
          onChange={(on) => c.sel.dispatch(on ? { type: "all" } : { type: "clear" })}
          tabIndex={-1}
        />
      </div>
      {columns.map((col) => {
        const key = SORTABLE[col];
        const sorted = key && c.sort.key === key;
        const end = col === "size" || col === "pieces";
        return (
          <div
            key={col}
            role="columnheader"
            aria-sort={sorted ? (c.sort.dir === "asc" ? "ascending" : "descending") : undefined}
            className={cx("dv-filelist__hcell", end && "is-end", `is-${col}`)}
          >
            {key ? (
              <button
                type="button"
                className={cx("dv-filelist__sort", sorted && "is-sorted")}
                onClick={() => c.setSort({ key, dir: sorted && c.sort.dir === "asc" ? "desc" : "asc" })}
              >
                {labelOf(col)}
                {sorted ? <Icon name="arrowUp" size={13} className={cx("dv-filelist__arrow", c.sort.dir === "desc" && "is-desc")} /> : null}
              </button>
            ) : col === "uploader" || col === "more" ? (
              <span className="dv-visually-hidden">{labelOf(col)}</span>
            ) : (
              labelOf(col)
            )}
          </div>
        );
      })}
    </div>
  );

  if (loading) {
    return (
      <div className={cx("dv-filelist", className)} style={style}>
        <div className="dv-filelist__head is-static" style={{ gridTemplateColumns: template }} aria-hidden="true">
          <span />
          {columns.map((col) => (
            <span key={col} className={cx("dv-filelist__hcell", (col === "size" || col === "pieces") && "is-end")}>
              {col === "uploader" || col === "more" ? "" : labelOf(col)}
            </span>
          ))}
        </div>
        <SkeletonRows rows={Math.min(12, Math.ceil(initialHeight / rowHeight))} label={`Loading ${label}`} />
      </div>
    );
  }

  const visible = c.rows.slice(first, last);
  return (
    <div className={cx("dv-filelist", className)} style={style}>
      <div
        ref={scroller}
        // Empty: no grid (a grid needs rows), only the empty state, in a group with the same name.
        role={n ? "grid" : "group"}
        aria-label={label}
        aria-multiselectable={n ? "true" : undefined}
        aria-rowcount={n ? n + 1 : undefined}
        aria-colcount={n ? columns.length + 1 : undefined}
        aria-activedescendant={c.active && activeIndex >= first && activeIndex < last ? rowId(c.active) : undefined}
        tabIndex={0}
        className="dv-filelist__scroller"
        onScroll={(e) => {
          const top = e.currentTarget.scrollTop;
          setView((v) => (v.top === top ? v : { ...v, top }));
        }}
        onFocus={(e) => {
          if (e.target === e.currentTarget && !c.active && c.order[0]) c.sel.setFocus(c.order[0]);
        }}
        onKeyDown={(e) =>
          c.onKey(e, step, () => (c.active ? document.getElementById(rowId(c.active)) : null))
        }
      >
        {/* Column headers over nothing are noise: an empty list shows only its empty state. */}
        {n === 0 ? null : header}
        {n === 0 ? (
          <div className="dv-filelist__empty">{empty}</div>
        ) : (
          <div role="rowgroup" className="dv-filelist__body" style={{ height: n * rowHeight }}>
            {visible.map((item, k) => {
              const i = first + k;
              const isSel = c.sel.selected.has(item.id);
              const pieces = piecesFor(item);
              return (
                <div
                  key={item.id}
                  id={rowId(item.id)}
                  role="row"
                  aria-rowindex={i + 2}
                  aria-selected={isSel}
                  className={cx("dv-row", isSel && "is-selected", c.active === item.id && "is-active")}
                  style={{ gridTemplateColumns: template, height: rowHeight, transform: `translateY(${i * rowHeight}px)` }}
                  {...c.itemProps(item)}
                >
                  <div role="gridcell" className="dv-row__check">
                    {/* biome-ignore lint/a11y/useKeyWithClickEvents: Space toggles from the keyboard */}
                    <span
                      className={cx("dv-cbox", isSel && "is-on")}
                      aria-hidden="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        c.sel.dispatch({ type: "toggle", id: item.id });
                        (e.currentTarget.closest("[role=grid]") as HTMLElement | null)?.focus({ preventScroll: true });
                      }}
                    >
                      <Icon name="check" size={13} />
                    </span>
                  </div>
                  {columns.map((col) => (
                    <div key={col} role="gridcell" className={cx("dv-row__cell", `is-${col}`)}>
                      {cell(col, item, pieces, {
                        stripMax,
                        now,
                        stacked,
                        hasMenu: !!props.menu,
                        onMore: (e) => {
                          e.stopPropagation();
                          c.openMenuFor(item, e.currentTarget, false);
                        },
                        rowAction,
                        onRowAction: (e) => {
                          e.stopPropagation();
                          if (rowAction) props.onMenuAction?.(rowAction.id, [item]);
                        },
                      })}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {c.menuPopup}
    </div>
  );
}

interface CellOpts {
  stripMax: number | undefined;
  now: Date | undefined;
  /** Phone width: the size and date go under the name. */
  stacked: boolean;
  hasMenu: boolean;
  onMore: (e: ReactMouseEvent<HTMLElement>) => void;
  rowAction: RowAction | undefined;
  onRowAction: (e: ReactMouseEvent<HTMLElement>) => void;
}

/** "2.8 GB · 14 Dec", the second line of a stacked row. */
function subLine(item: FileItem, now: Date | undefined): string {
  const date = item.dateText ?? (item.modified != null ? formatDate(item.modified, now) : "");
  return [item.size != null ? formatSize(item.size) : "", date].filter(Boolean).join(" · ");
}

function cell(col: FileColumn, item: FileItem, pieces: number, { stripMax, now, stacked, hasMenu, onMore, rowAction, onRowAction }: CellOpts): ReactNode {
  switch (col) {
    case "name":
      return (
        <span className="dv-row__name">
          <span className={cx("dv-ti", `dv-ti--${item.kind}`)}>
            <Icon name={kindIcon[item.kind]} size={item.kind === "folder" ? 19 : 16} />
          </span>
          {stacked ? (
            <span className="dv-row__two">
              <span className="dv-row__nm" title={item.name}>
                {item.name}
              </span>
              <span className="dv-row__sub">{subLine(item, now)}</span>
            </span>
          ) : (
            <span className="dv-row__nm" title={item.name}>
              {item.name}
            </span>
          )}
          {item.starred ? (
            <span className="dv-row__star" role="img" aria-label="Starred">
              <Icon name="starFill" size={14} />
            </span>
          ) : null}
        </span>
      );
    case "pieces":
      if (item.kind === "folder")
        return (
          <span className="dv-row__strip">
            {item.files ? <PiecesStrip variant="blocks" total={item.files} max={stripMax ? Math.round(stripMax * 0.6) : 30} /> : null}
            <span className="dv-row__pn">{item.files ? formatCount(item.pieces ?? 0) : ""}</span>
          </span>
        );
      return (
        <span className="dv-row__strip">
          <PiecesStrip
            variant="ticks"
            total={pieces}
            states={item.pieceStates}
            max={stripMax ?? 36}
            label={`${formatCount(pieces)} pieces of up to 9 MB`}
          />
          <span className="dv-row__pn">{formatCount(pieces)}</span>
        </span>
      );
    case "size":
      return <span className="dv-row__size">{item.size != null ? formatSize(item.size) : ""}</span>;
    case "modified":
      return (
        <span className="dv-row__date" title={item.dateText}>
          {item.dateText ?? (item.modified != null ? formatDate(item.modified, now) : "")}
        </span>
      );
    case "uploader":
      return item.uploader && item.kind !== "folder" ? <Avatar name={item.uploader.name} color={item.uploader.color} size={22} /> : null;
    case "more":
      return (
        <>
          {rowAction ? (
            // Also in the menu and the selection bar; this puts it in plain sight on the row.
            <button type="button" tabIndex={-1} className="dv-row__act" aria-label={`${rowAction.label} ${item.name}`} onClick={onRowAction}>
              <Icon name={rowAction.icon} size={15} />
              <span aria-hidden="true">{rowAction.label}</span>
            </button>
          ) : null}
          {hasMenu ? (
            // Not a tab stop (the list is one); keyboard users press Shift+F10 on the row. Touch and
            // screen readers reach it, and it's always drawn where there's no hover.
            <button type="button" tabIndex={-1} aria-label={`More actions for ${item.name}`} className="dv-row__more" onClick={onMore}>
              <Icon name="more" size={16} />
            </button>
          ) : null}
        </>
      );
  }
}
