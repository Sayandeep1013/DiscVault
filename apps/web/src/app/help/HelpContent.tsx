"use client";
import { KEYBOARD_SHORTCUTS } from "@discvault/screens";
import { KeyHint } from "@discvault/ui";
import { LinkButton, Section, SiteFrame } from "@/site/SiteFrame";

/** How DiscVault works, in the words the drive uses. */
export function HelpContent() {
  return (
    <SiteFrame>
      <h1 className="dv-site__h1 dv-title">How DiscVault works</h1>
      <p className="dv-site__lead">
        DiscVault keeps your files in a Discord server you own. Each file is cut into 9 MB pieces, and the pieces are posted to a channel there.
        DiscVault remembers which pieces make up which file, and puts them back together when you download.
      </p>

      <Section title="Getting started" id="start">
        <div className="dv-site__faq">
          <h3>Where do my files go?</h3>
          <p className="dv-site__p">
            Into a channel you pick in your own Discord server, through Discord&apos;s own &ldquo;Add a webhook&rdquo; screen. No bot is needed.
            Your files are as private as that channel.
          </p>
          <div className="dv-site__row">
            <LinkButton href="/setup" variant="primary">
              Pick your channel
            </LinkButton>
          </div>
          <h3>How big can a file be?</h3>
          <p className="dv-site__p">
            Up to 100 MB per file from the website. The desktop app (and a bot of your own, under Settings) has no limit: a 40 GB film is about 4,600
            pieces.
          </p>
          <h3>What does &ldquo;Connecting…&rdquo; mean?</h3>
          <p className="dv-site__p">
            DiscVault&apos;s server sleeps when nobody uses it and takes up to a minute to wake. Your saved file list stays on screen meanwhile, and
            everything works once it says nothing.
          </p>
        </div>
      </Section>

      <Section title="Folders, Trash and search" id="files">
        <div className="dv-site__faq">
          <h3>Folders</h3>
          <p className="dv-site__p">
            Make folders with New folder, or upload a whole folder: its tree is kept as it is, and files already there with the same name and size
            are skipped, so a stopped upload can carry on. Moving files between folders doesn&apos;t touch their pieces.
          </p>
          <h3>Trash</h3>
          <p className="dv-site__p">
            Deleted files and folders wait in Trash for 30 days, so you can restore them. After that, or when you empty Trash, their pieces are
            removed from Discord.
          </p>
          <h3>Search everything</h3>
          <p className="dv-site__p">
            Press <KeyHint keys="Ctrl+K" size="s" /> anywhere: it finds files and folders in every drive, and settings and actions too (try
            &ldquo;dark mode&rdquo;).
          </p>
        </div>
      </Section>

      <Section title="Sharing a drive" id="sharing">
        <div className="dv-site__faq">
          <p className="dv-site__p">
            Open a drive you own and press Invite: you get a link that works for 1, 7 or 30 days, or until you revoke it. Anyone who opens it signs
            in with Discord and joins; they can download every file. They can upload too once they have a channel of their own in your Discord
            server. People shows who&apos;s in, and lets you remove someone or leave a friend&apos;s drive.
          </p>
        </div>
      </Section>

      <Section title="Keyboard shortcuts" id="keys">
        <dl className="dv-site__keys">
          {KEYBOARD_SHORTCUTS.map(([k, what]) => (
            <div key={k}>
              <dt>
                <KeyHint keys={k} size="s" />
              </dt>
              <dd>{what}</dd>
            </div>
          ))}
        </dl>
      </Section>
    </SiteFrame>
  );
}
