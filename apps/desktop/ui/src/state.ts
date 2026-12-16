import type { DriveEvent, DriveFile, Transfer } from "@discvault/drive";
import type { Snapshot } from "./generated/Snapshot";

/** What the preview page shows. Files and transfers come through DriveBackend; the gate and status line from the engine's snapshot. */
export interface ViewState {
  /** null until the engine's first message. */
  engine: Snapshot | null;
  /** The top level of every drive, as `list` gives it. */
  files: DriveFile[];
  /** Transfers under way (queued, running, failed), in the order they started. */
  transfers: Transfer[];
  /** Finished this run, newest first. */
  finished: Transfer[];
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
  files: [],
  transfers: [],
  finished: [],
  cancelling: [],
  lastDrop: null,
  dragging: false,
  problem: null,
};

export type Action =
  | { type: "engine"; snapshot: Snapshot }
  | { type: "files"; files: DriveFile[] }
  | { type: "drive"; event: DriveEvent }
  | { type: "cancel"; id: string }
  | { type: "drag"; over: boolean }
  | { type: "dropped"; paths: string[] }
  | { type: "problem"; message: string | null }
  | { type: "clearFinished" };

export function reduce(s: ViewState, a: Action): ViewState {
  switch (a.type) {
    case "engine":
      return { ...s, engine: a.snapshot };
    case "files":
      return { ...s, files: a.files };
    case "cancel":
      return s.cancelling.includes(a.id) ? s : { ...s, cancelling: [...s.cancelling, a.id] };
    case "drag":
      return { ...s, dragging: a.over };
    case "dropped":
      return { ...s, dragging: false, lastDrop: a.paths };
    case "problem":
      return { ...s, problem: a.message };
    case "clearFinished":
      return { ...s, finished: [] };
    case "drive":
      return a.event.type === "transfer" ? onTransfer(s, a.event.transfer) : s;
  }
}

function onTransfer(s: ViewState, t: Transfer): ViewState {
  const rest = s.transfers.filter((r) => r.id !== t.id);
  switch (t.status) {
    case "done":
      return {
        ...s,
        transfers: rest,
        cancelling: s.cancelling.filter((id) => id !== t.id),
        finished: [t, ...s.finished.filter((f) => f.id !== t.id)].slice(0, 20),
      };
    case "cancelled":
      return { ...s, transfers: rest, cancelling: s.cancelling.filter((id) => id !== t.id) };
    default: {
      const i = s.transfers.findIndex((r) => r.id === t.id);
      return { ...s, transfers: i < 0 ? [...s.transfers, t] : s.transfers.map((r, j) => (j === i ? t : r)) };
    }
  }
}
