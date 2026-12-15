"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { RailServer } from "@/lib/catalogue";
import {
  InviteSection, LeaveSection, MemberList, ServerNameForm, type InviteInfo, type MemberInfo,
} from "@/components/ServerSettings";

type Server = RailServer & { guildId: string };

async function errorOf(res: Response): Promise<string> {
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  return data.error ?? `HTTP ${res.status}`;
}

export default function ServerSettingsPage() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const [me, setMe] = useState<string | null>(null);
  const [server, setServer] = useState<Server | null>(null);
  const [missing, setMissing] = useState(false);
  const [members, setMembers] = useState<MemberInfo[]>([]);
  const [invites, setInvites] = useState<InviteInfo[]>([]);
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ url: string; hint: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  const owner = server?.role === "owner";
  const base = `/api/v2/servers/${encodeURIComponent(id)}`;

  const load = useCallback(async () => {
    const meRes = await fetch("/api/auth/me");
    const meData = (await meRes.json().catch(() => ({}))) as { authenticated?: boolean; userId?: string };
    if (!meData.authenticated) {
      router.replace("/login");
      return;
    }
    setMe(meData.userId ?? null);
    const list = (await (await fetch("/api/v2/servers")).json().catch(() => ({}))) as { servers?: Server[] };
    const found = list.servers?.find((s) => s.id === id) ?? null;
    setServer(found);
    setMissing(!found);
    if (!found) return;
    const m = await fetch(`${base}/members`);
    if (m.ok) setMembers(((await m.json()) as { members: MemberInfo[] }).members);
    if (found.role === "owner") {
      const i = await fetch(`${base}/invites`);
      if (i.ok) setInvites(((await i.json()) as { invites: InviteInfo[] }).invites);
    }
  }, [base, id, router]);

  useEffect(() => { void load(); }, [load]);

  const rename = async (name: string) => {
    setRenaming(true);
    setRenameError(null);
    try {
      const res = await fetch(base, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
      if (!res.ok) throw new Error(await errorOf(res));
      const data = (await res.json()) as { server: Server };
      setServer(data.server);
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : String(err));
    } finally {
      setRenaming(false);
    }
  };

  const remove = async (m: MemberInfo) => {
    if (!window.confirm(`Remove ${m.name} from this server? They lose access to its files. Files they added stay.`)) return;
    setRemoving(m.userId);
    setMemberError(null);
    try {
      const res = await fetch(`${base}/members/${encodeURIComponent(m.userId)}`, { method: "DELETE" });
      if (!res.ok) throw new Error(await errorOf(res));
      setMembers((prev) => prev.filter((x) => x.userId !== m.userId));
    } catch (err) {
      setMemberError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoving(null);
    }
  };

  const createInvite = async (expiresInDays: 1 | 7 | 30 | null, maxUses: number | null) => {
    setCreating(true);
    setInviteError(null);
    setCopied(false);
    try {
      const res = await fetch(`${base}/invites`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expiresInDays, maxUses }),
      });
      if (!res.ok) throw new Error(await errorOf(res));
      const { invite } = (await res.json()) as { invite: InviteInfo & { code: string; url: string } };
      setCreated({ url: invite.url, hint: invite.hint });
      setInvites((prev) => [{ hint: invite.hint, createdAt: invite.createdAt, expiresAt: invite.expiresAt, maxUses: invite.maxUses, uses: invite.uses }, ...prev]);
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const copy = async () => {
    if (!created) return;
    await navigator.clipboard.writeText(created.url);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const revoke = async (hint: string) => {
    setRevoking(hint);
    setInviteError(null);
    try {
      const res = await fetch(`${base}/invites/${encodeURIComponent(hint)}`, { method: "DELETE" });
      if (!res.ok) throw new Error(await errorOf(res));
      setInvites((prev) => prev.filter((i) => i.hint !== hint));
      if (created?.hint === hint) setCreated(null);
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : String(err));
    } finally {
      setRevoking(null);
    }
  };

  const leave = async () => {
    if (!me || !window.confirm("Leave this server? You stop seeing its files.")) return;
    setLeaving(true);
    setLeaveError(null);
    try {
      const res = await fetch(`${base}/members/${encodeURIComponent(me)}`, { method: "DELETE" });
      if (!res.ok) throw new Error(await errorOf(res));
      router.push("/");
    } catch (err) {
      setLeaveError(err instanceof Error ? err.message : String(err));
      setLeaving(false);
    }
  };

  return (
    <div className="min-h-screen relative z-10">
      <nav className="border-b border-blueprint-border bg-blueprint-navy px-6 py-3 flex items-center gap-4">
        <Link href={`/?server=${encodeURIComponent(id)}`} className="lettering text-sm text-blueprint-muted hover:text-blueprint-cyan transition-colors">
          Back to the files
        </Link>
        <span className="text-blueprint-border">|</span>
        <h1 className="lettering text-2xl font-semibold leading-none text-blueprint-cyan truncate">
          {server ? server.name : "Server"}
        </h1>
      </nav>

      <main className="px-6 py-8 max-w-2xl mx-auto flex flex-col gap-6">
        {missing && (
          <p className="text-red-400 text-sm border-l-2 border-red-400 pl-3" role="alert">
            This server isn&apos;t one of yours. You may have left it or been removed.
          </p>
        )}
        {server && (
          <>
            <ServerNameForm key={server.name} name={server.name} canRename={owner} saving={renaming} error={renameError} onSave={(n) => void rename(n)} />
            <MemberList members={members} canRemove={owner} removing={removing} error={memberError} onRemove={(m) => void remove(m)} />
            {owner ? (
              <InviteSection
                invites={invites}
                created={created}
                copied={copied}
                creating={creating}
                revoking={revoking}
                error={inviteError}
                onCreate={(d, u) => void createInvite(d, u)}
                onCopy={() => void copy()}
                onRevoke={(h) => void revoke(h)}
              />
            ) : (
              <LeaveSection leaving={leaving} error={leaveError} onLeave={() => void leave()} />
            )}
          </>
        )}
      </main>
    </div>
  );
}
