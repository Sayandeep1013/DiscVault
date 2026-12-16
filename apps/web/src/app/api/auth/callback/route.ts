import { NextRequest, NextResponse } from "next/server";
import { exchangeCode, getDiscordUser } from "@/lib/discord-oauth";
import { generateSessionToken, parseState } from "@/lib/auth";
import { upsertUser, createSession, getBotConfig, createLoginCode, getActiveWebhookVault, memberSpaceIds } from "@/lib/db";
import { RETURN_COOKIE, safeReturnPath } from "@/lib/return-path";
import { LOGIN_CODE_TTL_MS, loopbackRedirect, newLoginCode, parsePort } from "@/lib/desktop-auth";
import { completeConnect } from "@/lib/vault-connect";
import { DiscordBusyError } from "@/lib/discord-http";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const code = searchParams.get("code");
  const stateParam = searchParams.get("state");
  const storedState = req.cookies.get("dv_oauth_state")?.value;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

  // A desktop sign-in: only trusted when the state matches the cookie set by
  // /api/auth/desktop/start, so the port and app state can't be chosen by others.
  const desktop = stateParam && storedState && stateParam === storedState ? desktopState(stateParam) : null;
  if (desktop) {
    const done = (params: Record<string, string>) => {
      const res = NextResponse.redirect(loopbackRedirect(desktop.port, { ...params, state: desktop.appState }));
      res.cookies.delete("dv_oauth_state");
      return res;
    };
    if (!code) return done({ error: searchParams.get("error") === "access_denied" ? "access_denied" : "missing_code" });
    try {
      const discordUser = await getDiscordUser(await exchangeCode(code));
      await upsertUser(discordUser.id, discordUser.username, discordUser.avatar);
      const loginCode = newLoginCode();
      await createLoginCode(loginCode, discordUser.id, desktop.challenge, LOGIN_CODE_TTL_MS);
      return done({ code: loginCode });
    } catch (err) {
      console.error("Desktop auth callback error:", err instanceof Error ? err.message : err);
      return done(err instanceof DiscordBusyError ? busyParams(err.waitMinutes) : { error: "auth_failed" });
    }
  }

  // "Pick the channel" (webhook.incoming), started at /api/vault/connect
  const connect = stateParam && storedState && stateParam === storedState ? connectState(stateParam) : null;
  if (connect) {
    const cancelled = searchParams.get("error") === "access_denied";
    const result = code ? await completeConnect(code, connect.uid) : { ok: false as const, error: cancelled ? "access_denied" as const : "connect_failed" as const };
    if (connect.ret === "desktop") {
      const res = NextResponse.redirect(loopbackRedirect(connect.port, {
        ...(result.ok ? { connected: "1" } : result.error === "discord_busy" ? busyParams(result.waitMinutes) : { error: result.error }),
        state: connect.appState,
      }));
      res.cookies.delete("dv_oauth_state");
      return res;
    }
    if (!result.ok) {
      const wait = result.error === "discord_busy" && result.waitMinutes ? `&wait=${result.waitMinutes}` : "";
      const res = NextResponse.redirect(`${appUrl}/settings?connect_error=${result.error}${wait}`);
      res.cookies.delete("dv_oauth_state");
      return res;
    }
    // Picking the channel also signs the user in on the website
    return await webSignIn(result.user.id, `${appUrl}/?connected=1`);
  }

  if (!code || !stateParam) return NextResponse.redirect(`${appUrl}/login?error=missing_params`);
  if (!storedState || stateParam !== storedState) return NextResponse.redirect(`${appUrl}/login?error=invalid_state`);

  try {
    const accessToken = await exchangeCode(code);
    const discordUser = await getDiscordUser(accessToken);

    await upsertUser(discordUser.id, discordUser.username, discordUser.avatar);

    // Back where sign-in started (an invite link, a folder, Settings...), when it
    // said so. "/" is no particular page: a first sign-in still goes to setup.
    const next = safeReturnPath(req.cookies.get(RETURN_COOKIE)?.value);
    if (next && next !== "/") return await webSignIn(discordUser.id, `${appUrl}${next}`);

    // Setup only when there is nowhere to keep files yet: no bot server, no
    // vault channel picked (the desktop app's or the website's "Pick the
    // channel") and no server joined through an invite.
    const hasVault =
      (await getBotConfig(discordUser.id)) !== null ||
      (await getActiveWebhookVault(discordUser.id)) !== null ||
      (await memberSpaceIds(discordUser.id)).length > 0;
    return await webSignIn(discordUser.id, hasVault ? `${appUrl}/` : `${appUrl}/setup`);
  } catch (err) {
    console.error("Auth callback error:", err);
    if (err instanceof DiscordBusyError) {
      const q = new URLSearchParams(busyParams(err.waitMinutes));
      return NextResponse.redirect(`${appUrl}/login?${q}`);
    }
    return NextResponse.redirect(`${appUrl}/login?error=auth_failed`);
  }
}

/** `error=discord_busy`, plus `wait` in minutes when Discord said how long. */
function busyParams(waitMinutes: number | null | undefined): Record<string, string> {
  return { error: "discord_busy", ...(waitMinutes ? { wait: String(waitMinutes) } : {}) };
}

// Web sign-in: 200 + JS redirect so the cookie is stored before navigation
async function webSignIn(userId: string, redirectTo: string): Promise<NextResponse> {
  const sessionToken = generateSessionToken();
  await createSession(sessionToken, userId, "web");
  const html = `<!DOCTYPE html><html><head><title>Signing in...</title></head><body>
<script>window.location.replace(${JSON.stringify(redirectTo)});</script>
</body></html>`;
  const res = new NextResponse(html, { status: 200, headers: { "Content-Type": "text/html" } });
  res.cookies.set("dv_session", sessionToken, {
    httpOnly: true,
    sameSite: "lax",
    maxAge: 604800,
    path: "/",
    secure: process.env.NODE_ENV === "production",
  });
  res.cookies.delete("dv_oauth_state");
  res.cookies.delete(RETURN_COOKIE);
  return res;
}

function desktopState(state: string): { port: number; appState: string; challenge: string } | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseState(state);
  } catch {
    return null;
  }
  if (parsed.flow !== "desktop") return null;
  const port = parsePort(String(parsed.port ?? ""));
  if (!port || typeof parsed.s !== "string" || typeof parsed.c !== "string") return null;
  return { port, appState: parsed.s, challenge: parsed.c };
}

type ConnectState =
  | { ret: "web"; uid: null }
  | { ret: "desktop"; port: number; appState: string; uid: string | null };

function connectState(state: string): ConnectState | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseState(state);
  } catch {
    return null;
  }
  if (parsed.flow !== "connect") return null;
  if (parsed.ret !== "desktop") return { ret: "web", uid: null };
  const port = parsePort(String(parsed.port ?? ""));
  if (!port || typeof parsed.s !== "string") return null;
  return { ret: "desktop", port, appState: parsed.s, uid: typeof parsed.uid === "string" ? parsed.uid : null };
}
