import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { listServers } from "@/lib/db";

export const dynamic = "force-dynamic";

// The servers the caller is an active member of (PLAN section 4).
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  return NextResponse.json({ servers: await listServers(ctx.userId) }, { headers: { "Cache-Control": "no-store" } });
}
