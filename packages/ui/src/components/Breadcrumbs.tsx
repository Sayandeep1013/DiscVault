"use client";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from "react";
import { useHotkey } from "../hooks/useHotkey";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import { Icon } from "./Icon";
import { MenuPopup } from "./Menu";

export interface Crumb {
  id: string;
  label: string;
  icon?: IconName;
}

export interface BreadcrumbsProps {
  /** From the drive down to the current folder; the last one is where you are. */
  items: Crumb[];
  onNavigate: (id: string) => void;
  /** More than this many crumbs: the middle ones fold into "…", which opens a menu. */
  maxVisible?: number;
  /**
   * Explorer's address editing: Alt+D (or a click on the empty space after the last crumb) turns the
   * trail into a text field holding the path. Enter calls onSubmitPath, Escape puts the crumbs back.
   */
  editable?: boolean;
  onSubmitPath?: (path: string) => void;
  /** Joins labels in the editable path. Default " / ". */
  separator?: string;
  size?: "s" | "m";
  className?: string;
}

export function Breadcrumbs({
  items,
  onNavigate,
  maxVisible = 4,
  editable,
  onSubmitPath,
  separator = " / ",
  size = "m",
  className,
}: BreadcrumbsProps) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const moreBtn = useRef<HTMLButtonElement | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);

  const path = items.map((c) => c.label).join(separator);
  const startEdit = () => {
    setText(path);
    setEditing(true);
  };
  useHotkey("Alt+D", startEdit, !!editable && !editing);
  useEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    }
  }, [editing]);

  if (editing) {
    const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") {
        e.preventDefault();
        setEditing(false);
        onSubmitPath?.(text.trim());
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setEditing(false);
      }
    };
    return (
      <div className={cx("dv-crumbs", "is-editing", size === "s" && "dv-crumbs--s", className)}>
        <Icon name="folderOpen" size={16} className="dv-crumbs__edit-icon" />
        <input
          ref={input}
          className="dv-crumbs__input"
          aria-label="Location"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
          onKeyDown={onKey}
          onBlur={() => setEditing(false)}
        />
      </div>
    );
  }

  const tooMany = items.length > maxVisible;
  const head = tooMany ? items.slice(0, 1) : items;
  const hidden = tooMany ? items.slice(1, items.length - (maxVisible - 2)) : [];
  const tail = tooMany ? items.slice(items.length - (maxVisible - 2)) : [];

  const crumb = (c: Crumb, last: boolean) => (
    <li key={c.id} className="dv-crumbs__li">
      {last ? (
        <span className="dv-crumb is-current" aria-current="page" title={c.label}>
          {c.icon ? <Icon name={c.icon} size={16} /> : null}
          <span className="dv-crumb__text">{c.label}</span>
        </span>
      ) : (
        <button type="button" className="dv-crumb" onClick={() => onNavigate(c.id)} title={c.label}>
          {c.icon ? <Icon name={c.icon} size={16} /> : null}
          <span className="dv-crumb__text">{c.label}</span>
        </button>
      )}
      {last ? null : (
        <span className="dv-crumbs__sep" aria-hidden="true">
          <Icon name="chevRight" size={14} />
        </span>
      )}
    </li>
  );

  return (
    <nav
      ref={navRef}
      aria-label="Breadcrumb"
      className={cx("dv-crumbs", size === "s" && "dv-crumbs--s", className)}
      onClick={(e) => {
        // Explorer habit: clicking the empty space after the trail edits the location.
        if (editable && e.target === e.currentTarget) startEdit();
      }}
      title={editable ? "Alt+D to type a location" : undefined}
    >
      <ol className="dv-crumbs__ol">
        {head.map((c, i) => crumb(c, !tooMany && i === items.length - 1))}
        {tooMany ? (
          <li className="dv-crumbs__li">
            <button
              ref={moreBtn}
              type="button"
              className="dv-crumb dv-crumb--more"
              aria-label={`${hidden.length} more folders`}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((o) => !o)}
            >
              …
            </button>
            <span className="dv-crumbs__sep" aria-hidden="true">
              <Icon name="chevRight" size={14} />
            </span>
            <MenuPopup
              open={moreOpen}
              anchor={moreBtn.current}
              onClose={() => setMoreOpen(false)}
              label="Folders above"
              items={hidden.map((c) => ({ id: c.id, label: c.label, icon: c.icon ?? "folder", onSelect: () => onNavigate(c.id) }))}
              returnFocus={moreBtn.current}
            />
          </li>
        ) : null}
        {tail.map((c, i) => crumb(c, i === tail.length - 1))}
      </ol>
    </nav>
  );
}
