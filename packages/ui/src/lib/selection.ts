/**
 * Drive-style multi-selection, as a pure function so it can be tested on its own.
 *
 *   click            select only this one; it becomes the anchor
 *   Ctrl+click       add or remove this one; it becomes the anchor
 *   Shift+click      select the range from the anchor to here (Ctrl+Shift adds the range)
 *   checkbox         same as Ctrl+click
 *   Arrow            move and select only the new one
 *   Shift+Arrow      extend the range from the anchor
 *   Ctrl+Arrow       move focus without changing the selection
 *   Space            add or remove the focused one
 *   Ctrl+A           everything;  Escape  nothing
 */

export interface SelectionState {
  selected: ReadonlySet<string>;
  /** Where Shift ranges start. */
  anchor: string | null;
  /** The active (keyboard) item. */
  focus: string | null;
}

export type SelectionAction =
  | { type: "click"; id: string; ctrl?: boolean; shift?: boolean }
  | { type: "toggle"; id: string }
  | { type: "move"; to: string; shift?: boolean; ctrl?: boolean }
  | { type: "space" }
  | { type: "all" }
  | { type: "clear" }
  | { type: "set"; ids: Iterable<string> };

export const emptySelection: SelectionState = { selected: new Set(), anchor: null, focus: null };

function range(order: readonly string[], a: string, b: string): string[] {
  const i = order.indexOf(a);
  const j = order.indexOf(b);
  if (i < 0 || j < 0) return [b];
  return order.slice(Math.min(i, j), Math.max(i, j) + 1);
}

/** `order` is the items as displayed (after sorting), so ranges follow what the user sees. */
export function reduceSelection(state: SelectionState, action: SelectionAction, order: readonly string[]): SelectionState {
  switch (action.type) {
    case "click": {
      const { id } = action;
      if (action.shift) {
        const anchor = state.anchor && order.includes(state.anchor) ? state.anchor : id;
        const r = range(order, anchor, id);
        const selected = new Set(action.ctrl ? [...state.selected, ...r] : r);
        return { selected, anchor, focus: id };
      }
      if (action.ctrl) return toggle(state, id);
      return { selected: new Set([id]), anchor: id, focus: id };
    }
    case "toggle":
      return toggle(state, action.id);
    case "move": {
      const { to } = action;
      if (action.shift) {
        const anchor = state.anchor ?? state.focus ?? to;
        return { selected: new Set(range(order, anchor, to)), anchor, focus: to };
      }
      if (action.ctrl) return { ...state, focus: to };
      return { selected: new Set([to]), anchor: to, focus: to };
    }
    case "space":
      return state.focus ? toggle(state, state.focus) : state;
    case "all":
      return { ...state, selected: new Set(order) };
    case "clear":
      return { ...state, selected: new Set() };
    case "set":
      return { ...state, selected: new Set(action.ids) };
  }
}

function toggle(state: SelectionState, id: string): SelectionState {
  const selected = new Set(state.selected);
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  return { selected, anchor: id, focus: id };
}
