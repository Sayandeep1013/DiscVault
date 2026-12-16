// Addresses and small rules the website's pages share. No React here, so tests import them directly.
import { busyMessage } from "@/lib/messages";
import { safeReturnPath } from "@/lib/return-path";

/** Opens Discord's "Add a webhook to" screen and comes back to the website. */
export const PICK_CHANNEL_HREF = "/api/vault/connect?return=web";
export const OPEN_DISCORD_HREF = "https://discord.com/channels/@me";
export const DISCORD_DEVELOPERS_HREF = "https://discord.com/developers/applications";

/** Where the drive's pages link to. */
export const SITE_LINKS = { signIn: "/api/auth/login", setup: "/setup", settings: "/settings", help: "/help" } as const;

/** Signs in with Discord and comes back to this invite page. */
export function signInHref(code: string): string {
  return `/api/auth/login?next=${encodeURIComponent(`/join/${code}`)}`;
}

/** Signs in with Discord straight away and comes back to `next`, when it is a page sign-in may return to. */
export function signInHrefFor(next: string | null | undefined): string {
  const safe = safeReturnPath(next);
  return safe && safe !== "/" ? `/api/auth/login?next=${encodeURIComponent(safe)}` : "/api/auth/login";
}

/**
 * The sign-in page, remembering the page to come back to (pathname + search of where you were).
 * Pages that find you signed out send you here: `location.replace(loginHref(location.pathname + location.search))`.
 */
export function loginHref(next: string | null | undefined): string {
  const safe = safeReturnPath(next);
  return safe && safe !== "/" ? `/login?next=${encodeURIComponent(safe)}` : "/login";
}

/** Old `DISCVAULT:` share codes: open or import one. */
export const CODES_HREF = "/codes";

/** What the bot server list says when it is empty. */
export function botServersEmptyText(hasVaultChannel: boolean): string {
  return hasVaultChannel
    ? "No bot servers. You don't need one: your vault channel above is enough."
    : "No servers connected yet. Pick the channel above to start.";
}

/** A Discord bot token starts with the bot's id in base64; the invite link is built from it. */
export function botIdFromToken(token: string): string | null {
  try {
    const first = token.trim().split(".")[0];
    if (!first) return null;
    const padded = first + "=".repeat((4 - (first.length % 4)) % 4);
    const id = atob(padded);
    return /^\d{15,22}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** View Channel, Send Messages, Attach Files, Read Message History. */
export const BOT_PERMISSIONS = 1024 + 2048 + 32768 + 65536;

export function botInviteUrl(clientId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=${BOT_PERMISSIONS}&scope=bot`;
}

/** /?server=<id> (old links, the join page) and /?connected=1 (after Pick the channel) to the drive's URL. */
export function driveHrefFromHome(search: string): string | null {
  const q = new URLSearchParams(search);
  const server = q.get("server");
  if (server && /^[A-Za-z0-9_-]{1,64}$/.test(server)) return `/drive/${encodeURIComponent(server)}`;
  if (q.has("connected")) return "/drive";
  return null;
}

const SIGN_IN_ERRORS: Record<string, string> = {
  missing_params: "Sign-in failed: Discord did not send everything back. Try again.",
  invalid_state: "Sign-in expired or came from another tab. Try again.",
  auth_failed: "Discord turned down the sign-in. Try again.",
};

/** The words for /login?error= after Discord's sign-in screen. */
export function signInError(error: string | null, wait: string | null): string | null {
  if (!error) return null;
  return error === "discord_busy" ? busyMessage(wait) : (SIGN_IN_ERRORS[error] ?? "Sign-in failed. Try again.");
}
