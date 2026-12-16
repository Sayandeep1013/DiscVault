"use client";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { IconName } from "../icons";
import { cx } from "../lib/cx";
import { Icon } from "./Icon";
import { Spinner } from "./Spinner";

export interface TreeNode {
  id: string;
  label: string;
  icon?: IconName;
  /** Icon while expanded (folders: "folderOpen"). */
  iconOpen?: IconName;
  /** Loaded children. Leave undefined with hasChildren: true to load them lazily. */
  children?: TreeNode[];
  hasChildren?: boolean;
  /** Small trailing content: an uploading arrow, a count. */
  meta?: ReactNode;
}

export interface TreeProps {
  nodes: TreeNode[];
  /** Accessible name ("Folders in Sayan's vault"). */
  label: string;
  selectedId?: string | null;
  onSelect?: (id: string, node: TreeNode) => void;
  /** Controlled expansion. Leave out and use defaultExpanded for uncontrolled. */
  expanded?: string[];
  defaultExpanded?: string[];
  onExpandedChange?: (ids: string[]) => void;
  /** Fetches the children of a node that has hasChildren but no children yet. */
  loadChildren?: (node: TreeNode) => Promise<TreeNode[]>;
  className?: string;
  style?: CSSProperties;
}

interface Flat {
  node: TreeNode;
  level: number;
  parent: string | null;
}

/**
 * A folder tree (WAI-ARIA tree view). Up/Down move, Right opens or goes to the first child, Left closes
 * or goes to the parent, Home/End, Enter or Space selects, * opens all siblings, letters jump.
 * Children can load lazily; they slide in when a folder opens.
 */
