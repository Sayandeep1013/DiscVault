import type { DriveEvent } from "./generated/DriveEvent";
import type { Snapshot } from "./generated/Snapshot";
import type { TransferRow } from "./generated/TransferRow";

/** What the page shows: the engine's snapshot, kept current by its events, plus a little of its own. */
export interface ViewState {
  /** null until the channel's first message. */
  engine: Snapshot | null;
  /** Transfers that ended without being cancelled, newest first (this run only). */
  finished: { id: string; name: string }[];
  /** Cancel was pressed; the row stays (as "Cancelling…") until the engine says it's gone. */
  cancelling: string[];
  /** The paths of the last Explorer drop, as Tauri gave them (the T1.5 check reads them). */
  lastDrop: string[] | null;
  /** Files are being dragged over the window. */
  dragging: boolean;
  /** A command that failed, in the engine's words. */
  problem: string | null;
}

export const initialState: ViewState = {
  engine: null,
  finished: [],
  cancelling: [],
  lastDrop: null,
  dragging: false,
  problem: null,
};

export type Action =
  | { type: "event"; event: DriveEvent }
  | { type: "cancel"; id: string }
  | { type: "drag"; over: boolean }
  | { type: "dropped"; paths: string[] }
  | { type: "problem"; message: string | null };

const EMPTY: Snapshot = {
  gate: { kind: "welcome", step: { kind: "idle" } },
  account: null,
  files: [],
  transfers: [],
  status: { kind: "quiet" },
};

export function reduce(s: ViewState, a: Action): ViewState {
  switch (a.type) {
    case "cancel":
      return s.cancelling.includes(a.id) ? s : { ...s, cancelling: [...s.cancelling, a.id] };
    case "drag":
      return { ...s, dragging: a.over };
    case "dropped":
      return { ...s, dragging: false, lastDrop: a.paths };
    case "problem":
      return { ...s, problem: a.message };
    case "event":
      return applyEvent(s, a.event);
  }
}

function applyEvent(s: ViewState, e: DriveEvent): ViewState {
  if (e.event === "snapshot") return { ...s, engine: e.data };
  const engine = s.engine ?? EMPTY;
  switch (e.event) {
    case "gate":
      return { ...s, engine: { ...engine, gate: e.data } };
    case "account":
      return { ...s, engine: { ...engine, account: e.data } };
    case "files":
      return { ...s, engine: { ...engine, files: e.data } };
    case "status":
      return { ...s, engine: { ...engine, status: e.data } };
    case "transfer":
      return { ...s, engine: { ...engine, transfers: upsert(engine.transfers, e.data) } };
    case "transferGone": {
      const gone = engine.transfers.find((t) => t.id === e.data);
      const cancelled = s.cancelling.includes(e.data);
      // Gone while running, without Cancel: it finished. A failed one stays
      // as a row instead, and a removal row (`del:…`, the pieces of a
      // cancelled upload leaving Discord) going away is a clean-up, not a file.
      const done = gone !== undefined && !cancelled && gone.state.kind === "running";
      return {
        ...s,
        engine: { ...engine, transfers: engine.transfers.filter((t) => t.id !== e.data) },
        cancelling: s.cancelling.filter((id) => id !== e.data),
        finished: done ? [{ id: gone.id, name: gone.name }, ...s.finished].slice(0, 20) : s.finished,
      };
    }
  }
}

function upsert(rows: TransferRow[], row: TransferRow): TransferRow[] {
  const i = rows.findIndex((r) => r.id === row.id);
  if (i < 0) return [...rows, row];
  const next = rows.slice();
  next[i] = row;
  return next;
}

/** Bytes done so far, whatever the state. */
export function doneBytes(t: TransferRow): number {
  const st = t.state;
  switch (st.kind) {
    case "running":
    case "paused":
    case "failed":
    case "stopped":
      return st.done;
    case "removing":
      return Math.round(st.fraction * t.size);
    case "removeFailed":
      return 0;
  }
}
