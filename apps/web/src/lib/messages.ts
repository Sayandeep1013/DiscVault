// Words shown to people when Discord or "Pick the channel" goes wrong.

/** Discord is refusing DiscVault's server for a while; the person's account is fine. */
export function busyMessage(wait: string | null): string {
  const minutes = Number(wait);
  const when =
    Number.isInteger(minutes) && minutes > 0 ? `in about ${minutes} minute${minutes === 1 ? "" : "s"}` : "in a few minutes";
  return `Discord is turning away DiscVault's server for a short while. Your account is fine. Try again ${when}.`;
}

const CONNECT_MESSAGES: Record<string, string> = {
  access_denied: "You cancelled on Discord's screen. Nothing was changed.",
  no_channel: "Discord didn't send a channel back. Pick a channel on Discord's screen, then press Authorize.",
  wrong_account: "That was a different Discord account from the one signed in here. Nothing was changed.",
  connect_failed: "Connecting the channel didn't work. Try again.",
};

/** The message for `?connect_error=` after "Pick the channel". */
export function connectMessage(error: string, wait: string | null): string {
  return error === "discord_busy" ? busyMessage(wait) : (CONNECT_MESSAGES[error] ?? CONNECT_MESSAGES.connect_failed!);
}

/** A website upload found the vault's webhook gone in Discord. */
export const VAULT_GONE_MESSAGE =
  "Your vault channel was disconnected in Discord. In Settings, press Change channel and pick it again, then upload again.";

/** Deleting a file whose vault channel's webhook was deleted in Discord: the file stays. */
export const DELETE_WEBHOOK_GONE_MESSAGE =
  "The vault channel's webhook is gone, so DiscVault can't remove this file's pieces.";

/** Deleting a file when Discord couldn't be asked about its pieces: the file stays. */
export const DELETE_UNREACHABLE_MESSAGE = "Couldn't reach Discord to remove this file. Try again.";

/** Removing leftover pieces through a webhook that was deleted in Discord. */
export const ORPHAN_WEBHOOK_GONE_MESSAGE =
  "That vault channel was disconnected in Discord, so its pieces can't be removed";