export function Tree({
  nodes,
  label,
  selectedId,
  onSelect,
  expanded: expandedProp,
  defaultExpanded,
  onExpandedChange,
  loadChildren,
  className,
  style,
}: TreeProps) {
  const [expandedState, setExpandedState] = useState<string[]>(defaultExpanded ?? []);
  const expanded = useMemo(() => new Set(expandedProp ?? expandedState), [expandedProp, expandedState]);
  const [loaded, setLoaded] = useState<Record<string, TreeNode[]>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const [activeId, setActiveId] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null); // the node whose children just appeared (animates)
  const items = useRef(new Map<string, HTMLLIElement>());
  const wantFocus = useRef(false);
  const typed = useRef({ text: "", at: 0 });
  const uid = useId();

  const kids = useCallback((n: TreeNode) => n.children ?? loaded[n.id], [loaded]);
  const expandable = useCallback((n: TreeNode) => !!(n.children?.length || n.hasChildren), []);

  const flat = useMemo(() => {
    const out: Flat[] = [];
    const walk = (list: TreeNode[], level: number, parent: string | null) => {
      for (const n of list) {
        out.push({ node: n, level, parent });
        const c = kids(n);
        if (expanded.has(n.id) && c) walk(c, level + 1, n.id);
      }
    };
    walk(nodes, 1, null);
    return out;
  }, [nodes, expanded, kids]);

  const current = activeId && flat.some((f) => f.node.id === activeId) ? activeId : (selectedId && flat.some((f) => f.node.id === selectedId) ? selectedId : flat[0]?.node.id) ?? null;

  useEffect(() => {
    if (wantFocus.current && current) {
      wantFocus.current = false;
      items.current.get(current)?.focus();
    }
  });

  const setExpanded = (next: Set<string>) => {
    const arr = [...next];
    if (expandedProp === undefined) setExpandedState(arr);
    onExpandedChange?.(arr);
  };

  const load = async (n: TreeNode) => {
    if (!loadChildren || n.children || loaded[n.id] || loading[n.id]) return;
    setLoading((l) => ({ ...l, [n.id]: true }));
    setFailed((f) => ({ ...f, [n.id]: false }));
    try {
      const c = await loadChildren(n);
      setLoaded((l) => ({ ...l, [n.id]: c }));
    } catch {
      setFailed((f) => ({ ...f, [n.id]: true }));
    } finally {
      setLoading((l) => ({ ...l, [n.id]: false }));
    }
  };

  const open = (n: TreeNode) => {
    if (!expandable(n) || expanded.has(n.id)) return;
    const next = new Set(expanded);
    next.add(n.id);
    setExpanded(next);
    setOpened(n.id);
    void load(n);
  };
  const close = (n: TreeNode) => {
    if (!expanded.has(n.id)) return;
    const next = new Set(expanded);
    next.delete(n.id);
    setExpanded(next);
  };
  const toggle = (n: TreeNode) => (expanded.has(n.id) ? close(n) : open(n));

  const move = (id: string | undefined | null) => {
    if (!id) return;
    wantFocus.current = true;
    setActiveId(id);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLUListElement>) => {
    const i = flat.findIndex((f) => f.node.id === current);
    const f = flat[i];
    if (!f) return;
    const n = f.node;
    let handled = true;
    switch (e.key) {
      case "ArrowDown":
        move(flat[i + 1]?.node.id);
        break;
      case "ArrowUp":
        move(flat[i - 1]?.node.id);
        break;
      case "Home":
        move(flat[0]?.node.id);
        break;
      case "End":
        move(flat[flat.length - 1]?.node.id);
        break;
      case "ArrowRight":
        if (expandable(n)) {
          if (!expanded.has(n.id)) open(n);
          else move(kids(n)?.[0]?.id);
        }
        break;
      case "ArrowLeft":
        if (expanded.has(n.id)) close(n);
        else move(f.parent);
        break;
      case "Enter":
      case " ":
        onSelect?.(n.id, n);
        break;
      case "*": {
        const next = new Set(expanded);
        for (const s of flat.filter((x) => x.parent === f.parent)) {
          if (expandable(s.node)) {
            next.add(s.node.id);
            void load(s.node);
          }
        }
        setExpanded(next);
        break;
      }
      default:
        handled = false;
        if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const now = Date.now();
          const t = typed.current;
          t.text = now - t.at < 600 ? t.text + e.key.toLowerCase() : e.key.toLowerCase();
          t.at = now;
          const order = [...flat.slice(i + 1), ...flat.slice(0, i + 1)];
          const hit =
            order.find((x) => x.node.label.toLowerCase().startsWith(t.text)) ??
            order.find((x) => x.node.label.toLowerCase().startsWith(e.key.toLowerCase()));
          if (hit) {
            move(hit.node.id);
            handled = true;
          }
        }
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const render = (list: TreeNode[], level: number): ReactNode =>
    list.map((n, idx) => {
      const isOpen = expanded.has(n.id);
      const canOpen = expandable(n);
      const c = kids(n);
      const isSel = n.id === selectedId;
      return (
        <li
          key={n.id}
          ref={(el) => {
            if (el) items.current.set(n.id, el);
            else items.current.delete(n.id);
          }}
          role="treeitem"
          aria-labelledby={`${uid}-${n.id}`}
          aria-level={level}
          aria-setsize={list.length}
          aria-posinset={idx + 1}
          aria-expanded={canOpen ? isOpen : undefined}
          aria-selected={isSel}
          aria-busy={loading[n.id] || undefined}
          tabIndex={n.id === current ? 0 : -1}
          className="dv-tree__item"
          onFocus={(e) => {
            if (e.target === e.currentTarget) setActiveId(n.id);
          }}
        >
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: the treeitem handles keys */}
          <div
            className={cx("dv-tree__row", isSel && "is-selected")}
            style={{ "--dv-level": level - 1 } as CSSProperties}
            onClick={() => {
              setActiveId(n.id);
              onSelect?.(n.id, n);
            }}
            onDoubleClick={() => canOpen && toggle(n)}
          >
            {canOpen ? (
              // biome-ignore lint/a11y/useKeyWithClickEvents: Right/Left open and close from the keyboard
              <span
                className={cx("dv-tree__chev", isOpen && "is-open")}
                aria-hidden="true"
                onClick={(e) => {
                  e.stopPropagation();
                  setActiveId(n.id);
                  toggle(n);
                }}
              >
                <Icon name="chevRight" size={14} />
              </span>
            ) : (
              <span className="dv-tree__chev-space" />
            )}
            <Icon name={(isOpen && n.iconOpen) || n.icon || "folder"} size={17} className="dv-tree__icon" />
            <span id={`${uid}-${n.id}`} className="dv-tree__label">
              {n.label}
            </span>
            {n.meta ? <span className="dv-tree__meta">{n.meta}</span> : null}
          </div>
          {canOpen && isOpen ? (
            <ul role="group" className={cx("dv-tree__group", opened === n.id && "is-opening")}>
              {c ? render(c, level + 1) : null}
              {loading[n.id] ? (
                <li role="none" className="dv-tree__status" style={{ "--dv-level": level } as CSSProperties}>
                  <Spinner size={12} /> Loading…
                </li>
              ) : null}
              {failed[n.id] ? (
                <li role="none" className="dv-tree__status" style={{ "--dv-level": level } as CSSProperties}>
                  Couldn't load this folder.{" "}
                  <button
                    type="button"
                    className="dv-tree__retry"
                    onClick={() => {
                      setFailed((x) => ({ ...x, [n.id]: false }));
                      void load(n);
                    }}
                  >
                    Retry
                  </button>
                </li>
              ) : null}
            </ul>
          ) : null}
        </li>
      );
    });

  return (
    <ul role="tree" aria-label={label} className={cx("dv-tree", className)} style={style} onKeyDown={onKeyDown}>
      {render(nodes, 1)}
    </ul>
  );
}
