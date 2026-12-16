"use client";
import { type CSSProperties, useId, useRef } from "react";
import { cx } from "../lib/cx";
import { type FileItem, kindIcon, piecesFor } from "../lib/files";
import { formatSize, plural } from "../lib/format";
import { SkeletonRows } from "./Feedback";
import { type FileCollectionProps, useFileCollection } from "./FileList";
import { Icon } from "./Icon";

export interface FileGridProps extends FileCollectionProps {
  /** Smallest tile width in px; the grid fits as many columns as it can. */
  tileWidth?: number;
}

function hueOf(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 33 + name.charCodeAt(i)) % 360;
  return h;
}

function Thumb({ item }: { item: FileItem }) {
  if (item.thumbnail) {
    return (
      <span className="dv-thumb has-img">
        <img src={item.thumbnail} alt="" loading="lazy" />
        {item.kind === "video" ? (
          <span className="dv-thumb__play">
            <Icon name="play" size={18} />
          </span>
        ) : null}
      </span>
    );
  }
  if (item.kind === "video")
    return (
      <span className="dv-thumb dv-thumb--video">
        <span className="dv-thumb__play">
          <Icon name="play" size={18} />
        </span>
      </span>
    );
  if (item.kind === "image")
    return <span className="dv-thumb dv-thumb--image" style={{ "--dv-h": hueOf(item.name) } as CSSProperties} />;
  return (
    <span className={cx("dv-thumb", `dv-thumb--${item.kind}`)}>
      <Icon name={kindIcon[item.kind]} size={34} />
    </span>
  );
}

/**
 * The grid view: tiles with a preview, name and size. Same selection, menu and keys as FileList;
 * the arrows move in two dimensions. Not virtualised: use the list for very large folders.
 */
