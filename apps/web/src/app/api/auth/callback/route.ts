import { NextRequest, NextResponse } from "next/server";
import { exchangeCode, getDiscordUser } from "@/lib/discord-oauth";
import { generateSessionToken, parseState } from "@/lib/auth";
import { upsertUser, createSession, getBotConfig, createLoginCode } from "@/lib/db";
import { LOGIN_CODE_TTL_MS, loopbackRedirect, newLoginCode, parsePort } from "@/lib/desktop-auth";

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
      return done({ error: "auth_failed" });
    }
  }

  if (!code || !stateParam) return NextResponse.redirect(`${appUrl}/login?error=missing_params`);
  if (!storedState || stateParam !== storedState) return NextResponse.redirect(`${appUrl}/login?error=invalid_state`);

  try {
    const accessToken = await exchangeCode(code);
    const discordUser = await getDiscordUser(accessToken);

    await upsertUser(discordUser.id, discordUser.username, discordUser.avatar);

    const sessionToken = generateSessionToken();
    await createSession(sessionToken, discordUser.id, "web");

    const botConfig = await getBotConfig(discordUser.id);
    const isFirstLogin = !botConfig;

    // Web flow — 200 + JS redirect so cookie is stored before navigation
    const redirectTo = isFirstLogin ? `${appUrl}/setup` : `${appUrl}/`;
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
    return res;
  } catch (err) {
    console.error("Auth callback error:", err);
    return NextResponse.redirect(`${appUrl}/login?error=auth_failed`);
  }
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
