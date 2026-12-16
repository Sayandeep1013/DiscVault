"use client";

import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { type InviteServer, type JoinState, JoinView } from "@/site/JoinView";
import { Split } from "@/site/Split";

// /join/<code>: shows where the invite leads, signs you in with Discord when
// needed (the code is kept through sign-in), joins, and opens the drive.
// Joining by itself after sign-in only happens when this tab asked for it, so a
// link alone can never add someone to a server.
const PENDING = "dv_join_pending";

export default function JoinPage() {
  const router = useRouter();
  const params = useParams<{ code: string }>();
  const code = params?.code ?? "";
  const [state, setState] = useState<JoinState>({ kind: "loading" });

  const accept = useCallback(
    async (server: InviteServer) => {
      setState({ kind: "joining", server });
      try {
        const res = await fetch(`/api/v2/invites/${encodeURIComponent(code)}/accept`, { method: "POST" });
        const data = (await res.json().catch(() => ({}))) as { server?: { id: string }; error?: string };
        if (res.status === 401) {
          setState({ kind: "preview", server, signedIn: false });
          return;
        }
        if (!res.ok || !data.server) throw new Error(data.error ?? `HTTP ${res.status}`);
        router.replace(`/drive/${encodeURIComponent(data.server.id)}`);
      } catch (err) {
        setState({ kind: "failed", server, message: err instanceof Error ? err.message : String(err) });
      }
    },
    [code, router]
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await fetch(`/api/v2/invites/${encodeURIComponent(code)}`).catch(() => null);
      const data = (await res?.json().catch(() => ({}))) as { server?: InviteServer; error?: string } | undefined;
      if (cancelled) return;
      if (!res || res.status >= 500) {
        setState({ kind: "invalid", message: "DiscVault isn't answering. It may be waking up: reload this page in a minute." });
        return;
      }
      if (!res.ok || !data?.server) {
        setState({ kind: "invalid", message: data?.error ?? "This invite is invalid or has expired" });
        return;
      }
      // A failed check counts as signed out: Sign in then brings you back here.
      const meRes = await fetch("/api/auth/me").catch(() => null);
      const me = ((await meRes?.json().catch(() => null)) ?? {}) as { authenticated?: boolean };
      if (cancelled) return;
      const signedIn = me.authenticated === true;
      const pending = window.sessionStorage.getItem(PENDING) === code;
      if (pending) window.sessionStorage.removeItem(PENDING);
      if (signedIn && pending) void accept(data.server);
      else setState({ kind: "preview", server: data.server, signedIn });
    })();
    return () => {
      cancelled = true;
    };
  }, [code, accept]);

  return (
    <Split
      claim={
        // A dead link shouldn't promise a drive: say what DiscVault is instead.
        state.kind === "invalid"
          ? "DiscVault keeps files in pieces on a Discord server. Invite links can expire or be revoked; ask whoever sent it for a new one."
          : "A friend shared a drive with you. Its files stay in their Discord server, in pieces; you can open and download every one."
      }
    >
      <JoinView
        state={state}
        code={code}
        onJoin={() => {
          if (state.kind === "preview") void accept(state.server);
        }}
        onSignIn={() => window.sessionStorage.setItem(PENDING, code)}
      />
    </Split>
  );
}
