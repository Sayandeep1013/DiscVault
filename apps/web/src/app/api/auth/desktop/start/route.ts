import { NextRequest, NextResponse } from "next/server";
import { buildAuthUrl } from "@/lib/discord-oauth";
import { generateState } from "@/lib/auth";
import { isValidAppState, isValidChallenge, parsePort } from "@/lib/desktop-auth";

export const dynamic = "force-dynamic";

// The desktop app opens this in the system browser. The desktop details ride in
// the OAuth state, which the callback only trusts when it matches the cookie set
// here, so nobody else can choose where the sign-in code is sent.
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const port = parsePort(q.get("port"));
  const appState = q.get("state");
  const challenge = q.get("challenge");
  if (!port || !isValidAppState(appState) || !isValidChallenge(challenge) || q.get("method") !== "S256") {
    return new NextResponse("This sign-in link is not valid. Start again from the DiscVault app.", {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const state = generateState({ flow: "desktop", port, s: appState, c: challenge });
  const res = NextResponse.redirect(buildAuthUrl(state));
  res.cookies.set("dv_oauth_state", state, {
    httpOnly: true,
    sameSite: "lax",
    maxAge: 300,
    path: "/",
    secure: process.env.NODE_ENV === "production",
  });
  return res;
}
