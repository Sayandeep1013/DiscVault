// "Your vault channel": the bot-free way to keep files, a channel the user picks
// on Discord's own screen. Shown first on the setup page and in Settings.
// No hooks here, so these render the same on the server and in tests.

import { formatDate } from "@/lib/format";

export interface VaultChannelInfo {
  guildId: string;
  channelId: string;
  connectedAt: string;
}

/** Opens Discord's "Add a webhook to" screen and comes back to the website. */
export const PICK_CHANNEL_HREF = "/api/vault/connect?return=web";
export const OPEN_DISCORD_HREF = "https://discord.com/channels/@me";

/** What the bot server list says when it is empty. */
export function botServersEmptyText(hasVaultChannel: boolean): string {
  return hasVaultChannel
    ? "No bot servers. You don't need one: your vault channel above is enough."
    : "No servers connected yet. Pick the channel above to start.";
}

const button =
  "lettering inline-block px-4 py-2 text-sm font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors";
const quiet =
  "lettering inline-block px-4 py-2 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors";

/** The connected channel in Settings, or the way to pick one. Never the webhook link. */
export function VaultChannelCard({ vault }: { vault: VaultChannelInfo | null }) {
  return (
    <section className="blueprint-panel p-5" aria-labelledby="vault-channel-heading">
      <div className="mb-4 pb-2 border-b border-blueprint-border">
        <h2 id="vault-channel-heading" className="text-blueprint-cyan text-xs uppercase tracking-widest font-bold">
          Your vault channel
        </h2>
      </div>
      {vault ? (
        <div className="flex flex-col gap-3">
          <p className="text-blueprint-muted text-xs">
            Connected {formatDate(vault.connectedAt)}. Files you upload go into this channel.
          </p>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs font-mono">
            <Row label="SERVER_ID" value={vault.guildId} />
            <Row label="CHANNEL_ID" value={vault.channelId} />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <a href={PICK_CHANNEL_HREF} className={quiet}>Change channel</a>
            <span className="text-blueprint-muted text-xs">Files already in the old channel stay downloadable.</span>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-blueprint-muted text-xs">
            DiscVault keeps your files in a channel of a Discord server you own. No bot needed.
          </p>
          <div>
            <a href={PICK_CHANNEL_HREF} className={button}>Pick the channel</a>
          </div>
          <p className="text-blueprint-muted text-xs">Opens Discord&apos;s own screen.</p>
        </div>
      )}
    </section>
  );
}

/** The first thing on the setup page: two steps, no bot. */
export function PickChannelPanel() {
  return (
    <section className="blueprint-panel p-5 flex flex-col gap-4" aria-labelledby="pick-channel-heading">
      <h2 id="pick-channel-heading" className="lettering text-2xl font-semibold text-blueprint-cyan leading-none">
        Choose your vault channel
      </h2>
      <p className="text-blueprint-muted text-sm">
        DiscVault keeps your files in a channel of a Discord server you own.
      </p>
      <ol className="flex flex-col gap-4 text-sm">
        <li className="flex flex-col gap-2">
          <span className="text-blueprint-cyanDim font-bold">1. Make a server and a channel</span>
          <span className="text-blueprint-muted text-xs leading-relaxed">
            In Discord, create a server (plus button, then Create My Own) and a channel called{" "}
            <code className="text-blueprint-cyan">discvault</code>. Mute it if you like. Already have one? Skip this.
          </span>
          <div>
            <a href={OPEN_DISCORD_HREF} target="_blank" rel="noreferrer" className={quiet}>Open Discord</a>
          </div>
        </li>
        <li className="flex flex-col gap-2">
          <span className="text-blueprint-cyanDim font-bold">2. Pick the channel</span>
          <span className="text-blueprint-muted text-xs leading-relaxed">
            Discord shows its own screen. Choose your server and the <code className="text-blueprint-cyan">discvault</code>{" "}
            channel, then press Authorize. You come back to your vault.
          </span>
          <div>
            <a href={PICK_CHANNEL_HREF} className={button}>Pick the channel</a>
          </div>
        </li>
      </ol>
    </section>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2 min-w-0">
      <span className="text-blueprint-muted shrink-0">{label}</span>
      <span className="text-blueprint-cyanDim truncate">{value}</span>
    </div>
  );
}
