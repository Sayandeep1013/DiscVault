"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type CodeDrive, type CodesState, CodesView, driveForGuild, type OldCode } from "@/site/CodesView";
import { SiteFrame } from "@/site/SiteFrame";

// /codes: an old DISCVAULT: share code (from before invite links). POST /api/config reads it (no
// sign-in needed); your drives say whether you already have one in that Discord server. The code
// is kept in this tab through sign-in, so you come back to it.
const KEPT = "dv_old_code";

function keep(code: string | null) {
  try {
    if (code) window.sessionStorage.setItem(KEPT, code);
    else window.sessionStorage.removeItem(KEPT);
  } catch {
    /* storage blocked: the code just isn't kept */
  }
}

export default function CodesPage() {
  const [code, setCode] = useState("");
  const [state, setState] = useState<CodesState>({ kind: "idle" });
  const last = useRef("");

  const check = useCallback(async (raw: string) => {
    const inviteCode = raw.trim();
    if (!inviteCode) return;
    last.current = inviteCode;
    setState({ kind: "checking" });
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteCode }),
    }).catch(() => null);
    if (!res || res.status >= 500) {
      setState({ kind: "unreachable" });
      return;
    }
    const data = (await res.json().catch(() => ({}))) as { serverConfig?: OldCode; error?: string };
    if (!res.ok || !data.serverConfig) {
      setState({ kind: "invalid", message: data.error ?? "That isn't a DiscVault share code." });
      return;
    }
    const config = data.serverConfig;
    keep(inviteCode);
    // Signed in? A failed check counts as signed out: Sign in brings you back here.
    const meRes = await fetch("/api/auth/me").catch(() => null);
    const me = ((await meRes?.json().catch(() => null)) ?? {}) as { authenticated?: boolean };
    if (me.authenticated !== true) {
      setState({ kind: "found", config, signedIn: false, drive: null, drivesFailed: false });
      return;
    }
    const sRes = await fetch("/api/v2/servers").catch(() => null);
    const sd = (await sRes?.json().catch(() => null)) as { servers?: CodeDrive[] } | null;
    const servers = sd?.servers;
    if (!sRes?.ok || !Array.isArray(servers)) {
      setState({ kind: "found", config, signedIn: true, drive: null, drivesFailed: true });
      return;
    }
    setState({ kind: "found", config, signedIn: true, drive: driveForGuild(servers, config.guildId), drivesFailed: false });
  }, []);

  // Back from sign-in (or a reload): the code kept in this tab is checked again.
  useEffect(() => {
    let kept: string | null = null;
    try {
      kept = window.sessionStorage.getItem(KEPT);
    } catch {
      /* ignore */
    }
    if (kept) {
      setCode(kept);
      void check(kept);
    }
  }, [check]);

  return (
    <SiteFrame>
      <CodesView
        state={state}
        code={code}
        onCodeChange={(c) => {
          setCode(c);
          if (state.kind === "invalid") setState({ kind: "idle" });
        }}
        onCheck={() => void check(code)}
        onRetry={() => void check(last.current || code)}
        onLeave={() => keep(null)}
      />
    </SiteFrame>
  );
}
