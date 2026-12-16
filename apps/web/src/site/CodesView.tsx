"use client";
import { Button, Icon, TextField } from "@discvault/ui";
import type { FormEvent } from "react";
import { CODES_HREF, signInHrefFor } from "./links";
import { LinkButton, Section } from "./SiteFrame";
import { DiscordMark } from "./Split";

/** What an old `DISCVAULT:` share code holds (POST /api/config decodes it): channel ids, never a token. */
export interface OldCode {
  guildId: string;
  vaultChannelIds: string[];
  manifestChannelId: string;
}

/** One of your drives, as GET /api/v2/servers lists it. */
export interface CodeDrive {
  id: string;
  name: string;
  guildId?: string | null;
  role?: string;
}

export type CodesState =
  | { kind: "idle" }
  | { kind: "checking" }
  /** The server's words for a code it can't read. */
  | { kind: "invalid"; message: string }
  | { kind: "unreachable" }
  | { kind: "found"; config: OldCode; signedIn: boolean; drive: CodeDrive | null; drivesFailed: boolean };

/** Where "Import with your bot" goes: Setup's advanced form, filled in with the code's ids. */
export function importHref(c: OldCode): string {
  const q = new URLSearchParams({ guildId: c.guildId, vaultChannelIds: c.vaultChannelIds.join(","), manifestChannelId: c.manifestChannelId });
  return `/setup?${q}`;
}

/** Your drive in the code's Discord server, if you have one there (yours first). */
export function driveForGuild(drives: readonly CodeDrive[], guildId: string): CodeDrive | null {
  const here = drives.filter((d) => d.guildId === guildId);
  return here.find((d) => d.role === "owner") ?? here[0] ?? null;
}

export const driveHref = (d: CodeDrive): string => `/drive/${encodeURIComponent(d.id)}`;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export interface CodesViewProps {
  state: CodesState;
  code: string;
  onCodeChange: (code: string) => void;
  onCheck: () => void;
  onRetry: () => void;
  /** Open or Import was chosen: the page forgets the code it kept for sign-in. */
  onLeave?: () => void;
}

/** The old share codes page: paste a code, see what it holds, then open your drive there or import it with your bot. */
export function CodesView({ state, code, onCodeChange, onCheck, onRetry, onLeave }: CodesViewProps) {
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (code.trim()) onCheck();
  };
  return (
    <>
      <h1 className="dv-site__h1 dv-title">Open an old share code</h1>
      <p className="dv-site__lead">
        Before drives had invite links, DiscVault shared a server as a code starting with <code>DISCVAULT:</code>. It holds the Discord server&apos;s
        and channels&apos; ids, never a bot token. New invites are links instead, like <code>/join/Kx7Q…</code>: open those directly.
      </p>

      <Section title="Paste the code" id="paste-code">
        <form className="dv-site__form" onSubmit={submit}>
          <TextField
            label="Share code"
            description="The whole code, from DISCVAULT: to the end"
            placeholder="DISCVAULT:eyJndWlsZElkIjoi…"
            value={code}
            onChange={(e) => onCodeChange(e.currentTarget.value)}
            autoComplete="off"
            spellCheck={false}
            error={state.kind === "invalid" ? state.message : undefined}
          />
          <div className="dv-site__row">
            <Button type="submit" variant="primary" icon="search" busy={state.kind === "checking"} disabled={!code.trim()}>
              Check the code
            </Button>
          </div>
        </form>
        {state.kind === "invalid" ? (
          <p className="dv-site__p" style={{ marginTop: 12 }}>
            Copy the whole code again, starting with <code>DISCVAULT:</code>. If a friend sent it, you can also ask them for an invite link.
          </p>
        ) : null}
        {state.kind === "unreachable" ? (
          <div className="dv-site__alert" role="alert" style={{ marginTop: 12 }}>
            <Icon name="cloudOff" size={16} />
            <span className="dv-site__grow">DiscVault&apos;s server isn&apos;t answering. It may be waking up, which takes up to a minute.</span>
            <Button size="s" icon="refresh" onClick={onRetry}>
              Try again
            </Button>
          </div>
        ) : null}
      </Section>

      {state.kind === "found" ? <Found state={state} onRetry={onRetry} onLeave={onLeave} /> : null}
    </>
  );
}

function Found({ state, onRetry, onLeave }: { state: Extract<CodesState, { kind: "found" }>; onRetry: () => void; onLeave?: () => void }) {
  const { config, drive, signedIn, drivesFailed } = state;
  return (
    <Section title="What the code holds" id="code-holds">
      <dl className="dv-site__ids">
        <dt>Discord server</dt>
        <dd>{config.guildId}</dd>
        <dt>Vault channels</dt>
        <dd>{plural(config.vaultChannelIds.length, "channel")}</dd>
        <dt>Manifest channel</dt>
        <dd>{config.manifestChannelId}</dd>
      </dl>
      {!signedIn ? (
        <>
          <p className="dv-site__p">Sign in to open your drive in this server, or to import it with a bot of yours. You come back here, with the code kept.</p>
          <div className="dv-site__row">
            <a href={signInHrefFor(CODES_HREF)} className="dv-btn dv-btn--primary">
              <DiscordMark />
              <span className="dv-btn__label">Sign in with Discord</span>
            </a>
          </div>
        </>
      ) : drivesFailed ? (
        <>
          <div className="dv-site__alert" role="alert">
            <Icon name="warn" size={16} />
            <span className="dv-site__grow">Your drives didn&apos;t load, so DiscVault can&apos;t tell whether you already have this one.</span>
            <Button size="s" icon="refresh" onClick={onRetry}>
              Try again
            </Button>
          </div>
          <div className="dv-site__row">
            <LinkButton href={importHref(config)} onClick={onLeave}>
              Import with your bot
            </LinkButton>
          </div>
        </>
      ) : drive ? (
        <>
          <p className="dv-site__p">
            This is <b>{drive.name}</b>, one of your drives. Open it to see its files.
          </p>
          <div className="dv-site__row">
            <LinkButton href={driveHref(drive)} variant="primary" onClick={onLeave}>
              {`Open ${drive.name}`}
            </LinkButton>
            <LinkButton href={importHref(config)} onClick={onLeave}>
              Import with your bot
            </LinkButton>
          </div>
        </>
      ) : (
        <>
          <p className="dv-site__p">
            None of your drives is in this Discord server yet. Import it with a bot of yours to keep files there (the bot must be in the server). If
            the server is a friend&apos;s, ask them for an invite link instead.
          </p>
          <div className="dv-site__row">
            <LinkButton href={importHref(config)} variant="primary" onClick={onLeave}>
              Import with your bot
            </LinkButton>
          </div>
        </>
      )}
    </Section>
  );
}
