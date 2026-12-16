"use client";
import type { DriveError, DriveFolder } from "@discvault/drive";
import { Button, Dialog, EmptyState, formatCount, formatSize, Icon, plural, ProgressBar, SkeletonRows, useToast } from "@discvault/ui";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useActions } from "../app/actions";
import { useDrive } from "../app/context";
import { failReason } from "../parts/LoadFailed";
import {
  canSaveFolders,
  type DirHandle,
  type DownloadPlan,
  downloadTree,
  freeName,
  planFolderDownload,
  type TreeProgress,
  type TreeResult,
  withRoot,
} from "../lib/folder-download";

/** One by one: up to this many without asking, up to ONE_BY_ONE_MAX after a confirmation. */
const ONE_BY_ONE_QUIET = 10;
export const ONE_BY_ONE_MAX = 50;

type Step =
  | { kind: "planning" }
  | { kind: "plan-failed"; error: DriveError | Error }
  | { kind: "ready"; note?: string }
  | { kind: "confirm-many" }
  | { kind: "running"; progress: TreeProgress }
  | { kind: "finished"; result: TreeResult; progress: TreeProgress; files: DownloadPlan["files"] };

type Picker = (opts?: { mode?: "read" | "readwrite"; id?: string }) => Promise<DirHandle>;

/**
 * Download a whole folder on the website: the browser asks for a folder on your computer, the tree
 * is made there and every file streams into its place. Where the browser can't (Firefox, Safari),
 * it says so and offers the files one by one, or opening the folder.
 */
