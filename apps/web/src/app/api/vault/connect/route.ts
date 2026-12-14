import { NextRequest, NextResponse } from "next/server";
import { buildAuthUrl } from "@/lib/discord-oauth";
import { generateState } from "@/lib/auth";
import { isValidAppState, parsePort } from "@/lib/desktop-auth";
import { CONNECT_SCOPE } from "@/lib/vault-connect";

export const dynamic = "force-dynamic";

// "Pick the channel": opens Discord's own screen, where the user chooses a server
// and channel and DiscVault gets a webhook for it. No bot involved.
//   ?return=web                         back to the website
//   ?return=desktop&port=&state=[&uid=] back to the desktop app's loopback listener
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const ret = q.get("return") === "desktop" ? "desktop" : "web";
  const extra: Record<string, unknown> = { flow: "connect", ret };

  if (ret === "desktop") {
    const port = parsePort(q.get("port"));
    const appState = q.get("state");
    const uid = q.get("uid");
    if (!port || !isValidAppState(appState) || (uid !== null && !/^\d{1,25}$/.test(uid))) {
      return new NextResponse("This link is not valid. Start again from the DiscVault app.", {
        status: 400,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    Object.assign(extra, { port, s: appState, uid });
  }

  const state = generateState(extra);
  const res = NextResponse.redirect(buildAuthUrl(state, CONNECT_SCOPE));
  res.cookies.set("dv_oauth_state", state, {
    httpOnly: true,
    sameSite: "lax",
    maxAge: 600, // picking a server and channel can take a while
    path: "/",
    secure: process.env.NODE_ENV === "production",
  });
  return res;
}
