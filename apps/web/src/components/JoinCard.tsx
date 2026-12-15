// The invite page's card: what the link leads to, then Sign in with Discord or
// Join. No hooks here, so it renders the same on the server and in tests.

import { VaultMark } from "@/components/Blueprint";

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

/** Signs in with Discord and comes back to this invite page. */
export function signInHref(code: string): string {
  return `/api/auth/login?next=${encodeURIComponent(`/join/${code}`)}`;
}

const solid =
  "lettering inline-flex items-center gap-3 px-6 py-3 text-base font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors disabled:opacity-60";

export function JoinCard({
  state,
  code,
  onJoin,
  onSignIn,
}: {
  state: JoinState;
  code: string;
  onJoin: () => void;
  onSignIn: () => void;
}) {
  const server = "server" in state ? state.server : null;
  return (
    <section className="blueprint-panel p-8 w-full max-w-lg flex flex-col gap-5" aria-labelledby="join-title">
      <div className="flex items-center gap-3 text-blueprint-cyan">
        <VaultMark size={30} />
        <span className="lettering text-xl font-semibold leading-none">DiscVault</span>
      </div>

      {state.kind === "loading" && <p className="text-blueprint-muted text-sm" role="status">Opening the invite</p>}

      {state.kind === "invalid" && (
        <>
          <h1 id="join-title" className="lettering text-3xl font-semibold text-blueprint-cyan leading-none">Invite not found</h1>
          <p className="text-red-400 text-sm" role="alert">{state.message}</p>
          <p className="text-blueprint-muted text-sm">Ask the person who sent it for a new link.</p>
        </>
      )}

      {server && (
        <>
          <p className="text-blueprint-muted text-sm">{server.ownerName} invited you to</p>
          <h1 id="join-title" className="lettering text-4xl font-semibold text-blueprint-cyan leading-none break-words">{server.name}</h1>
          <dl className="lettering grid grid-cols-2 border border-blueprint-border text-[11px]">
            <div className="px-3 py-2 border-r border-blueprint-border">
              <dt className="uppercase text-blueprint-muted text-[10px]">Members</dt>
              <dd className="text-blueprint-cyan text-base font-semibold">{server.memberCount}</dd>
            </div>
            <div className="px-3 py-2">
              <dt className="uppercase text-blueprint-muted text-[10px]">Files</dt>
              <dd className="text-blueprint-cyan text-base font-semibold">{server.fileCount}</dd>
            </div>
          </dl>
        </>
      )}

      {state.kind === "preview" && !state.signedIn && (
        <div className="flex flex-col gap-2">
          <a href={signInHref(code)} onClick={onSignIn} className={solid}>Sign in with Discord to join</a>
          <p className="text-blueprint-muted text-xs">You come back here and join. You don&apos;t need to be in their Discord server.</p>
        </div>
      )}
      {state.kind === "preview" && state.signedIn && (
        <div>
          <button type="button" onClick={onJoin} className={solid}>Join {state.server.name}</button>
        </div>
      )}
      {state.kind === "joining" && (
        <div>
          <button type="button" disabled className={solid}>Joining</button>
        </div>
      )}
      {state.kind === "failed" && (
        <p className="text-red-400 text-sm border-l-2 border-red-400 pl-3" role="alert">{state.message}</p>
      )}
    </section>
  );
}
