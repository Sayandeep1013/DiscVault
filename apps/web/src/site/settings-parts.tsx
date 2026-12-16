"use client";
import { Badge, Button, formatCount, formatSize, Icon, TextField } from "@discvault/ui";
import { type FormEvent, type ReactNode, useState } from "react";
import { botServersEmptyText } from "./links";

export interface BotServer {
  guildId: string;
  guildName: string;
  botUsername: string;
  vaultChannelIds: string[];
  manifestChannelId: string;
}

export interface DriveSummary {
  id: string;
  name: string;
  role: "owner" | "member";
  memberCount: number;
  fileCount: number;
  totalBytes: number;
}

/** A section whose data didn't come: say so, with Try again. */
export function LoadFailedRow({ what, action }: { what: string; action: ReactNode }) {
  return (
    <div className="dv-site__row dv-site__failed" role="alert">
      <Icon name="warn" size={18} />
      <span className="dv-site__t dv-site__grow">
        <b>{what} didn&apos;t load</b>
        <span>DiscVault may be waking up, which takes up to a minute.</span>
      </span>
      {action}
    </div>
  );
}

/** Settings > Your drives: every drive you're in; the owner renames. */
export function DriveRows({ drives, onRename }: { drives: DriveSummary[]; onRename: (d: DriveSummary, name: string) => Promise<string | null> }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!drives.length) return <p className="dv-site__p">You&apos;re not in any drive yet. Pick a channel above, or open a friend&apos;s invite link.</p>;
  const submit = async (e: FormEvent, d: DriveSummary) => {
    e.preventDefault();
    setBusy(true);
    const err = await onRename(d, name.trim());
    setBusy(false);
    if (err) setError(err);
    else setEditing(null);
  };
  return (
    <ul className="dv-site__list">
      {drives.map((d) => (
        <li key={d.id}>
          {editing === d.id ? (
            <form className="dv-site__row dv-site__grow" onSubmit={(e) => void submit(e, d)}>
              <TextField
                label={`New name for ${d.name}`}
                value={name}
                onChange={(e) => {
                  setName(e.currentTarget.value);
                  setError(null);
                }}
                error={error ?? undefined}
                autoFocus
                className="dv-site__grow"
              />
              <Button onClick={() => setEditing(null)}>Cancel</Button>
              <Button type="submit" variant="primary" busy={busy}>
                Save
              </Button>
            </form>
          ) : (
            <>
              <a className="dv-site__t dv-site__grow" href={`/drive/${encodeURIComponent(d.id)}`}>
                <b>{d.name}</b>
                <span>
                  {formatCount(d.fileCount)} files, {formatSize(d.totalBytes)} · {d.memberCount === 1 ? "just you" : `${formatCount(d.memberCount)} people`}
                </span>
              </a>
              {d.role === "owner" ? <Badge tone="accent">Yours</Badge> : <Badge>Shared with you</Badge>}
              {d.role === "owner" ? (
                <Button
                  size="s"
                  variant="quiet"
                  icon="rename"
                  onClick={() => {
                    setEditing(d.id);
                    setName(d.name);
                    setError(null);
                  }}
                >
                  Rename
                </Button>
              ) : null}
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Settings > Bot servers (advanced): the ids, edit and remove. */
export function BotRows({
  servers,
  hasVaultChannel,
  onSave,
  onRemove,
}: {
  servers: BotServer[];
  hasVaultChannel: boolean;
  onSave: (guildId: string, next: { guildId: string; vaultChannelIds: string[]; manifestChannelId: string }) => Promise<string | null>;
  onRemove: (s: BotServer) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState({ guildId: "", vaultChannelIds: "", manifestChannelId: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!servers.length) return <p className="dv-site__p">{botServersEmptyText(hasVaultChannel)}</p>;
  return (
    <ul className="dv-site__list">
      {servers.map((s) =>
        editing === s.guildId ? (
          <li key={s.guildId}>
            <form
              className="dv-site__form dv-site__grow"
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                const err = await onSave(s.guildId, {
                  guildId: form.guildId.trim(),
                  vaultChannelIds: form.vaultChannelIds
                    .split(",")
                    .map((x) => x.trim())
                    .filter(Boolean),
                  manifestChannelId: form.manifestChannelId.trim(),
                });
                setBusy(false);
                if (err) setError(err);
                else setEditing(null);
              }}
            >
              <b>{s.guildName || s.guildId}</b>
              <TextField label="Server ID" value={form.guildId} onChange={(e) => setForm({ ...form, guildId: e.currentTarget.value })} />
              <TextField
                label="Vault channel IDs"
                value={form.vaultChannelIds}
                onChange={(e) => setForm({ ...form, vaultChannelIds: e.currentTarget.value })}
              />
              <TextField
                label="Manifest channel ID"
                value={form.manifestChannelId}
                onChange={(e) => setForm({ ...form, manifestChannelId: e.currentTarget.value })}
                error={error ?? undefined}
              />
              <div className="dv-site__row">
                <Button onClick={() => setEditing(null)}>Cancel</Button>
                <Button type="submit" variant="primary" busy={busy}>
                  Save
                </Button>
              </div>
            </form>
          </li>
        ) : (
          <li key={s.guildId}>
            <span className="dv-site__t dv-site__grow">
              <b>{s.guildName || s.guildId}</b>
              <span>
                Bot @{s.botUsername || "unknown"} · {s.vaultChannelIds.length === 1 ? "1 channel" : `${s.vaultChannelIds.length} channels`} · server{" "}
                {s.guildId}
              </span>
            </span>
            <Button
              size="s"
              variant="quiet"
              icon="rename"
              onClick={() => {
                setEditing(s.guildId);
                setForm({ guildId: s.guildId, vaultChannelIds: s.vaultChannelIds.join(", "), manifestChannelId: s.manifestChannelId });
                setError(null);
              }}
            >
              Edit
            </Button>
            <Button size="s" variant="quiet" icon="trash" onClick={() => onRemove(s)}>
              Remove
            </Button>
          </li>
        )
      )}
    </ul>
  );
}
