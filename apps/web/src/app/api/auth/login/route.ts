import { NextRequest, NextResponse } from "next/server";
import { buildAuthUrl } from "@/lib/discord-oauth";
import { generateState } from "@/lib/auth";
import { RETURN_COOKIE, safeReturnPath } from "@/lib/return-path";

export const dynamic = "force-dynamic";

// ?next=<path>: the page to come back to after signing in (an invite, a folder of
// the drive, Settings...; only what safeReturnPath allows). Kept in a cookie, not
// in the state, so neither the page nor an invite code goes to Discord.
export async function GET(req: NextRequest) {
  const next = safeReturnPath(req.nextUrl.searchParams.get("next"));
  const state = generateState();
  const authUrl = buildAuthUrl(state);

  const res = NextResponse.redirect(authUrl);
  // Store state in a short-lived cookie for CSRF validation
  res.cookies.set("dv_oauth_state", state, {
    httpOnly: true,
    sameSite: "lax",
    maxAge: 300, // 5 minutes
    path: "/",
  });
  if (next) {
    res.cookies.set(RETURN_COOKIE, next, {
      httpOnly: true,
      sameSite: "lax",
      maxAge: 600,
      path: "/",
      secure: process.env.NODE_ENV === "production",
    });
  } else {
    res.cookies.delete(RETURN_COOKIE);
  }
  return res;
}
