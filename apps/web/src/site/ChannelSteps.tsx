"use client";
import { LinkButton } from "./SiteFrame";
import { OPEN_DISCORD_HREF, PICK_CHANNEL_HREF } from "./links";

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
