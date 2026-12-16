import {
  Badge,
  Button,
  DiscMark,
  DvRoot,
  EmptyState,
  type FileItem,
  FileList,
  formatSize,
  Icon,
  IconButton,
  kindOf,
  PIECE_BYTES,
  piecesOf,
  ProgressBar,
  StatusPill,
} from "@discvault/ui";
import { useEffect, useMemo, useReducer } from "react";
import type { FileRow } from "./generated/FileRow";
import type { Gate } from "./generated/Gate";
import type { Status } from "./generated/Status";
import type { TransferRow } from "./generated/TransferRow";
import { doneBytes, initialState, reduce } from "./state";
import type { DriveBackendSlice } from "./TauriBackend";

/**
 * The T1.4 preview: the file list and a transfers panel, built from
 * @discvault/ui components. The shared drive screens (packages/ui screens,
 * packages/drive) replace this page in T2/T3.
 */
export function App({ backend }: { backend: DriveBackendSlice }) {
  const [state, dispatch] = useReducer(reduce, initialState);

  useEffect(() => {
    const off = backend.subscribe((event) => dispatch({ type: "event", event }));
    backend.start().catch((e: unknown) => dispatch({ type: "problem", message: String(e) }));
    return off;
  }, [backend]);

  useEffect(() => {
    if (!backend.onNativeDrop) return;
    return backend.onNativeDrop((e) => {
      if (e.type === "enter" || e.type === "over") dispatch({ type: "drag", over: true });
      else if (e.type === "leave") dispatch({ type: "drag", over: false });
      else {
        dispatch({ type: "dropped", paths: e.paths });
        if (e.paths.length > 0) {
          backend
            .upload({ kind: "paths", paths: e.paths })
            .then(() => dispatch({ type: "problem", message: null }))
            .catch((err: unknown) => dispatch({ type: "problem", message: err instanceof Error ? err.message : String(err) }));
        }
      }
    });
  }, [backend]);

  const engine = state.engine;
  const files = engine?.files;
  // only when the library changes, not on every progress event
  const items = useMemo(() => (files ? files.map(toItem) : []), [files]);
  const ready = engine?.gate.kind === "ready";

  const cancel = (id: string) => {
    dispatch({ type: "cancel", id });
    backend.cancel(id).catch((err: unknown) => dispatch({ type: "problem", message: String(err) }));
  };

  return (
    <DvRoot theme="system" className="app" data-testid="app" data-gate={engine?.gate.kind ?? "loading"}>
      <header className="app__top">
        <DiscMark size={22} />
        <strong className="app__name">DiscVault</strong>
        <Badge variant="tag" tone="marigold">
          Preview
        </Badge>
        <span className="app__spacer" />
        {engine?.account ? <span className="app__account">{engine.account.username}</span> : null}
        <StatusPill status={!engine ? "connecting" : engine.status.kind === "updating" ? "connecting" : "connected"} />
      </header>

      <main className="app__main">
        {!engine ? null : !ready ? (
          <GateView gate={engine.gate} onSignIn={() => backend.addAccount().catch(() => {})} />
        ) : (
          <FileList
            items={items}
            label="Files"
            columns={["name", "pieces", "size", "modified"]}
            empty={
              <EmptyState title="No files yet" art="upload">
                Drop files from Explorer onto this window to upload them.
              </EmptyState>
            }
          />
        )}
      </main>

      <aside className="app__transfers" aria-label="Transfers">
        <h2 className="app__h2">
          <Icon name="transfer" size={15} /> Transfers
        </h2>
        {engine && engine.transfers.length === 0 && state.finished.length === 0 ? (
          <p className="app__quiet">Nothing moving. Drop files on the window to upload.</p>
        ) : null}
        <ul className="app__list">
          {engine?.transfers.map((t) => (
            <TransferItem key={t.id} row={t} cancelling={state.cancelling.includes(t.id)} onCancel={() => cancel(t.id)} />
          ))}
          {state.finished.map((f) => (
            <li key={`done-${f.id}`} className="xfer is-done" data-testid="finished" data-name={f.name}>
              <Icon name="check" size={15} />
              <span className="xfer__name">{f.name}</span>
              <span className="xfer__meta">Done</span>
            </li>
          ))}
        </ul>
        {state.lastDrop ? (
          <div className="app__drop" data-testid="last-drop">
            <h3 className="app__h3">Last drop</h3>
            <ul>
              {state.lastDrop.map((p) => (
                <li key={p}>
                  <code>{p}</code>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </aside>

      <footer className="app__status" role="status" data-testid="status">
        {state.problem ?? statusText(engine?.status)}
      </footer>

      {state.dragging ? (
        <div className="app__dropzone" aria-hidden="true">
          <Icon name="upload" size={28} />
          <span>Drop to upload</span>
        </div>
      ) : null}
    </DvRoot>
  );
}

function TransferItem({ row, cancelling, onCancel }: { row: TransferRow; cancelling: boolean; onCancel: () => void }) {
  const done = doneBytes(row);
  const total = piecesOf(row.size);
  const piecesDone = row.size > 0 ? Math.min(total, Math.floor(done / PIECE_BYTES)) : 0;
  const st = row.state;
  const label =
    cancelling ? "Cancelling…"
    : st.kind === "running" ? `${formatSize(done)} of ${formatSize(row.size)}${st.bytesPerSec > 0 ? ` · ${formatSize(st.bytesPerSec)}/s` : ""}`
    : st.kind === "paused" ? "Paused"
    : st.kind === "failed" || st.kind === "stopped" ? st.message
    : st.kind === "removing" ? "Removing from Discord…"
    : "Couldn't remove everything";
  return (
    <li
      className="xfer"
      data-testid="transfer"
      data-id={row.id}
      data-name={row.name}
      data-state={cancelling ? "cancelling" : st.kind}
      data-done={done}
      data-size={row.size}
    >
      <Icon name={row.direction === "up" ? "upload" : "download"} size={15} />
      <span className="xfer__name" title={row.name}>
        {row.name}
      </span>
      {/* removal rows (`del:…`) have nothing to cancel */}
      {/^(up|down):/.test(row.id) ? (
        <IconButton icon="x" label={`Cancel ${row.name}`} size="s" onClick={onCancel} disabled={cancelling} />
      ) : (
        <span />
      )}
      <ProgressBar
        className="xfer__bar"
        label={`${row.name} ${row.direction === "up" ? "upload" : "download"}`}
        done={piecesDone}
        total={total}
        value={row.size > 0 ? done / row.size : 0}
        status={st.kind === "failed" || st.kind === "stopped" ? "failed" : st.kind === "paused" ? "paused" : "running"}
        size="s"
      />
      <span className="xfer__meta">{label}</span>
    </li>
  );
}

function GateView({ gate, onSignIn }: { gate: Gate; onSignIn: () => void }) {
  if (gate.kind === "chooseChannel") {
    return (
      <EmptyState title="Choose a vault channel" art="hash">
        This preview can't pick one yet. Choose it in DiscVault 0.1.4 or on the website, then open this again.
      </EmptyState>
    );
  }
  const step = gate.kind === "welcome" ? gate.step : { kind: "idle" as const };
  const busy = step.kind === "waking" || step.kind === "waitingForBrowser";
  return (
    <EmptyState
      title="Sign in to DiscVault"
      actions={
        <Button variant="primary" icon="user" busy={busy} onClick={onSignIn}>
          Sign in with Discord
        </Button>
      }
    >
      {step.kind === "waking"
        ? "Waking up DiscVault's server…"
        : step.kind === "waitingForBrowser"
          ? "Finish signing in in your browser."
          : step.kind === "failed"
            ? step.message
            : "This preview keeps its own sign-in, separate from the installed DiscVault."}
    </EmptyState>
  );
}

function statusText(s: Status | undefined): string {
  if (!s) return "Starting…";
  switch (s.kind) {
    case "quiet":
      return "";
    case "updating":
      return "Refreshing…";
    case "note":
    case "problem":
      return s.text;
  }
}

function toItem(f: FileRow): FileItem {
  return {
    id: f.id,
    name: f.name,
    kind: kindOf(f.name),
    size: f.size,
    pieces: f.pieces,
    modified: f.added,
  };
}
