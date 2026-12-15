import { NextRequest, NextResponse } from "next/server";
import { getInvitePreview } from "@/lib/db";
import { INVITE_INVALID_MESSAGE, inviteHash } from "@/lib/server-invites";

export const dynamic = "force-dynamic";

// What an invite leads to, before signing in. No session needed; the code is
// looked up by its hash and never logged.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const hash = inviteHash(code);
  const preview = hash ? await getInvitePreview(hash) : null;
  if (!preview) return NextResponse.json({ error: INVITE_INVALID_MESSAGE }, { status: 404 });
  return NextResponse.json(
    { server: { name: preview.name, ownerName: preview.ownerName, memberCount: preview.memberCount, fileCount: preview.fileCount } },
    { headers: { "Cache-Control": "no-store" } }
  );
}
