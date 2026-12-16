import type { DriveFile, Transfer, UploadItem } from "@discvault/drive";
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
  ProgressBar,
  StatusPill,
} from "@discvault/ui";
import { useEffect, useMemo, useReducer, useState } from "react";
import type { AppUpdate } from "./generated/AppUpdate";
import type { Gate } from "./generated/Gate";
import type { Status } from "./generated/Status";
import { initialState, reduce } from "./state";
import { type About, OWN_DRIVE, type TauriBackend } from "./TauriBackend";

/**
 * The T1.4 preview: the file list and a transfers panel from @discvault/ui,
 * fed through the real DriveBackend interface (@discvault/drive). The shared
 * drive screens (@discvault/screens DriveApp) take over in T2, once the engine
 * has the catalogue commands and the screens take Explorer drops.
 */
export function App({ backend }: { backend: TauriBackend }) {
  const [state, dispatch] = useReducer(reduce, initialState);
  const [about, setAbout] = useState<About | null>(null);
  const preview = about?.edition === "preview";

  useEffect(() => {
    backend.about().then(setAbout, () => {});
  }, [backend]);

  useEffect(() => {
    let alive = true;
    // the top level of every drive, again whenever the engine says the library changed
    const refresh = async () => {
      try {
        const drives = await backend.drives();
        const lists = await Promise.all(drives.map((d) => backend.list({ view: "folder", driveId: d.id, folderId: null })));
        if (alive) dispatch({ type: "files", files: lists.flatMap((l) => l.files) });
      } catch (e: unknown) {
        if (alive) dispatch({ type: "problem", message: e instanceof Error ? e.message : String(e) });
      }
    };
    const offEngine = backend.onSnapshot((snapshot) => dispatch({ type: "engine", snapshot }));
    const offDrive = backend.subscribe((event) => {
      dispatch({ type: "drive", event });
      if (event.type === "changed") void refresh();
    });
    backend.start().catch((e: unknown) => dispatch({ type: "problem", message: String(e) }));
    return () => {
      alive = false;
      offEngine();
      offDrive();
    };
  }, [backend]);

  useEffect(() => {
    if (!backend.onNativeDrop) return;
    return backend.onNativeDrop((e) => {
      if (e.type === "enter" || e.type === "over") dispatch({ type: "drag", over: true });
      else if (e.type === "leave") dispatch({ type: "drag", over: false });
      else {
        dispatch({ type: "dropped", paths: e.paths });
        if (e.paths.length > 0) {
          // the preview uploads drops as 0.1.x does: into the newest vault, at the top
          const items: UploadItem[] = e.paths.map((path) => ({
            name: path.split(/[\\/]/).pop() ?? path,
            size: 0,
            folder: "",
            source: { kind: "path", path },
          }));
          backend
            .upload({ driveId: OWN_DRIVE, folderId: null }, items)
            .then(() => dispatch({ type: "problem", message: null }))
            .catch((err: unknown) => dispatch({ type: "problem", message: err instanceof Error ? err.message : String(err) }));
        }
      }
    });
  }, [backend]);

  const engine = state.engine;
  // only when the library changes, not on every progress event
  const items = useMemo(() => state.files.map(toItem), [state.files]);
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
        {preview ? (
          <Badge variant="tag" tone="marigold">
            Preview
          </Badge>
        ) : null}
        <span className="app__spacer" />
        {engine ? <UpdateNote update={engine.update} onRestart={() => backend.restartToUpdate().catch(() => {})} /> : null}
        {engine?.account ? <span className="app__account">{engine.account.username}</span> : null}
        {/* a background refresh says "Refreshing…" in the status line; no spinner here for it */}
        <StatusPill status={engine ? "connected" : "connecting"} />
      </header>

      <main className="app__main">
        {!engine ? null : !ready ? (
          <GateView
            gate={engine.gate}
            preview={preview}
            onSignIn={() => backend.signIn().catch(() => {})}
            onPickChannel={() => backend.pickChannel().catch(() => {})}
          />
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
        {engine && state.transfers.length === 0 && state.finished.length === 0 ? (
          <p className="app__quiet">Nothing moving. Drop files on the window to upload.</p>
        ) : null}
        <ul className="app__list">
          {state.transfers.map((t) => (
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

function TransferItem({ row, cancelling, onCancel }: { row: Transfer; cancelling: boolean; onCancel: () => void }) {
  const done = row.bytesDone;
  const label =
    cancelling ? "Cancelling…"
    : row.status === "failed" ? (row.error ?? "Failed")
    : row.status === "queued" ? "Waiting"
    : `${formatSize(done)} of ${formatSize(row.size)}`;
  return (
    <li
      className="xfer"
      data-testid="transfer"
      data-id={row.id}
      data-name={row.name}
      data-state={cancelling ? "cancelling" : row.status}
      data-done={done}
      data-size={row.size}
    >
      <Icon name={row.direction === "up" ? "upload" : "download"} size={15} />
      <span className="xfer__name" title={row.name}>
        {row.name}
      </span>
      <IconButton icon="x" label={`Cancel ${row.name}`} size="s" onClick={onCancel} disabled={cancelling} />
      <ProgressBar
        className="xfer__bar"
        label={`${row.name} ${row.direction === "up" ? "upload" : "download"}`}
        done={row.piecesDone}
        total={row.pieces}
        value={row.size > 0 ? done / row.size : 0}
        status={row.status === "failed" ? "failed" : row.status === "queued" ? "paused" : "running"}
        size="s"
      />
      <span className="xfer__meta">{label}</span>
    </li>
  );
}

/** A newer DiscVault: downloading, then ready with Restart to update. */
function UpdateNote({ update, onRestart }: { update: AppUpdate; onRestart: () => void }) {
  switch (update.kind) {
    case "downloading":
      return (
        <span className="app__quiet" data-testid="update">
          Downloading an update… {update.value}%
        </span>
      );
    case "ready":
      return (
        <Button variant="primary" size="s" icon="download" onClick={onRestart} data-testid="update">
          Restart to update to {update.value}
        </Button>
      );
    case "restarting":
      return (
        <span className="app__quiet" data-testid="update">
          Restarting…
        </span>
      );
    default:
      return null;
  }
}

function GateView({
  gate,
  preview,
  onSignIn,
  onPickChannel,
}: {
  gate: Gate;
  preview: boolean;
  onSignIn: () => void;
  onPickChannel: () => void;
}) {
  if (gate.kind === "chooseChannel") {
    const step = gate.step;
    return (
      <EmptyState
        title="Choose a vault channel"
        art="hash"
        actions={
          <Button variant="primary" icon="hash" busy={step.kind === "waking" || step.kind === "waitingForBrowser"} onClick={onPickChannel}>
            Choose in the browser
          </Button>
        }
      >
        {step.kind === "failed"
          ? step.message
          : step.kind === "waitingForBrowser"
            ? "Finish choosing in your browser."
            : "DiscVault keeps your files in one Discord channel. Pick it once; it stays chosen."}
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
            : preview
              ? "This preview keeps its own sign-in, separate from the installed DiscVault."
              : "DiscVault opens your browser to sign in with Discord."}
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

function toItem(f: DriveFile): FileItem {
  return {
    id: f.id,
    name: f.name,
    kind: kindOf(f.name),
    size: f.size,
    pieces: f.pieces,
    // the engine sends it formatted for now (see TauriBackend.fileOf)
    dateText: f.addedAt,
  };
}
