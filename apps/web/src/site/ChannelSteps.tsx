"use client";
import { formatDate } from "@discvault/ui";
import { LinkButton } from "./SiteFrame";
import { OPEN_DISCORD_HREF, PICK_CHANNEL_HREF } from "./links";

export interface VaultChannelInfo {
  guildId: string;
  channelId: string;
  connectedAt: string;
}

/** The bot-free way to keep files: a channel picked on Discord's own screen. Two steps. */
export function ChannelSteps() {
  return (
    <ol className="dv-site__steps">
      <li>
        <b>Make a server and a channel</b>
        <p>
          In Discord, create a server (the plus button, then Create My Own) and a channel called <code>discvault</code>. Mute it if you like.
          Already have one? Skip this.
        </p>
        <LinkButton href={OPEN_DISCORD_HREF} external>
          Open Discord
        </LinkButton>
      </li>
      <li>
        <b>Pick the channel</b>
        <p>
          Discord shows its own screen. Choose your server and the <code>discvault</code> channel, then press Authorize. You come back to your files.
        </p>
        <LinkButton href={PICK_CHANNEL_HREF} variant="primary">
          Pick the channel
        </LinkButton>
      </li>
    </ol>
  );
}

/** Settings: the connected channel, or the way to pick one. Never the webhook link. */
export function VaultChannelInfoView({ vault }: { vault: VaultChannelInfo | null }) {
  if (!vault) {
    return (
      <>
        <p className="dv-site__p">DiscVault keeps your files in a channel of a Discord server you own. No bot needed.</p>
        <div className="dv-site__row">
          <LinkButton href={PICK_CHANNEL_HREF} variant="primary">
            Pick the channel
          </LinkButton>
          <span className="dv-dim">Opens Discord&apos;s own screen.</span>
        </div>
      </>
    );
  }
  return (
    <>
      <p className="dv-site__p">Connected {formatDate(vault.connectedAt)}. Files you upload go into this channel, in 9 MB pieces.</p>
      <dl className="dv-site__ids">
        <dt>Server ID</dt>
        <dd>{vault.guildId}</dd>
        <dt>Channel ID</dt>
        <dd>{vault.channelId}</dd>
      </dl>
      <div className="dv-site__row">
        <LinkButton href={PICK_CHANNEL_HREF}>Change channel</LinkButton>
        <span className="dv-dim">Files already in the old channel stay downloadable.</span>
      </div>
    </>
  );
}
