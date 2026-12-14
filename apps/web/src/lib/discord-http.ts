// All of the server's own Discord calls (not the bot's) go through here, so they
// can be sent through the Cloudflare relay when Render's shared IP is blocked.
// Set DISCORD_RELAY_URL and DISCORD_RELAY_KEY to use it.

/** `path` starts with /api/v10/… */
export function discordFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const relay = process.env.DISCORD_RELAY_URL?.replace(/\/+$/, "");
  const key = process.env.DISCORD_RELAY_KEY;
  if (relay && key) {
    const headers = new Headers(init.headers);
    headers.set("x-relay-key", key);
    return fetch(`${relay}${path}`, { ...init, headers });
  }
  return fetch(`https://discord.com${path}`, init);
}
