import { NextRequest, NextResponse } from "next/server";
import { generateSessionToken } from "@/lib/auth";
import { consumeLoginCode, createSession } from "@/lib/db";
import { challengeFor, cleanDeviceName, isValidVerifier } from "@/lib/desktop-auth";

export const dynamic = "force-dynamic";

// The desktop app trades its one-time code and PKCE verifier for a device session.
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as
    | { code?: unknown; verifier?: unknown; deviceName?: unknown }
    | null;
  if (!body || typeof body.code !== "string" || body.code.length > 100 || !isValidVerifier(body.verifier)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  // The code is removed on first use, whether or not the verifier matches.
  const login = await consumeLoginCode(body.code);
  if (!login || challengeFor(body.verifier) !== login.challenge) {
    return NextResponse.json({ error: "invalid_grant" }, { status: 400 });
  }

  const token = generateSessionToken();
  await createSession(token, login.userId, "desktop", cleanDeviceName(body.deviceName));
  return NextResponse.json({ token, expiresInDays: 90 });
}