export function FileGrid(props: FileGridProps) {
  const { label, tileWidth = 170, loading, empty, className, style } = props;
  const c = useFileCollection(props);
  const uid = useId();
  const box = useRef<HTMLDivElement | null>(null);
  const tileId = (id: string) => `${uid}-t-${id}`;

  // Up and Down go by what's on screen: the nearest tile in the row above or below, so moving
  // from Folders to Files (which can have a different number of columns) lands under the pointer.
  const vertical = (i: number, dir: 1 | -1): number => {
    const el = box.current;
    const id = c.order[i];
    const tiles = Array.from(el?.querySelectorAll<HTMLElement>("[role=option]") ?? []);
    const from = id ? tiles.find((t) => t.id === tileId(id)) : undefined;
    if (!from) return i < 0 ? 0 : i;
    const at = from.getBoundingClientRect();
    const rows = tiles
      .map((t) => ({ t, r: t.getBoundingClientRect() }))
      .filter(({ r }) => (dir > 0 ? r.top >= at.bottom - 1 : r.bottom <= at.top + 1));
    if (!rows.length) return i;
    const edge = dir > 0 ? Math.min(...rows.map(({ r }) => r.top)) : Math.max(...rows.map(({ r }) => r.top));
    const row = rows.filter(({ r }) => Math.abs(r.top - edge) < 2);
    const best = row.reduce((a, b) => (Math.abs(b.r.left - at.left) < Math.abs(a.r.left - at.left) ? b : a));
    const k = c.order.findIndex((oid) => tileId(oid) === best.t.id);
    return k < 0 ? i : k;
  };

  if (loading) return <SkeletonRows rows={6} label={`Loading ${label}`} />;
  if (c.rows.length === 0) return <div className="dv-filegrid__empty">{empty}</div>;

  const folders = c.rows.filter((r) => r.kind === "folder");
  const files = c.rows.filter((r) => r.kind !== "folder");

  const tile = (item: FileItem) => {
    const isSel = c.sel.selected.has(item.id);
    const folder = item.kind === "folder";
    return (
      <div
        key={item.id}
        id={tileId(item.id)}
        role="option"
        aria-selected={isSel}
        className={cx(
          "dv-tile",
          folder && "is-folder",
          isSel && "is-selected",
          c.active === item.id && "is-active",
          props.menu && "has-more",
          c.dropOn === item.id && "is-drop"
        )}
        {...c.itemProps(item)}
      >
        {folder ? null : <Thumb item={item} />}
        <span className="dv-tile__meta">
          <span className={cx("dv-ti", `dv-ti--${item.kind}`)}>
            <Icon name={kindIcon[item.kind]} size={folder ? 18 : 15} />
          </span>
          <span className="dv-tile__nm" title={item.name}>
            {item.name}
          </span>
          {item.starred ? (
            <span className="dv-row__star" role="img" aria-label="Starred">
              <Icon name="starFill" size={13} />
            </span>
          ) : null}
          {props.menu ? (
            // The same menu as a right-click, in plain sight (always drawn where there's no hover).
            <button
              type="button"
              tabIndex={-1}
              className="dv-tile__more"
              aria-label={`More actions for ${item.name}`}
              onClick={(e) => {
                e.stopPropagation();
                c.openMenuFor(item, e.currentTarget, false);
              }}
            >
              <Icon name="more" size={16} />
            </button>
          ) : null}
        </span>
        {folder ? null : (
          <span className="dv-tile__sub">
            {item.size != null ? formatSize(item.size) : ""} · {plural(piecesFor(item), "piece")}
          </span>
        )}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: Space toggles from the keyboard */}
        <span
          className={cx("dv-cbox", "dv-tile__check", isSel && "is-on")}
          aria-hidden="true"
          onClick={(e) => {
            e.stopPropagation();
            c.sel.dispatch({ type: "toggle", id: item.id });
            box.current?.focus({ preventScroll: true });
          }}
        >
          <Icon name="check" size={13} />
        </span>
        {props.rowAction ? (
          <button
            type="button"
            tabIndex={-1}
            className="dv-tile__act"
            aria-label={`${props.rowAction.label} ${item.name}`}
            title={props.rowAction.label}
            onClick={(e) => {
              e.stopPropagation();
              if (props.rowAction) props.onMenuAction?.(props.rowAction.id, [item]);
            }}
          >
            <Icon name={props.rowAction.icon} size={15} />
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <div className={cx("dv-filegrid", className)} style={{ "--dv-tile-w": `${tileWidth}px`, ...style } as CSSProperties}>
      <div
        ref={box}
        role="listbox"
        aria-label={label}
        aria-multiselectable="true"
        aria-activedescendant={c.active ? tileId(c.active) : undefined}
        tabIndex={0}
        className="dv-filegrid__box"
        onFocus={(e) => {
          if (e.target === e.currentTarget && !c.active && c.order[0]) c.sel.setFocus(c.order[0]);
        }}
        onClick={c.onBackgroundClick}
        onKeyDown={(e) =>
          c.onKey(
            e,
            (key, i) => {
              switch (key) {
                case "ArrowRight":
                  return i + 1;
                case "ArrowLeft":
                  return i < 0 ? 0 : i - 1;
                case "ArrowDown":
                  return i < 0 ? 0 : vertical(i, 1);
                case "ArrowUp":
                  return i < 0 ? 0 : vertical(i, -1);
                case "Home":
                  return 0;
                case "End":
                  return c.rows.length - 1;
                default:
                  return null;
              }
            },
            () => (c.active ? document.getElementById(tileId(c.active)) : null)
          )
        }
      >
        {folders.length ? (
          <div role="group" aria-label="Folders">
            <div className="dv-filegrid__h" aria-hidden="true">
              Folders
            </div>
            <div className="dv-filegrid__grid is-folders" role="presentation">
              {folders.map(tile)}
            </div>
          </div>
        ) : null}
        {files.length ? (
          <div role="group" aria-label="Files">
            <div className="dv-filegrid__h" aria-hidden="true">
              Files
            </div>
            <div className="dv-filegrid__grid" role="presentation">
              {files.map(tile)}
            </div>
          </div>
        ) : null}
      </div>
      {c.menuPopup}
    </div>
  );
}
