"use client";
import type { Invite, Member, NewInvite } from "@discvault/drive";
import { Avatar, Badge, Button, Dialog, formatDate, Icon, SegmentedControl, SkeletonRows, TextField, useToast } from "@discvault/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { LoadFailed } from "../parts/LoadFailed";
import { useDrive } from "../app/context";
import { useResource } from "../app/store";

/**
 * "Remove Rohit? [Cancel] [Remove]" in place of the button that asked: the dialog stays, the list
 * doesn't jump, and nothing happens on one click. Focus goes to Cancel.
 */
function AskInline({ question, yes, busy, onYes, onNo }: { question: ReactNode; yes: string; busy?: boolean; onYes: () => void; onNo: () => void }) {
  const cancel = useRef<HTMLButtonElement | null>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <span className="dv-ask" role="group" aria-label={typeof question === "string" ? question : yes}>
      <span className="dv-ask__q">{question}</span>
      <Button size="s" ref={cancel} onClick={onNo} disabled={busy}>
        Cancel
      </Button>
      <Button size="s" variant="danger" busy={busy} onClick={onYes}>
        {yes}
      </Button>
    </span>
  );
}

function since(m: Member): string {
  return `${m.role === "owner" ? "Owner" : "Member"}, joined ${formatDate(m.joinedAt)}`;
}

