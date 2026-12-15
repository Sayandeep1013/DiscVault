"use client";

// Server settings: the name (owner renames), members (owner removes), invite
// links (owner makes, copies and revokes) and Leave (members).

import { useState } from "react";
import { formatDate } from "@/lib/format";
import { initials } from "@/lib/catalogue";

export interface MemberInfo {
  userId: string;
  name: string;
  avatarUrl: string | null;
  role: "owner" | "member";
  canUpload: boolean;
  joinedAt: string;
}

export interface InviteInfo {
  hint: string;
  createdAt: string;
  expiresAt: string | null;
  maxUses: number | null;
  uses: number;
}

const quiet =
  "lettering px-3 py-1.5 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors disabled:opacity-50";
const solid =
  "lettering px-4 py-1.5 text-sm font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors disabled:opacity-60";
const danger =
  "lettering px-3 py-1.5 text-sm border border-blueprint-border text-red-400 hover:border-red-400 transition-colors disabled:opacity-50";
const heading = "text-blueprint-cyan text-xs uppercase tracking-widest font-bold";

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section className="blueprint-panel p-5" aria-labelledby={id}>
      <div className="mb-4 pb-2 border-b border-blueprint-border">
        <h2 id={id} className={heading}>{title}</h2>
      </div>
      {children}
    </section>
  );
}

/** The server's name: a form for its owner, plain text for members. */
export function ServerNameForm({
  name,
  canRename,
  saving,
  error,
  onSave,
}: {
  name: string;
  canRename: boolean;
  saving: boolean;
  error: string | null;
  onSave: (name: string) => void;
}) {
  const [value, setValue] = useState(name);
  if (!canRename) {
    return (
      <Section id="server-name-heading" title="Name">
        <p className="lettering text-2xl font-semibold text-blueprint-cyan">{name}</p>
        <p className="text-blueprint-muted text-xs mt-1">Only the server&apos;s owner can rename it.</p>
      </Section>
    );
  }
  return (
    <Section id="server-name-heading" title="Name">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          onSave(value);
        }}
      >
        <label htmlFor="server-name" className="sr-only">Server name</label>
        <input
          id="server-name"
          value={value}
          maxLength={60}
          onChange={(e) => setValue(e.target.value)}
          className="flex-1 min-w-0 bg-blueprint-bg border border-blueprint-border text-blueprint-cyan text-sm px-3 py-2 outline-none focus:border-blueprint-cyan"
        />
        <button type="submit" className={solid} disabled={saving || !value.trim() || value.trim() === name}>
          {saving ? "Saving" : "Rename"}
        </button>
      </form>
      {error && <p className="text-red-400 text-xs mt-2" role="alert">{error}</p>}
    </Section>
  );
}