export function FolderDownloadDialog({ folder, onClose }: { folder: DriveFolder; onClose: () => void }) {
  const { backend, nav } = useDrive();
  const actions = useActions();
  const toast = useToast();
  const [plan, setPlan] = useState<DownloadPlan | null>(null);
  const [step, setStep] = useState<Step>({ kind: "planning" });
  const [attempt, setAttempt] = useState(0);
  const dir = useRef<DirHandle | null>(null);
  /** The plan under the top folder actually made on disk ("The Series (2)" if one was there). Carry on and Try again reuse it. */
  const onDisk = useRef<DownloadPlan | null>(null);
  const abort = useRef<AbortController | null>(null);
  const supported = canSaveFolders() && !!backend.openFile;

  useEffect(() => {
    let live = true;
    setStep({ kind: "planning" });
    planFolderDownload(backend, folder)
      .then((p) => {
        if (!live) return;
        setPlan(p);
        setStep({ kind: "ready" });
      })
      .catch((error: unknown) => live && setStep({ kind: "plan-failed", error: error instanceof Error ? error : new Error(String(error)) }));
    return () => {
      live = false;
    };
  }, [backend, folder, attempt]);

  // Closing the dialog stops a download that's running.
  useEffect(() => () => abort.current?.abort(), []);

  const run = useCallback(
    async (files: DownloadPlan["files"]) => {
      const target = dir.current;
      const placed = onDisk.current;
      if (!placed || !target || !backend.openFile) return;
      const ctl = new AbortController();
      abort.current = ctl;
      const only = { dirs: placed.dirs, files };
      const first: TreeProgress = { filesDone: 0, filesTotal: files.length, bytesDone: 0, bytesTotal: files.reduce((n, f) => n + f.size, 0), current: files[0] ?? null };
      setStep({ kind: "running", progress: first });
      let last = first;
      let drawn = 0;
      const result = await downloadTree(target, only, {
        openFile: (ref, signal) => (backend.openFile as NonNullable<typeof backend.openFile>).call(backend, ref, signal),
        signal: ctl.signal,
        onProgress: (p) => {
          // Bytes arrive in many small chunks: redraw on a new file, or at most ten times a second.
          const now = Date.now();
          const moved = p.current !== last.current || p.filesDone !== last.filesDone;
          last = p;
          if (!moved && now - drawn < 100) return;
          drawn = now;
          setStep({ kind: "running", progress: p });
        },
      });
      abort.current = null;
      setStep({ kind: "finished", result, progress: last, files });
      if (!result.cancelled && !result.failed.length) toast.show({ icon: "check", tone: "ok", message: `${placed.root} is saved: ${plural(result.done.length, "file")}` });
    },
    [backend, toast]
  );

  const choose = async () => {
    const w = window as unknown as { showDirectoryPicker?: Picker };
    if (!w.showDirectoryPicker || !plan) return;
    try {
      dir.current = await w.showDirectoryPicker({ mode: "readwrite", id: "discvault-download" });
    } catch (e) {
      // Dismissed: back to the start, nothing said. Refused: say why.
      const err = e as { name?: unknown; message?: unknown } | null;
      if (err?.name === "AbortError") return setStep({ kind: "ready" });
      const why = typeof err?.message === "string" && err.message ? err.message : String(e);
      return setStep({ kind: "ready", note: `The browser didn't give DiscVault that folder: ${why}. Pick another one, such as Downloads.` });
    }
    // Never into a folder that's already there: "The Series (2)" next to it instead.
    try {
      const root = await freeName(dir.current, plan.root);
      const placed = withRoot(plan, root);
      onDisk.current = { ...placed, root };
      await run(placed.files);
    } catch (e) {
      setStep({ kind: "ready", note: `Couldn't look inside that folder: ${(e as { message?: string } | null)?.message ?? String(e)}. Pick another one, such as Downloads.` });
    }
  };

  const oneByOne = async () => {
    if (!plan) return;
    try {
      await backend.download(plan.files.map((f) => f.ref));
      toast.show({ icon: "download", message: `Downloading ${plural(plan.files.length, "file")} from ${folder.name}` });
      onClose();
    } catch (e) {
      setStep({ kind: "ready", note: e instanceof Error ? e.message : String(e) });
    }
  };

  const openFolder = () => {
    onClose();
    nav.go(actions.routeOf(folder));
  };

  const running = step.kind === "running";
  const title = `Download “${folder.name}”`;

  let body: ReactNode;
  let footer: ReactNode;
  if (step.kind === "planning") {
    body = <SkeletonRows rows={3} label={`Counting what's in ${folder.name}`} />;
    footer = <Button onClick={onClose}>Cancel</Button>;
  } else if (step.kind === "plan-failed") {
    body = (
      <EmptyState art={(step.error as DriveError).unreachable ? "cloudOff" : "warn"} size="s" title={`What's in ${folder.name} didn't load`}>
        {failReason(step.error as DriveError)}
      </EmptyState>
    );
    footer = (
      <>
        <Button onClick={onClose}>Close</Button>
        <Button variant="primary" icon="refresh" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
      </>
    );
  } else if (!plan) {
    body = null;
    footer = null;
  } else if (step.kind === "running") {
    const p = step.progress;
    body = (
      <div className="dv-fdl">
        <ProgressBar
          label={`${folder.name} download`}
          value={p.bytesTotal ? p.bytesDone / p.bytesTotal : p.filesTotal ? p.filesDone / p.filesTotal : 0}
          valueText={`${p.filesDone} of ${p.filesTotal} files`}
        />
        <div className="dv-fdl__nums">
          <span>
            <b className="dv-num">{formatCount(p.filesDone)}</b> of {plural(p.filesTotal, "file")}
          </span>
          <span className="dv-num">
            {formatSize(p.bytesDone)} of {formatSize(p.bytesTotal)}
          </span>
        </div>
        <p className="dv-fdl__now" aria-live="polite">
          {p.current ? (
            <>
              <Icon name="download" size={15} /> {p.current.from}
            </>
          ) : (
            "Finishing…"
          )}
        </p>
        <p className="dv-dim dv-fdl__p">Keep this tab open until it's done. Each file goes straight into its folder.</p>
      </div>
    );
    footer = (
      <Button icon="x" onClick={() => abort.current?.abort()}>
        Cancel
      </Button>
    );
  } else if (step.kind === "finished") {
    const { result } = step;
    const head = result.cancelled
      ? `Stopped. ${plural(result.done.length, "file")} saved; the one being written was removed.`
      : result.failed.length
        ? `${plural(result.done.length, "file")} saved, ${plural(result.failed.length, "file")} didn't come.`
        : `All ${plural(result.done.length, "file")} saved in “${onDisk.current?.root ?? plan.root}”, with every folder in place.`;
    body = (
      <div className="dv-fdl">
        <p className="dv-fdl__head" role="status">
          <Icon name={result.cancelled || result.failed.length ? "warn" : "check"} size={18} />
          <span>{head}</span>
        </p>
        {result.failed.length ? (
          <ul className="dv-fdl__fails" aria-label="Files that didn't come">
            {result.failed.slice(0, 8).map(({ file, error }) => (
              <li key={file.ref.id}>
                <b>{file.from}</b>
                <span>{error}</span>
              </li>
            ))}
            {result.failed.length > 8 ? <li className="dv-dim">and {plural(result.failed.length - 8, "more file")}</li> : null}
          </ul>
        ) : null}
      </div>
    );
    const saved = new Set(result.done.map((f) => f.ref.id));
    const left = result.cancelled ? step.files.filter((f) => !saved.has(f.ref.id)) : result.failed.map((x) => x.file);
    footer = (
      <>
        <Button onClick={onClose}>Done</Button>
        {left.length ? (
          <Button variant="primary" icon="refresh" onClick={() => void run(left)}>
            {result.cancelled ? `Carry on (${plural(left.length, "file")} left)` : "Try again"}
          </Button>
        ) : null}
      </>
    );
  } else if (!supported) {
    const n = plan.files.length;
    const many = step.kind === "confirm-many";
    body = (
      <div className="dv-fdl">
        <Stats plan={plan} />
        <p className="dv-fdl__head">
          <Icon name="info" size={18} />
          <span>
            {backend.capabilities.localPaths
              ? "This app can't save a whole folder here yet."
              : "This browser can't save a folder. Chrome or Edge can, or use the desktop app, which recreates the tree on disk too."}
          </span>
        </p>
        {step.kind === "ready" && step.note ? (
          <p className="dv-fdl__head" role="alert">
            <Icon name="warn" size={18} />
            <span>{step.note}</span>
          </p>
        ) : null}
        {many ? (
          <p className="dv-fdl__p" role="alert">
            Your browser will start {plural(n, "download")} and may ask once to allow several. They all land in your Downloads folder, without the
            folders.
          </p>
        ) : n > ONE_BY_ONE_MAX ? (
          <p className="dv-dim dv-fdl__p">
            {formatCount(n)} files are too many to download one by one. Open the folder and pick the files you need.
          </p>
        ) : (
          <p className="dv-dim dv-fdl__p">You can still download its {plural(n, "file")} one by one, into your Downloads folder.</p>
        )}
      </div>
    );
    footer = (
      <>
        <Button onClick={openFolder}>Open the folder</Button>
        <Button
          variant="primary"
          icon="download"
          disabled={n === 0 || n > ONE_BY_ONE_MAX}
          disabledReason={n > ONE_BY_ONE_MAX ? `More than ${ONE_BY_ONE_MAX} files` : n === 0 ? "Nothing to download" : undefined}
          onClick={() => (n > ONE_BY_ONE_QUIET && !many ? setStep({ kind: "confirm-many" }) : void oneByOne())}
        >
          {many ? `Start ${plural(n, "download")}` : `Download the ${plural(n, "file")} one by one`}
        </Button>
      </>
    );
  } else {
    body = (
      <div className="dv-fdl">
        <Stats plan={plan} />
        <p className="dv-fdl__p">
          Your browser asks for a folder on your computer. DiscVault makes “{plan.root}” in it, with {plan.folders === 1 ? "the folder inside" : plan.folders ? `all ${plural(plan.folders, "folder")} inside` : "its files"},
          and saves every file in its place.
          {plan.renamed ? ` ${plural(plan.renamed, "name")} change${plan.renamed === 1 ? "s" : ""} to fit Windows.` : ""} If something of the same name is
          already there, it stays, and the new one is saved beside it with a number.
        </p>
        {plan.skipped.length ? (
          <ul className="dv-fdl__fails" aria-label="Files left out">
            {plan.skipped.slice(0, 5).map((x) => (
              <li key={x.from}>
                <b>{x.from}</b>
                <span>{x.reason}</span>
              </li>
            ))}
            {plan.skipped.length > 5 ? <li className="dv-dim">and {plural(plan.skipped.length - 5, "more file")}</li> : null}
          </ul>
        ) : null}
        {step.kind === "ready" && step.note ? (
          <p className="dv-fdl__head" role="alert">
            <Icon name="warn" size={18} />
            <span>{step.note}</span>
          </p>
        ) : null}
      </div>
    );
    footer = (
      <>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" icon="folderOpen" data-autofocus disabled={!plan.files.length && !plan.folders} onClick={() => void choose()}>
          Choose a folder
        </Button>
      </>
    );
  }

  return (
    <Dialog
      open
      onClose={() => {
        abort.current?.abort();
        onClose();
      }}
      dismissible={!running}
      title={title}
      description={running ? "Saving into the folder you picked" : `From ${folder.path.split("/").slice(0, -1).join(" / ") || "the top of the drive"}`}
      size="m"
      className="dv-fdl-dialog"
      footer={footer}
    >
      {body}
    </Dialog>
  );
}

function Stats({ plan }: { plan: DownloadPlan }) {
  return (
    <div className="dv-up__stats dv-fdl__stats">
      <div>
        <b className="dv-num">{formatCount(plan.files.length)}</b>
        <span>{plan.files.length === 1 ? "file" : "files"}</span>
      </div>
      <div>
        <b className="dv-num">{formatSize(plan.bytes)}</b>
        <span>in total</span>
      </div>
      <div>
        <b className="dv-num">{formatCount(plan.folders)}</b>
        <span>{plan.folders === 1 ? "folder inside" : "folders inside"}</span>
      </div>
    </div>
  );
}

