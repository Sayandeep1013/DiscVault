"use client";
import { Button, formatCount, Icon, Spinner } from "@discvault/ui";
import { signInHref } from "./links";
import { DiscordMark } from "./Split";

export interface InviteServer {
  name: string;
  ownerName: string;
  memberCount: number;
  fileCount: number;
}

export type JoinState =
  | { kind: "loading" }
  | { kind: "invalid"; message: string }
  | { kind: "preview"; server: InviteServer; signedIn: boolean }
  | { kind: "joining"; server: InviteServer }
  | { kind: "failed"; server: InviteServer | null; message: string };

/** The same invite for the desktop app: it opens its Join dialog on the code (desktop 0.2). */
export function appJoinHref(code: string): string {
  return `discvault://join/${encodeURIComponent(code)}`;
}

/** The invite page's words: where the link leads, then Sign in with Discord or Join. */
export function JoinView({ state, code, onJoin, onSignIn }: { state: JoinState; code: string; onJoin: () => void; onSignIn: () => void }) {
  const server = "server" in state ? state.server : null;
  if (state.kind === "loading") {
    return (
      <p className="dv-split__sub" role="status">
        <Spinner size={14} /> Opening the invite
      </p>
    );
  }
  if (state.kind === "invalid") {
    return (
      <>
        <h1 className="dv-split__h dv-title">Invite not found</h1>
        <p className="dv-site__alert" role="alert">
          <Icon name="warn" size={16} />
          <span>{state.message}</span>
        </p>
        <p className="dv-split__sub">Ask the person who sent it for a new link.</p>
        <div className="dv-split__actions">
          <a href="/" className="dv-btn dv-btn--secondary">
            <span className="dv-btn__label">Go to My files</span>
          </a>
        </div>
      </>
    );
  }
  return (
    <>
      {server ? (
        <>
          <p className="dv-split__sub">{server.ownerName} invited you to</p>
          <h1 className="dv-split__h dv-title">{server.name}</h1>
          <dl className="dv-split__stats">
            <div>
              <dt>People</dt>
              <dd className="dv-num">{formatCount(server.memberCount)}</dd>
            </div>
            <div>
              <dt>Files</dt>
              <dd className="dv-num">{formatCount(server.fileCount)}</dd>
            </div>
          </dl>
          <p className="dv-split__note">Everyone in a drive can download every file in it. You don&apos;t need to be in their Discord server.</p>
        </>
      ) : (
        <h1 className="dv-split__h dv-title">Join a drive</h1>
      )}
      {state.kind === "preview" && !state.signedIn ? (
        <div className="dv-split__actions">
          <a href={signInHref(code)} onClick={onSignIn} className="dv-btn dv-btn--primary dv-btn--l">
            <DiscordMark />
            <span className="dv-btn__label">Sign in with Discord to join</span>
          </a>
          <p className="dv-split__note">You come back here and join.</p>
        </div>
      ) : null}
      {state.kind === "preview" && state.signedIn ? (
        <div className="dv-split__actions">
          <Button variant="primary" size="l" icon="userPlus" onClick={onJoin}>
            Join {state.server.name}
          </Button>
        </div>
      ) : null}
      {state.kind === "preview" ? (
        <p className="dv-split__note dv-split__applink">
          Have the desktop app? <a href={appJoinHref(code)}>Open in the DiscVault app</a>
        </p>
      ) : null}
      {state.kind === "joining" ? (
        <div className="dv-split__actions">
          <Button variant="primary" size="l" busy>
            Joining
          </Button>
        </div>
      ) : null}
      {state.kind === "failed" ? (
        <p className="dv-site__alert" role="alert">
          <Icon name="warn" size={16} />
          <span>{state.message}</span>
        </p>
      ) : null}
    </>
  );
}
