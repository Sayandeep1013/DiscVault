import { discordFetch, throwIfBusy } from "./discord-http";

export interface DiscordUser {
  id: string;
  username: string;
  global_name: string | null;
  avatar: string | null;
}

export function buildAuthUrl(state: string, scope = "identify"): string {
  const params = new URLSearchParams({
    client_id: process.env.DISCORD_CLIENT_ID!,
    redirect_uri: process.env.DISCORD_REDIRECT_URI!,
    response_type: "code",
    scope,
    state,
  });
  return `https://discord.com/oauth2/authorize?${params}`;
}

/** The webhook Discord creates for the `webhook.incoming` scope. */
export interface GrantedWebhook {
  id: string;
  token: string;
  channelId: string;
  guildId: string;
}

export async function exchangeCode(code: string): Promise<string> {
  return (await exchangeCodeForGrant(code)).accessToken;
}

export async function exchangeCodeForGrant(code: string): Promise<{ accessToken: string; webhook: GrantedWebhook | null }> {
  const res = await discordFetch("/api/v10/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.DISCORD_CLIENT_ID!,
      client_secret: process.env.DISCORD_CLIENT_SECRET!,
      grant_type: "authorization_code",
      code,
      redirect_uri: process.env.DISCORD_REDIRECT_URI!,
    }),
  });
  await throwIfBusy(res);
  if (!res.ok) {
    // Discord's error body names the problem (invalid_grant…) and holds no secret
    const text = (await res.text()).slice(0, 300);
    throw new Error(`Discord token exchange failed (${res.status}): ${text}`);
  }
  const data = (await res.json()) as {
    access_token: string;
    webhook?: { id?: unknown; token?: unknown; channel_id?: unknown; guild_id?: unknown };
  };
  const w = data.webhook;
  const isId = (v: unknown): v is string => typeof v === "string" && /^\d{1,25}$/.test(v);
  const webhook =
    w && isId(w.id) && typeof w.token === "string" && w.token.length > 0 && isId(w.channel_id) && isId(w.guild_id)
      ? { id: w.id, token: w.token, channelId: w.channel_id, guildId: w.guild_id }
      : null;
  return { accessToken: data.access_token, webhook };
}

export async function getDiscordUser(accessToken: string): Promise<DiscordUser> {
  const res = await discordFetch("/api/v10/users/@me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  await throwIfBusy(res);
  if (!res.ok) throw new Error(`Discord user fetch failed: ${res.status}`);
  return res.json() as Promise<DiscordUser>;
}

export function avatarUrl(userId: string, avatarHash: string | null): string | null {
  if (!avatarHash) return null;
  return `https://cdn.discordapp.com/avatars/${userId}/${avatarHash}.png?size=64`;
}
