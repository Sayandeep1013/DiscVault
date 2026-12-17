import { DriveApp, type HostLinks, type HostRequest, type Pickers, useMemoryNav } from "@discvault/screens";
import { Button, cx, DiscMark, DvRoot, Icon, type Theme, ToastView } from "@discvault/ui";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import type { AppUpdate } from "./generated/AppUpdate";
import type { Gate } from "./generated/Gate";
import type { Snapshot } from "./generated/Snapshot";
import type { Status } from "./generated/Status";
import type { About, DeepLink, TauriBackend } from "./TauriBackend";

/** A request for the drive, without its id (ask() numbers it). */
type Ask = { kind: "transfers" } | { kind: "join"; code: string } | { kind: "open"; route: Extract<HostRequest, { kind: "open" }>["route"] };

let asked = 0;

/** What a `discvault://` link asks the drive for. */
export function askOf(link: DeepLink): Ask {
  if (link.kind === "join") return { kind: "join", code: link.code };
  return { kind: "open", route: { view: "drive", driveId: link.drive, path: link.path, ...(link.file ? { select: link.file } : {}) } };
}

/**
 * The desktop window: the same drive as the website (@discvault/screens DriveApp) on the engine
 * (TauriBackend), with in-memory routes (back and forward, the mouse's buttons too) and Windows'
 * own pickers. Before the library there is the engine's sign-in gate, drawn as the drive's
 * first-run screen; over everything, what the engine has to say (a download saved, a problem)
 * and a downloaded update.
 */
export function App({ backend }: { backend: TauriBackend }) {
  const [view, setView] = useState<EngineView | null>(null);
  const [about, setAbout] = useState<About | null>(null);
  // What a link or a note asks the drive to do (each once).
  const [request, setRequest] = useState<HostRequest | null>(null);
  const ask = useCallback((a: Ask) => {
    asked += 1;
    setRequest({ ...a, id: asked } as HostRequest);
  }, []);

  useEffect(() => {
    backend.about().then(setAbout, () => {});
  }, [backend]);

  useEffect(() => {
    // Every engine event comes with a snapshot; only what this page shows sets state, so a
    // transfer's progress doesn't redraw the drive from here (DriveApp has its own events).
    const off = backend.onSnapshot((s) => setView((v) => (v && sameView(v, s) ? v : viewOf(s))));
    backend.start().catch((e: unknown) => console.error("start failed", e));
    return off;
  }, [backend]);

  const gate = view?.gate.kind ?? "loading";
  const theme = savedTheme();
  return (
    <div className="desk" data-testid="app" data-gate={gate}>
      {!view ? (
        <DvRoot theme={theme} className="desk__screen" />
      ) : view.gate.kind === "ready" ? (
        <Drive backend={backend} request={request} ask={ask} />
      ) : (
        <DvRoot theme={theme} className="desk__screen">
          <GateScreen
            gate={view.gate}
            preview={about?.edition === "preview"}
            onSignIn={() => backend.signIn().catch(() => {})}
            onCancel={() => backend.cancelAddAccount().catch(() => {})}
            onPickChannel={() => backend.pickChannel().catch(() => {})}
          />
        </DvRoot>
      )}
      <Notes
        theme={theme}
        status={view?.status ?? { kind: "quiet" }}
        update={view?.update ?? { kind: "idle" }}
        paused={view?.paused ?? 0}
        onRestart={() => backend.restartToUpdate().catch(() => {})}
        onResume={() => {
          backend.resumeAll().catch(() => {});
          ask({ kind: "transfers" });
        }}
      />
    </div>
  );
}

/** What this page draws from the engine's snapshot. */
interface EngineView {
  gate: Gate;
  status: Status;
  update: AppUpdate;
  /** Transfers stopped when the app last closed, waiting for Resume. */
  paused: number;
}

const pausedIn = (s: Snapshot) => s.transfers.filter((t) => t.state.kind === "paused").length;

const viewOf = (s: Snapshot): EngineView => ({ gate: s.gate, status: s.status, update: s.update, paused: pausedIn(s) });

