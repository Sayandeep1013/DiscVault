"use client";
import { useCallback, useRef, useState } from "react";
import { reduceSelection, type SelectionAction, type SelectionState } from "../lib/selection";

export interface SelectionModelOptions {
  /** The ids as displayed. */
  order: readonly string[];
  /** Controlled selection. */
  selected?: ReadonlySet<string>;
  defaultSelected?: Iterable<string>;
  onSelectionChange?: (selected: Set<string>) => void;
}

/** Selection state (controlled or not) plus the anchor and focus that Shift and the arrows need. */
export function useSelectionModel({ order, selected: controlled, defaultSelected, onSelectionChange }: SelectionModelOptions) {
  const [own, setOwn] = useState<ReadonlySet<string>>(() => new Set(defaultSelected ?? []));
  const [marks, setMarks] = useState<{ anchor: string | null; focus: string | null }>({ anchor: null, focus: null });
  const selected = controlled ?? own;
  const latest = useRef({ selected, marks, order });
  latest.current = { selected, marks, order };

  const dispatch = useCallback(
    (action: SelectionAction) => {
      const cur = latest.current;
      const state: SelectionState = { selected: cur.selected, anchor: cur.marks.anchor, focus: cur.marks.focus };
      const next = reduceSelection(state, action, cur.order);
      setMarks({ anchor: next.anchor, focus: next.focus });
      const changed =
        next.selected.size !== cur.selected.size || [...next.selected].some((id) => !cur.selected.has(id));
      if (changed) {
        if (controlled === undefined) setOwn(next.selected);
        onSelectionChange?.(new Set(next.selected));
      }
      return next;
    },
    [controlled, onSelectionChange]
  );

  const setFocus = useCallback((id: string | null) => setMarks((m) => ({ ...m, focus: id })), []);
  return { selected, anchor: marks.anchor, focus: marks.focus, dispatch, setFocus };
}
