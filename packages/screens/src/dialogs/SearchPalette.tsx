"use client";
import type { Drive, DriveItem, SearchHit } from "@discvault/drive";
import { cx, formatSize, Icon, type IconName, KeyHint, kindIcon, kindOf, Portal, Spinner } from "@discvault/ui";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useActions } from "../app/actions";
import { useDrive, useListing } from "../app/context";

export interface Command {
  id: string;
  label: string;
  icon: IconName;
  /** Extra words that find it ("dark mode" finds the theme). */
  words?: string;
  keys?: string;
  hint?: string;
  /** Listed only once something is typed (each setting: too many for the empty palette). */
  searchOnly?: boolean;
  run: () => void;
}

type Group = "Recent files" | "Folders" | "Files" | "Search" | "Go to" | "Actions" | "Settings";
/** The order groups are drawn in, and so the order the arrows go through them. */
const GROUPS: readonly Group[] = ["Recent files", "Folders", "Files", "Search", "Go to", "Actions", "Settings"];

interface Option {
  id: string;
  group: Group;
  icon: IconName;
  label: string;
  sub?: string;
  keys?: string;
  run: () => void;
  more?: boolean;
}

/**
 * Where `needle` first occurs in `text`, ignoring case, as offsets into `text` itself. Lower-casing
 * can change a string's length ("İ" becomes two characters), so offsets found in a lower-cased
 * copy would mark the wrong letters.
 */
export function findIgnoringCase(text: string, needle: string): [number, number] | null {
  const n = needle.toLowerCase();
  if (!n) return null;
  for (let i = 0; i < text.length; i++) {
    let low = "";
    for (let j = i; j < text.length; j++) {
      low += text.charAt(j).toLowerCase();
      if (low === n) return [i, j + 1];
      if (!n.startsWith(low)) break;
    }
  }
  return null;
}

export function highlight(text: string, q: string): ReactNode {
  const words = q.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return text;
  // Mark the longest matching run: the whole query, else each word.
  const whole = findIgnoringCase(text, q.trim());
  const spans: Array<[number, number]> = [];
  if (whole) spans.push(whole);
  else
    for (const w of words) {
      const at = findIgnoringCase(text, w);
      if (at) spans.push(at);
    }
  if (!spans.length) return text;
  spans.sort((a, b) => a[0] - b[0]);
  const out: ReactNode[] = [];
  let at = 0;
  for (const [s, e] of spans) {
    if (s < at) continue;
    if (s > at) out.push(text.slice(at, s));
    out.push(<mark key={s}>{text.slice(s, e)}</mark>);
    at = e;
  }
  out.push(text.slice(at));
  return out;
}

const matches = (q: string, ...texts: Array<string | undefined>) => {
  const hay = texts.filter(Boolean).join(" ").toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
};

function where(it: DriveItem, drives: Drive[] | undefined): string {
  const d = drives?.find((x) => x.id === it.driveId)?.name ?? "";
  const folder = it.kind === "folder" ? it.path.split("/").slice(0, -1).join(" / ") : it.folderPath.split("/").join(" / ");
  return [d, folder].filter(Boolean).join(" / ");
}

/**
 * Search everything (Ctrl+K): files and folders in every drive, plus actions, places and settings.
 * Arrows move, Enter opens, Esc closes.
 */
