import { NextRequest, NextResponse } from "next/server";
import { decodeInvite } from "@/lib/invite";

export const dynamic = "force-dynamic";

// Decodes a DISCVAULT: invite code into server/channel IDs. Nothing is stored
// here; the caller finishes setup with their own bot via /api/user/bot-config.
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body["inviteCode"] !== "string") {
    return NextResponse.json({ error: "Missing inviteCode" }, { status: 400 });
  }
  try {
    return NextResponse.json({ ok: true, serverConfig: decodeInvite(body["inviteCode"]) });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Invalid invite code" },
      { status: 400 }
    );
  }
}
