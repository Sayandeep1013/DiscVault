"use client";
import { type KeyboardEvent as ReactKeyboardEvent, type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useHotkey } from "../hooks/useHotkey";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import { IconButton } from "./Button";
import { Icon } from "./Icon";
import { MenuPopup } from "./Menu";

/** Starts path editing from outside (an "Edit path" button next to the page title). */
export interface BreadcrumbsHandle {
  edit(): void;
}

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
   * Explorer's address editing: the "Type a location" button at the end (or `editKeys`) turns the
   * trail into a text field holding the path. Enter calls onSubmitPath, Escape puts the crumbs back.
   */
  editable?: boolean;
  /** The key that starts editing. Default "Alt+D" (Explorer's); the website uses one the browser doesn't. */
  editKeys?: string;
  /** For a host that draws its own edit button (trail mode, where the title follows the crumbs). */
  handle?: Ref<BreadcrumbsHandle>;
  onSubmitPath?: (path: string) => void;
  /** Joins labels in the editable path. Default " / ". */
  separator?: string;
  /**
   * The trail leading to a title drawn next to it (the page's H1): every crumb is a link and a
   * separator follows the last one. The edit field then starts from `editPath`.
   */
  trail?: boolean;
  /** The path the edit field starts with (default: the crumbs' labels). */
  editPath?: string;
  /** Real addresses for the crumbs, so they open in a new tab and show the URL on hover. */
  hrefFor?: (id: string) => string | undefined;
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
  trail,
  editPath,
  hrefFor,
  editKeys = "Alt+D",
  handle,
  size = "m",
  className,
}: BreadcrumbsProps) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const moreBtn = useRef<HTMLButtonElement | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);

  const path = editPath ?? items.map((c) => c.label).join(separator);
  const startEdit = () => {
    setText(path);
    setEditing(true);
  };
  useHotkey(editKeys, startEdit, !!editable && !editing);
  useImperativeHandle(handle, () => ({ edit: startEdit }));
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

  const link = (c: Crumb) => {
    const inner = (
      <>
        {c.icon ? <Icon name={c.icon} size={16} /> : null}
        <span className="dv-crumb__text">{c.label}</span>
      </>
    );
    const href = hrefFor?.(c.id);
    if (href) {
      return (
        <a
          href={href}
          className="dv-crumb"
          title={c.label}
          onClick={(e) => {
            // New tab, new window and middle-click stay the browser's.
            if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onNavigate(c.id);
          }}
        >
          {inner}
        </a>
      );
    }
    return (
      <button type="button" className="dv-crumb" onClick={() => onNavigate(c.id)} title={c.label}>
        {inner}
      </button>
    );
  };

  const crumb = (c: Crumb, isLast: boolean) => {
    const last = isLast && !trail;
    return (
    <li key={c.id} className="dv-crumbs__li">
      {last ? (
        <span className="dv-crumb is-current" aria-current="page" title={c.label}>
          {c.icon ? <Icon name={c.icon} size={16} /> : null}
          <span className="dv-crumb__text">{c.label}</span>
        </span>
      ) : (
        link(c)
      )}
      {last ? null : (
        <span className="dv-crumbs__sep" aria-hidden="true">
          <Icon name="chevRight" size={14} />
        </span>
      )}
    </li>
    );
  };

  return (
    <nav
      ref={navRef}
      aria-label="Breadcrumb"
      className={cx("dv-crumbs", size === "s" && "dv-crumbs--s", className)}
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
      {/* A visible way in, as Explorer's address bar has; a stray click on blank space no longer edits. */}
      {editable && !trail ? <IconButton icon="rename" label="Type a location" keys={editKeys} size="s" className="dv-crumbs__editbtn" onClick={startEdit} /> : null}
    </nav>
  );
}