export function SearchPalette({ initial = "", commands, onClose }: { initial?: string; commands: Command[]; onClose: () => void }) {
  const { backend, drives, nav } = useDrive();
  const actions = useActions();
  const [q, setQ] = useState(initial);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [showAll, setShowAll] = useState<{ folders: boolean; files: boolean }>({ folders: false, files: false });
  const recent = useListing({ view: "recent" });
  const recentItems = useMemo((): DriveItem[] => recent.data?.files ?? [], [recent.data]);
  const input = useRef<HTMLInputElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const uid = useId();
  const before = useRef<HTMLElement | null>(null);

  useEffect(() => {
    before.current = document.activeElement as HTMLElement | null;
    input.current?.focus();
    input.current?.select();
    return () => {
      if (before.current?.isConnected) before.current.focus({ preventScroll: true });
    };
  }, []);

  // Files and folders from the server, a moment after typing stops.
  useEffect(() => {
    const text = q.trim();
    setShowAll({ folders: false, files: false });
    if (!text) {
      setHits([]);
      setError(null);
      return;
    }
    let live = true;
    setBusy(true);
    const t = setTimeout(() => {
      backend
        .search({ q: text, limit: 60 })
        .then((h) => {
          if (!live) return;
          setHits(h);
          setError(null);
        })
        .catch((err: unknown) => live && setError(err instanceof Error ? err.message : String(err)))
        .finally(() => live && setBusy(false));
    }, 140);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, backend]);

  const options = useMemo((): Option[] => {
    const text = q.trim();
    const out: Option[] = [];
    const folders = hits.filter((h) => h.item.kind === "folder");
    const files = hits.filter((h) => h.item.kind === "file");
    const FOLDERS = showAll.folders ? folders.length : 4;
    const FILES = showAll.files ? files.length : 6;
    for (const h of folders.slice(0, FOLDERS)) {
      const it = h.item;
      out.push({ id: `fo-${it.id}`, group: "Folders", icon: "folder", label: it.name, sub: where(it, drives), run: () => nav.go(actions.routeOf(it)) });
    }
    if (folders.length > FOLDERS)
      out.push({ id: "more-folders", group: "Folders", icon: "chevDown", label: `Show ${folders.length - FOLDERS} more folders`, more: true, run: () => setShowAll((s) => ({ ...s, folders: true })) });
    for (const h of files.slice(0, FILES)) {
      const it = h.item;
      out.push({
        id: `fi-${it.id}`,
        group: "Files",
        icon: kindIcon[kindOf(it.name)],
        label: it.name,
        sub: `${where(it, drives)}${it.kind === "file" ? `, ${formatSize(it.size)}` : ""}`,
        run: () => nav.go(actions.routeOf(it)),
      });
    }
    if (files.length > FILES)
      out.push({ id: "more-files", group: "Files", icon: "chevDown", label: `Show ${files.length - FILES} more files`, more: true, run: () => setShowAll((s) => ({ ...s, files: true })) });
    if (text) {
      // The full list: select, sort, download together, filter by type and place.
      out.push({ id: "see-all", group: "Search", icon: "search", label: `See all results for “${text}”`, run: () => nav.go({ view: "search", q: text }) });
      const r = nav.route;
      if (r.view === "drive" && r.driveId && r.path.length)
        out.push({
          id: "see-here",
          group: "Search",
          icon: "folder",
          label: `Search in “${r.path[r.path.length - 1]}”`,
          run: () => nav.go({ view: "search", q: text, driveId: r.driveId, path: r.path }),
        });
    } else {
      // Nothing typed yet: what you opened lately, and where you can go. Not every command.
      for (const it of recentItems.slice(0, 5))
        out.push({ id: `re-${it.id}`, group: "Recent files", icon: kindIcon[kindOf(it.name)], label: it.name, sub: where(it, drives), run: () => nav.go(actions.routeOf(it)) });
    }
    for (const c of commands) {
      if (text ? !matches(text, c.label, c.words) : c.searchOnly) continue;
      const group: Option["group"] = c.id.startsWith("set-") ? "Settings" : c.id.startsWith("go-") ? "Go to" : "Actions";
      if (!text && group !== "Go to") continue;
      out.push({ id: c.id, group, icon: c.icon, label: c.label, sub: c.hint, keys: c.keys, run: c.run });
    }
    // In the order they're drawn: Down goes to the option below, Enter runs the one you see first.
    return GROUPS.flatMap((g) => out.filter((o) => o.group === g));
  }, [q, hits, commands, drives, nav, actions, showAll, recentItems]);

  useEffect(() => setActive(0), [q]);
  const cur = options[Math.min(active, options.length - 1)];

  useEffect(() => {
    if (!cur) return;
    const el = document.getElementById(`${uid}-${cur.id}`);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [cur, uid]);

  const choose = (o: Option | undefined) => {
    if (!o) return;
    if (o.more) {
      o.run();
      return;
    }
    onClose();
    o.run();
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(options.length - 1, a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Home" && e.ctrlKey) {
      setActive(0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(cur);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "Tab") {
      e.preventDefault();
    }
  };

  const groups = GROUPS;
  const text = q.trim();
  const nothing = text && !busy && !options.length;

  return (
    <Portal>
      <div
        className="dv-scrim dv-palette-scrim"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div role="dialog" aria-modal="true" aria-label="Search everything" className="dv-palette">
          <div className="dv-palette__field">
            {busy ? <Spinner size={18} /> : <Icon name="search" size={20} />}
            <input
              ref={input}
              role="combobox"
              aria-expanded="true"
              aria-controls={`${uid}-list`}
              aria-activedescendant={cur ? `${uid}-${cur.id}` : undefined}
              aria-autocomplete="list"
              aria-label="Search files, folders, settings and actions"
              placeholder="Search files, folders, settings and actions"
              className="dv-palette__input"
              value={q}
              onChange={(e) => setQ(e.currentTarget.value)}
              onKeyDown={onKey}
              spellCheck={false}
              autoComplete="off"
            />
            <KeyHint keys="Esc" size="s" />
          </div>
          <div ref={list} id={`${uid}-list`} role="listbox" aria-label="Results" className="dv-palette__list">
            {error ? <p className="dv-palette__note">Can't search files right now: {error}</p> : null}
            {nothing ? (
              <p className="dv-palette__note">
                Nothing called “{text}”. Try fewer letters, or look in Trash: deleted things aren't searched.
              </p>
            ) : null}
            {groups.map((g) => {
              const opts = options.filter((o) => o.group === g);
              if (!opts.length) return null;
              return (
                <div key={g} role="group" aria-label={g} className="dv-palette__group">
                  <div className="dv-palette__h" aria-hidden="true">
                    {g}
                  </div>
                  {opts.map((o) => (
                    // biome-ignore lint/a11y/useKeyWithClickEvents: the input handles keys (combobox)
                    <div
                      key={o.id}
                      id={`${uid}-${o.id}`}
                      role="option"
                      aria-selected={o === cur}
                      className={cx("dv-palette__opt", o === cur && "is-active", o.more && "is-more")}
                      onMouseMove={() => {
                        const i = options.indexOf(o);
                        if (i !== active) setActive(i);
                      }}
                      onClick={() => choose(o)}
                    >
                      <span className="dv-palette__ic">
                        <Icon name={o.icon} size={17} />
                      </span>
                      <span className="dv-palette__t">
                        <span className="dv-palette__l">{o.more ? o.label : highlight(o.label, text)}</span>
                        {o.sub ? <span className="dv-palette__s">{o.sub}</span> : null}
                      </span>
                      {o === cur ? <KeyHint keys="Enter" size="s" /> : o.keys ? <KeyHint keys={o.keys} size="s" /> : null}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
          <div className="dv-palette__foot" aria-hidden="true">
            <span>
              <KeyHint keys="↑" size="s" /> <KeyHint keys="↓" size="s" /> to move
            </span>
            <span>
              <KeyHint keys="Enter" size="s" /> to open
            </span>
            <span>
              <KeyHint keys="Ctrl+K" size="s" /> any time
            </span>
          </div>
        </div>
      </div>
    </Portal>
  );
}