/** People in a drive: who can upload, remove someone (the owner), or leave (a member). */
export function MembersDialog({ driveId, onClose }: { driveId: string; onClose: () => void }) {
  const { backend, store, drives, me, openDialog, nav, refresh } = useDrive();
  const toast = useToast();
  const drive = drives?.find((d) => d.id === driveId);
  const members = useResource<Member[]>(store, `members:${driveId}`, () => backend.members(driveId));
  const [busy, setBusy] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const owner = drive?.role === "owner";

  const remove = async (m: Member, self: boolean) => {
    setBusy(m.id);
    try {
      await backend.removeMember(driveId, m.id);
      if (self) {
        toast.show({ icon: "logout", message: `You left ${drive?.name ?? "the drive"}` });
        refresh();
        onClose();
        nav.go({ view: "drive", path: [] });
        return;
      }
      toast.show({ icon: "check", message: `${m.name} was removed. Their invite link stops working for them.` });
      members.reload();
      refresh(driveId);
    } catch (err) {
      toast.show({ tone: "warn", icon: "warn", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
      setAsking(null);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`People in ${drive?.name ?? "this drive"}`}
      description={
        owner
          ? "You own this drive. Removing someone takes effect right away, and their old invite link stops working for them."
          : "Everyone here can download every file. Uploading needs a channel of your own in the Discord server."
      }
      size="m"
      footer={
        <>
          {owner ? (
            <Button icon="userPlus" onClick={() => openDialog({ kind: "invite", driveId })} className="dv-dialog__left">
              Invite people
            </Button>
          ) : null}
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      {members.loading ? (
        <SkeletonRows rows={3} label="Loading people" />
      ) : members.error && !members.data ? (
        <LoadFailed size="s" what="The people in this drive" error={members.error} onRetry={members.reload} />
      ) : (
        <ul className="dv-people">
          {(members.data ?? []).map((m) => {
            const self = m.id === me?.id;
            return (
              <li key={m.id} className="dv-people__row">
                <Avatar name={m.name} src={m.avatarUrl ?? undefined} size={34} decorative />
                <span className="dv-people__t">
                  <b>
                    {m.name}
                    {self ? " (you)" : ""}
                  </b>
                  <span>{since(m)}</span>
                </span>
                {m.canUpload ? <Badge tone="ok">Can upload</Badge> : <Badge>Download only</Badge>}
                {asking === m.id ? (
                  <AskInline
                    question={self ? `Leave ${drive?.name ?? "this drive"}? You'll need a new invite to come back.` : `Remove ${m.name}? Their invite link stops working.`}
                    yes={self ? "Leave" : "Remove"}
                    busy={busy === m.id}
                    onYes={() => void remove(m, self)}
                    onNo={() => setAsking(null)}
                  />
                ) : owner && !self && m.role !== "owner" ? (
                  <Button size="s" variant="quiet" onClick={() => setAsking(m.id)} aria-label={`Remove ${m.name}`}>
                    Remove
                  </Button>
                ) : !owner && self ? (
                  <Button size="s" variant="quiet" onClick={() => setAsking(m.id)} aria-label={`Leave ${drive?.name ?? "this drive"}`}>
                    Leave
                  </Button>
                ) : (
                  <span className="dv-people__pad" />
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="dv-dialog-note">
        <Icon name="info" size={14} />
        <span>
          People who can upload have their own channel in your Discord server. To let someone upload, give them a Discord role that can Manage Webhooks in a
          channel; they pick it in DiscVault.
        </span>
      </p>
    </Dialog>
  );
}

const EXPIRY = [
  { value: "1", label: "1 day" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "never", label: "Never" },
];

/** Invite: a link with an expiry; live links listed by their first letters, with Revoke. */
export function InviteDialog({ driveId, onClose }: { driveId: string; onClose: () => void }) {
  const { backend, store, drives, openDialog } = useDrive();
  const toast = useToast();
  const drive = drives?.find((d) => d.id === driveId);
  const invites = useResource<Invite[]>(store, `invites:${driveId}`, () => backend.invites(driveId));
  const [expiry, setExpiry] = useState("7");
  const [made, setMade] = useState<NewInvite | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const make = async () => {
    setBusy(true);
    setError(null);
    try {
      const inv = await backend.makeInvite(driveId, { days: expiry === "never" ? null : (Number(expiry) as 1 | 7 | 30), maxUses: null });
      setMade(inv);
      invites.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      toast.show({ icon: "link", message: "Invite link copied" });
    } catch {
      /* the field is selectable */
    }
  };
  // Revoking can't be undone (the same link can't be made again), so it asks first, in the row.
  const [asking, setAsking] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const revoke = async (hint: string) => {
    setRevoking(true);
    try {
      await backend.revokeInvite(driveId, hint);
      invites.reload();
      toast.show({ icon: "check", message: "That link no longer works" });
    } catch (err) {
      toast.show({ tone: "warn", icon: "warn", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setRevoking(false);
      setAsking(null);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Invite people to ${drive?.name ?? "this drive"}`}
      description="Anyone with the link can join and download every file. Send it to people you trust; you can revoke it any time."
      size="m"
      footer={
        <>
          <Button icon="users" onClick={() => openDialog({ kind: "members", driveId })} className="dv-dialog__left">
            People
          </Button>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="dv-invite">
        <div className="dv-invite__row">
          <SegmentedControl label="Link works for" value={expiry} onChange={setExpiry} options={EXPIRY} size="s" />
          <Button variant="primary" icon="link" busy={busy} onClick={() => void make()}>
            {made ? "Make another link" : "Make a link"}
          </Button>
        </div>
        {error ? <p className="dv-field__error">{error}</p> : null}
        {made ? (
          <div className="dv-invite__made">
            <TextField label="Send this link" value={made.url} readOnly onFocus={(e) => e.currentTarget.select()} />
            <Button icon="copy" onClick={() => void copy(made.url)}>
              Copy
            </Button>
          </div>
        ) : null}
        <h3 className="dv-invite__h">Links that work now</h3>
        {invites.loading ? (
          <SkeletonRows rows={2} label="Loading invite links" />
        ) : invites.error && !invites.data ? (
          <LoadFailed size="s" what="Invite links" error={invites.error} onRetry={invites.reload} />
        ) : invites.data?.length ? (
          <ul className="dv-invite__list">
            {invites.data.map((i) => (
              <li key={i.hint}>
                <code>{i.hint}…</code>
                <span>
                  {i.expiresAt ? `Until ${formatDate(i.expiresAt)}` : "Never expires"}
                  {` · used ${i.uses}${i.maxUses ? ` of ${i.maxUses}` : ""} times`}
                </span>
                {asking === i.hint ? (
                  <AskInline
                    question="Revoke it? Anyone who hasn't joined yet can't use it."
                    yes="Revoke"
                    busy={revoking}
                    onYes={() => void revoke(i.hint)}
                    onNo={() => setAsking(null)}
                  />
                ) : (
                  <Button size="s" variant="quiet" onClick={() => setAsking(i.hint)} aria-label={`Revoke ${i.hint}…`}>
                    Revoke
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="dv-dim">No live links. Make one above.</p>
        )}
      </div>
    </Dialog>
  );
}