function sameView(v: EngineView, s: Snapshot): boolean {
  return (
    JSON.stringify(v.gate) === JSON.stringify(s.gate) &&
    JSON.stringify(v.status) === JSON.stringify(s.status) &&
    JSON.stringify(v.update) === JSON.stringify(s.update) &&
    v.paused === pausedIn(s)
  );
}

/** The theme the drive saved (Settings > Appearance), for the screens drawn outside it. */
function savedTheme(): Theme {
  try {
    const t = window.localStorage.getItem("dv-theme");
    return t === "light" || t === "dark" || t === "system" ? t : "system";
  } catch {
    return "system";
  }
}

/**
 * The drive, signed in. Its routes live as long as it does. Copy link gives the website's link.
 * A `discvault://` link (the one DiscVault was opened with, or one clicked since) waits in the
 * shell until the drive is open, then goes to the drive: Join for an invite, or that drive or file.
 */
const Drive = memo(function Drive({ backend, request, ask }: { backend: TauriBackend; request: HostRequest | null; ask: (a: Ask) => void }) {
  const nav = useMemoryNav();
  useEffect(() => {
    const take = () => {
      backend.takeLink().then(
        (link) => {
          if (link) ask(askOf(link));
        },
        () => {},
      );
    };
    take();
    return backend.onLink(take);
  }, [backend, ask]);
  const [site, setSite] = useState<string | null>(null);
  useEffect(() => {
    backend.about().then((a) => setSite(a.site), () => {});
  }, [backend]);
  const links = useMemo((): HostLinks => (site ? { site } : {}), [site]);
  const pickers = useMemo(
    (): Pickers => ({
      files: () => backend.pickFiles(),
      folder: () => backend.pickFolder(),
      fromPaths: (paths) => backend.fromPaths(paths),
    }),
    [backend],
  );
  return <DriveApp backend={backend} nav={nav} pickers={pickers} links={links} request={request} />;
});

interface Step {
  title: string;
  done: boolean;
  body: ReactNode;
  action?: ReactNode;
}

/**
 * Signing in and choosing the vault channel, as the drive's first-run screen: the disc on the
 * left, the steps on the right. The engine opens the browser and carries on when it's done.
 */
function GateScreen({
  gate,
  preview,
  onSignIn,
  onCancel,
  onPickChannel,
}: {
  gate: Exclude<Gate, { kind: "ready" }>;
  preview: boolean;
  onSignIn: () => void;
  onCancel: () => void;
  onPickChannel: () => void;
}) {
  const step = gate.step;
  const waiting = step.kind === "waitingForBrowser";
  const busy = step.kind === "waking" || waiting;
  const signedIn = gate.kind === "chooseChannel";
  const words = (idle: ReactNode, inBrowser: string) =>
    step.kind === "waking"
      ? "Waking up DiscVault's server…"
      : waiting
        ? inBrowser
        : step.kind === "failed"
          ? step.message
          : idle;
  const steps: Step[] = [
    {
      title: "Sign in with Discord",
      done: signedIn,
      body: signedIn
        ? "Signed in."
        : words(
            <>
              Your browser opens on Discord. Press <b>Authorize</b>, then come back: DiscVault carries on by itself.
              {preview ? " This preview keeps its own sign-in, separate from the installed DiscVault." : ""}
            </>,
            "Finish signing in in your browser, then come back here.",
          ),
      action: signedIn ? undefined : (
        <GateButtons busy={busy} waiting={waiting} icon="user" label={step.kind === "failed" ? "Try again" : "Sign in with Discord"} onGo={onSignIn} onCancel={onCancel} />
      ),
    },
    {
      title: "Choose a channel for your files",
      done: false,
      body: words(
        "Pick a channel in a Discord server you own. Your files' pieces go there, and only people you invite can see them. Pick it once; it stays chosen.",
        "Finish choosing in your browser, then come back here.",
      ),
      action: <GateButtons busy={busy} waiting={false} icon="hash" label={step.kind === "failed" ? "Try again" : "Choose in the browser"} onGo={onPickChannel} onCancel={onCancel} />,
    },
    {
      title: "Upload your first file",
      done: false,
      body: "Drop a file or a whole folder on the window. Big ones are fine: each is cut into 9 MB pieces.",
    },
  ];
  const current = steps.findIndex((s) => !s.done);
  return (
    <div className="dv-welcome">
      <div className="dv-welcome__art" data-surface="rail">
        <div className="dv-welcome__brand">
          <DiscMark size={26} variant="reverse" />
          <span>DiscVault</span>
        </div>
        <DiscMark size={300} variant="reverse" assemble className="dv-welcome__disc" />
        <p className="dv-welcome__claim">
          Every file is cut into 9 MB pieces and posted to a channel only you control. Downloads join them back and check every piece.
        </p>
      </div>
      <div className="dv-welcome__steps">
        <h1 className="dv-title dv-welcome__h">Keep big files in your own Discord server</h1>
        <p className="dv-welcome__lead">Three steps, about five minutes, once. DiscVault never sees your Discord password.</p>
        <ol className="dv-steps">
          {steps.map((s, i) => (
            <li key={s.title} className={cx("dv-step", s.done && "is-done", i === current && "is-current")}>
              <span className="dv-step__n" aria-hidden="true">
                {s.done ? <Icon name="check" size={14} /> : i + 1}
              </span>
              <div className="dv-step__body">
                <b>
                  {s.title}
                  {s.done ? <span className="dv-visually-hidden"> (done)</span> : null}
                </b>
                {i === current || s.done ? <p>{s.body}</p> : null}
                {i === current && s.action ? <div className="dv-step__act">{s.action}</div> : null}
              </div>
            </li>
          ))}
        </ol>
        <p className="dv-welcome__foot">
          Already use DiscVault on another PC? Sign in with the same Discord account and your files are all here.
        </p>
      </div>
    </div>
  );
}

