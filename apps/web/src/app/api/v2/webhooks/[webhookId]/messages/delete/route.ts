import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getWebhookToken } from "@/lib/db";
import { MAX_ORPHAN_DELETES, deleteWebhookMessages } from "@/lib/file-pieces";
import { ORPHAN_WEBHOOK_GONE_MESSAGE } from "@/lib/messages";
import { redact } from "@/lib/webhook";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const SNOWFLAKE = /^\d{1,25}$/;

// Removes pieces the desktop app posted through one of the caller's own
// webhooks and no longer has the URL for (a cancelled upload, or a server left
// or removed from while the app was closed). Any webhook vault of the caller's,
// active or not; being removed from or having left its server doesn't matter:
// these are their own pieces. The token stays on the server.
export async function POST(req: NextRequest, { params }: { params: Promise<{ webhookId: string }> }) {
  const { webhookId } = await params;
  const ctx = await getAuthContext(req);
  if (!ctx) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as { messageIds?: unknown } | null;
  const ids = body?.messageIds;
  if (
    !Array.isArray(ids) || ids.length < 1 || ids.length > MAX_ORPHAN_DELETES ||
    !ids.every((id): id is string => typeof id === "string" && SNOWFLAKE.test(id))
  ) {
    return NextResponse.json({ error: `messageIds must be 1 to ${MAX_ORPHAN_DELETES} message ids` }, { status: 400 });
  }

  let token: string | null = null;
  if (SNOWFLAKE.test(webhookId)) {
    try {
      token = await getWebhookToken(ctx.userId, webhookId);
    } catch (err) {
      console.error(`[orphans] webhook ${webhookId}: reading its token failed:`, redact(err instanceof Error ? err.message : String(err)));
      return NextResponse.json({ error: "Couldn't read this vault channel. Try again." }, { status: 500 });
    }
  }
  if (!token) return NextResponse.json({ error: "Webhook not found" }, { status: 404 });

  const result = await deleteWebhookMessages(webhookId, token, [...new Set(ids)]);
  console.log(
    `[orphans] ${ctx.userId} webhook ${webhookId}: ${result.deleted.length} deleted, ${result.gone.length} already gone, ` +
      `${result.failed.length} failed${result.webhookGone ? ", webhook gone" : ""}`
  );
  const { deleted, gone, failed } = result;
  if (result.webhookGone) {
    return NextResponse.json({ error: ORPHAN_WEBHOOK_GONE_MESSAGE, deleted, gone, failed }, { status: 409 });
  }
  return NextResponse.json({ deleted, gone, failed });
}