/** Everyone in the server. The owner sees Remove next to each member. */
export function MemberList({
  members,
  canRemove,
  removing,
  error,
  onRemove,
}: {
  members: MemberInfo[];
  canRemove: boolean;
  removing: string | null;
  error: string | null;
  onRemove: (member: MemberInfo) => void;
}) {
  return (
    <Section id="members-heading" title={`Members (${members.length})`}>
      {error && <p className="text-red-400 text-xs mb-3" role="alert">{error}</p>}
      <ul className="flex flex-col divide-y divide-blueprint-border/40">
        {members.map((m) => (
          <li key={m.userId} className="flex items-center gap-3 py-2.5">
            {m.avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={m.avatarUrl} alt="" width={36} height={36} className="w-9 h-9 rounded-full border border-blueprint-border" />
            ) : (
              <span aria-hidden="true" className="lettering w-9 h-9 rounded-full border border-blueprint-border text-blueprint-cyan text-sm flex items-center justify-center">
                {initials(m.name)}
              </span>
            )}
            <div className="flex-1 min-w-0">
              <div className="text-blueprint-cyan text-sm font-semibold truncate">
                {m.name}
                {m.role === "owner" && <span className="lettering ml-2 text-[10px] uppercase border border-blueprint-cyan px-1.5 py-0.5">Owner</span>}
              </div>
              <div className="text-blueprint-muted text-xs">
                {m.canUpload ? "Adds and downloads files" : "Downloads files"} · joined {formatDate(m.joinedAt)}
              </div>
            </div>
            {canRemove && m.role !== "owner" && (
              <button type="button" className={danger} disabled={removing === m.userId} onClick={() => onRemove(m)}>
                {removing === m.userId ? "Removing" : "Remove"}
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="text-blueprint-muted text-xs mt-3">
        To add files, a member picks a channel of this Discord server for their own vault (they need the Manage Webhooks permission there).
      </p>
    </Section>
  );
}

const EXPIRY_CHOICES: Array<{ label: string; value: string }> = [
  { label: "1 day", value: "1" },
  { label: "7 days", value: "7" },
  { label: "30 days", value: "30" },
  { label: "Never", value: "never" },
];

function inviteNote(i: InviteInfo): string {
  const expiry = i.expiresAt ? `expires ${formatDate(i.expiresAt)}` : "never expires";
  const uses = i.maxUses === null ? `${i.uses} used` : `${i.uses} of ${i.maxUses} used`;
  return `${expiry} · ${uses}`;
}

/** The owner's invite links: make one (shown once, with Copy), and the live ones by their first characters, with Revoke. */
export function InviteSection({
  invites,
  created,
  copied,
  creating,
  revoking,
  error,
  onCreate,
  onCopy,
  onRevoke,
}: {
  invites: InviteInfo[];
  created: { url: string; hint: string } | null;
  copied: boolean;
  creating: boolean;
  revoking: string | null;
  error: string | null;
  onCreate: (expiresInDays: 1 | 7 | 30 | null, maxUses: number | null) => void;
  onCopy: () => void;
  onRevoke: (hint: string) => void;
}) {
  const [expiry, setExpiry] = useState("7");
  const [maxUses, setMaxUses] = useState("");
  const uses = maxUses.trim() === "" ? null : Number(maxUses);
  const usesOk = uses === null || (Number.isInteger(uses) && uses >= 1 && uses <= 100);
  return (
    <Section id="invites-heading" title="Invite people">
      <p className="text-blueprint-muted text-xs mb-3">
        Anyone with a link can join and download the files here. They don&apos;t need to be in your Discord server.
      </p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!usesOk) return;
          onCreate(expiry === "never" ? null : (Number(expiry) as 1 | 7 | 30), uses);
        }}
      >
        <label className="flex flex-col gap-1 text-xs text-blueprint-muted">
          Expires after
          <select
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
            className="bg-blueprint-bg border border-blueprint-border text-blueprint-cyan text-sm px-2 py-1.5 outline-none focus:border-blueprint-cyan"
          >
            {EXPIRY_CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-blueprint-muted">
          Most uses (empty: no limit)
          <input
            value={maxUses}
            inputMode="numeric"
            onChange={(e) => setMaxUses(e.target.value)}
            placeholder="No limit"
            className="w-28 bg-blueprint-bg border border-blueprint-border text-blueprint-cyan text-sm px-2 py-1.5 outline-none focus:border-blueprint-cyan placeholder:text-blueprint-muted"
          />
        </label>
        <button type="submit" className={solid} disabled={creating || !usesOk}>{creating ? "Making" : "Make a link"}</button>
      </form>
      {!usesOk && <p className="text-red-400 text-xs mt-2">Most uses is a whole number from 1 to 100.</p>}
      {error && <p className="text-red-400 text-xs mt-2" role="alert">{error}</p>}

      {created && (
        <div className="mt-4 border border-blueprint-cyanFaint p-3 flex flex-col gap-2">
          <p className="text-blueprint-muted text-xs">Copy it now: it is shown only this once.</p>
          <div className="flex flex-wrap gap-2 items-center">
            <code className="flex-1 min-w-0 break-all bg-blueprint-bg px-3 py-2 text-xs text-blueprint-cyan font-mono">{created.url}</code>
            <button type="button" className={quiet} onClick={onCopy}>{copied ? "Copied" : "Copy"}</button>
          </div>
        </div>
      )}

      <h3 className="lettering text-sm text-blueprint-cyanDim mt-5 mb-2">Links that still work ({invites.length})</h3>
      {invites.length === 0 ? (
        <p className="text-blueprint-muted text-xs">None. Make one above.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-blueprint-border/40">
          {invites.map((i) => (
            <li key={`${i.hint}-${i.createdAt}`} className="flex items-center gap-3 py-2">
              <code className="font-mono text-sm text-blueprint-cyan">{i.hint}…</code>
              <span className="flex-1 text-blueprint-muted text-xs">{inviteNote(i)}</span>
              <button type="button" className={danger} disabled={revoking === i.hint} onClick={() => onRevoke(i.hint)}>
                {revoking === i.hint ? "Revoking" : "Revoke"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** A member's way out. Their files stay in the server. */
export function LeaveSection({ leaving, error, onLeave }: { leaving: boolean; error: string | null; onLeave: () => void }) {
  return (
    <Section id="leave-heading" title="Leave">
      <p className="text-blueprint-muted text-xs mb-3">
        You stop seeing this server&apos;s files. Files you added stay. To come back, ask the owner for a new link.
      </p>
      <button type="button" className={danger} disabled={leaving} onClick={onLeave}>{leaving ? "Leaving" : "Leave this server"}</button>
      {error && <p className="text-red-400 text-xs mt-2" role="alert">{error}</p>}
    </Section>
  );
}