function GateButtons({
  busy,
  waiting,
  icon,
  label,
  onGo,
  onCancel,
}: {
  busy: boolean;
  waiting: boolean;
  icon: "user" | "hash";
  label: string;
  onGo: () => void;
  onCancel: () => void;
}) {
  return (
    <>
      <Button variant="primary" icon={icon} busy={busy} onClick={onGo}>
        {label}
      </Button>
      {waiting ? (
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
      ) : null}
    </>
  );
}

/**
 * What the engine says (a file saved to the Downloads folder, a problem) and a downloaded update,
 * as toasts at the bottom of the window. A note goes after 8 s; a problem and the update stay
 * until dismissed. One timer, only while a note shows: nothing runs while idle.
 *
 * "1 upload was interrupted": it stays while something waits for Resume, with Resume on it
 * (which also opens Transfers, where each one shows what it sent).
 */
function Notes({
  theme,
  status,
  update,
  paused,
  onRestart,
  onResume,
}: {
  theme: Theme;
  status: Status;
  update: AppUpdate;
  paused: number;
  onRestart: () => void;
  onResume: () => void;
}) {
  const text = status.kind === "note" || status.kind === "problem" ? status.text : null;
  const [gone, setGone] = useState<string | null>(null);
  const [updateGone, setUpdateGone] = useState<string | null>(null);
  const interrupted = status.kind === "note" && paused > 0 && /interrupted/i.test(status.text);
  useEffect(() => {
    if (!text || status.kind !== "note" || interrupted) return;
    const t = setTimeout(() => setGone(text), 8000);
    return () => clearTimeout(t);
  }, [text, status.kind, interrupted]);
  const ready = update.kind === "ready" ? update.value : null;
  const showText = text && text !== gone ? text : null;
  const showUpdate = ready && ready !== updateGone ? ready : null;
  return (
    <DvRoot theme={theme} className="desk-notes" role="status" data-testid="status">
      {showUpdate ? (
        <ToastView
          icon="download"
          message={`DiscVault ${showUpdate} is ready.`}
          action={{ label: "Restart to update", onClick: onRestart }}
          onDismiss={() => setUpdateGone(showUpdate)}
        />
      ) : null}
      {showText ? (
        <ToastView
          icon={status.kind === "problem" ? "warn" : "info"}
          tone={status.kind === "problem" ? "warn" : "default"}
          message={showText}
          action={
            interrupted
              ? {
                  label: paused > 1 ? "Resume all" : "Resume",
                  onClick: () => {
                    setGone(showText);
                    onResume();
                  },
                }
              : undefined
          }
          onDismiss={() => setGone(showText)}
        />
      ) : null}
    </DvRoot>
  );
}
