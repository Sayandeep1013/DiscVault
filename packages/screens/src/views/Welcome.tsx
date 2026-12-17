"use client";
import type { Account } from "@discvault/drive";
import { Button, cx, DiscMark, DitherArt, Icon } from "@discvault/ui";
import type { ReactNode } from "react";
import { useDrive } from "../app/context";

interface Step {
  title: string;
  done: boolean;
  body: ReactNode;
  action?: ReactNode;
}

/**
 * First run: the disc in pieces as a dither on the left, one piece drifting off as pixels; three
 * steps on the right, each with its status and one button. Shown when you're signed out, or signed in with nowhere to keep files.
 */
export function Welcome({ me }: { me: Account | null }) {
  const { backend, links, openDialog, nav, settingsNotice, dismissSettingsNotice } = useDrive();
  // Sign-in comes back to this page (a folder link opened while signed out), when the host can say so.
  const signIn = links.signInFor ? links.signInFor(nav.href(nav.route)) : (links.signIn ?? backend.signInUrl());
  const steps: Step[] = [
    {
      title: "Sign in with Discord",
      done: !!me,
      body: me ? (
        <>Signed in as {me.name}.</>
      ) : (
        <>
          Discord opens. Press <b>Authorize</b>, then come back: DiscVault carries on by itself.
        </>
      ),
      action:
        !me && signIn ? (
          <a href={signIn} className="dv-btn dv-btn--primary">
            <Icon name="user" size={16} />
            <span className="dv-btn__label">Sign in with Discord</span>
          </a>
        ) : undefined,
    },
    {
      title: "Connect a channel for your files",
      done: !!me?.hasVault,
      body: "Pick a channel in a Discord server you own. Your files' pieces go there, and only people you invite can see them.",
      action:
        me && !me.hasVault && links.setup ? (
          <Button variant="primary" icon="hash" onClick={() => window.location.assign(links.setup as string)}>
            Connect a channel
          </Button>
        ) : undefined,
    },
    {
      title: "Upload your first file",
      done: false,
      body: "Drop a file or a whole folder. Big ones are fine: each is cut into 9 MB pieces.",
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
        <DitherArt className="dv-welcome__disc" />
        <p className="dv-welcome__claim">
          Every file is cut into 9 MB pieces and posted to a channel only you control. Downloads join them back and check every piece.
        </p>
      </div>
      <div className="dv-welcome__steps">
        <h1 className="dv-title dv-welcome__h">Keep big files in your own Discord server</h1>
        <p className="dv-welcome__lead">Three steps, about five minutes, once. DiscVault never sees your Discord password.</p>
        {settingsNotice ? (
          <p className="dv-set__alert" role="alert">
            <Icon name="warn" size={16} />
            <span>{settingsNotice}</span>
            <Button size="s" variant="quiet" icon="x" aria-label="Dismiss" onClick={dismissSettingsNotice} />
          </p>
        ) : null}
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
          Got an invite from a friend?{" "}
          {me ? (
            <button type="button" className="dv-link" onClick={() => openDialog({ kind: "join" })}>
              Join their drive with the link
            </button>
          ) : (
            "Sign in first, then open the link again."
          )}{" "}
          Already use DiscVault on another PC? Sign in with the same Discord account and your files are all here.
        </p>
      </div>
    </div>
  );
}
