// Deleting for good: what Empty Trash, "Delete forever" and the 30-day purge
// share (decision R-D7). The pieces leave Discord the way DELETE
// /api/v2/files/:id removes them: through the webhook or bot that posted them,
// after checking they can be reached. A desktop session gets back the message
// ids of files its current webhook posted and removes them itself (its saved
// queue survives restarts), as with DELETE (removedBy "app").

import { after } from "next/server";
import { getActiveWebhookVault, getFileRow, markTrashedFileDeleted, type FileRow } from "./db";
import { TRASH_DAYS, expiredTrashFileIds, forgetExpiredFolders, notePurgeFailure } from "./drive-db";
import { PieceError, deletePieces, messagesOf, reach, type Reach } from "./file-pieces";
import { DELETE_UNREACHABLE_MESSAGE } from "./messages";
import { redact } from "./webhook";

/** Pieces the desktop app removes itself, through its current webhook. */
export interface HandOff {
  fileId: string;
  webhookId: string;
  messageIds: string[];
}

export interface ForeverResult {
  deleted: string[];
  /** For a desktop session: what its app removes (removedBy "app") */
  handOff: HandOff[];
  /** Still in Trash: their pieces couldn't be reached, so nothing was hidden */
  failed: Array<{ id: string; status: number; error: string }>;
}

/** A file that was restored (or trashed again) after the caller read it. */
export const NO_LONGER_IN_TRASH = "This file isn't in Trash any more: it was restored or changed meanwhile.";

/** One reach per webhook (or bot) per request, not one per file: a 320-file folder checks its webhook once. */
function reacher(): (row: FileRow, userId: string) => Promise<Reach> {
  const cache = new Map<string, Promise<Reach>>();
  return (row, userId) => {
    const key = `${userId}|${row.webhookId ? `w:${row.webhookId}` : `b:${row.guildId}`}|${row.ownerId}`;
    let p = cache.get(key);
    if (!p) {
      p = reach(row, userId, { forDelete: true });
      p.catch(() => {}); // read by every file that shares it
      cache.set(key, p);
    }
    return p;
  };
}

function failureOf(err: unknown): { status: number; error: string } {
  const message = redact(err instanceof Error ? err.message : String(err));
  return err instanceof PieceError ? { status: err.status, error: message } : { status: 502, error: DELETE_UNREACHABLE_MESSAGE };
}

/**
 * Deletes these files for good, for a signed-in user who may (the routes
 * checked). Each file is hidden only once its pieces are known to be
 * reachable; the server removes them after the response, except those the
 * caller's desktop app removes itself.
 */
export async function deleteFilesForever(rows: FileRow[], actor: { userId: string; source: string }): Promise<ForeverResult> {
  const out: ForeverResult = { deleted: [], handOff: [], failed: [] };
  if (rows.length === 0) return out;
  const vault = actor.source === "desktop" ? await getActiveWebhookVault(actor.userId) : null;
  const get = reacher();
  const background: Array<{ row: FileRow; via: Reach }> = [];
  for (const row of rows) {
    if (!row.trashedAt) {
      out.failed.push({ id: row.id, status: 409, error: NO_LONGER_IN_TRASH });
      continue;
    }
    let via: Reach;
    try {
      via = await get(row, actor.userId);
    } catch (err) {
      const f = failureOf(err);
      console.error(`[trash] ${row.id}: can't be deleted for good: ${f.error}`);
      out.failed.push({ id: row.id, ...f });
      continue;
    }
    // only if it is still in Trash from the same trashing: a restore since the row was read wins
    if (!(await markTrashedFileDeleted(row.id, row.trashedAt))) {
      out.failed.push({ id: row.id, status: 409, error: NO_LONGER_IN_TRASH });
      continue;
    }
    out.deleted.push(row.id);
    if (row.webhookId && row.webhookId === vault?.webhookId) {
      out.handOff.push({ fileId: row.id, webhookId: row.webhookId, messageIds: messagesOf(row).map((m) => m.messageId) });
    } else {
      background.push({ row, via });
    }
  }
  if (background.length > 0) {
    // after(): once the response is sent; one file at a time (webhooks have small rate limits)
    after(async () => {
      for (const b of background) await deletePieces(b.row, actor.userId, b.via);
    });
  }
  return out;
}

/** Most files one purge run deletes; the rest wait for the next run. */
export const PURGE_BATCH = 50;

/**
 * Deletes for good what has been in Trash for 30 days: the pieces through the
 * uploader's webhook (or a bot in that server), then the rows. A file whose
 * pieces can never be removed (its webhook or bot is gone: a 409) is
 * forgotten anyway, with a log line; one Discord couldn't be asked about now
 * is tried again later, backing off (notePurgeFailure), so it never holds up
 * the rest. Then folders whose files are all gone are forgotten.
 */
export async function purgeExpiredTrash(now = Date.now()): Promise<{ purged: number; kept: number; folders: number }> {
  const cutoff = new Date(now - TRASH_DAYS * 86_400_000).toISOString();
  const nowIso = new Date(now).toISOString();
  let purged = 0;
  let kept = 0;
  const get = reacher();
  for (const id of await expiredTrashFileIds(cutoff, PURGE_BATCH, nowIso)) {
    const row = await getFileRow(id);
    // read again: restored, or trashed again (a new 30 days) since it was picked
    if (!row || row.deleted || !row.trashed || !row.trashedAt || row.trashedAt >= cutoff) continue;
    const trashedAt = row.trashedAt;
    const userId = row.ownerId ?? row.spaceOwnerId ?? "";
    let via: Reach | null = null;
    try {
      via = await get(row, userId);
    } catch (err) {
      const f = failureOf(err);
      if (f.status !== 409) {
        kept++;
        const tries = await notePurgeFailure(id, trashedAt, nowIso);
        console.error(`[trash] purge ${id}: kept, try ${tries} failed (${f.error}); trying again later`);
        continue;
      }
      console.error(`[trash] purge ${id}: its pieces can't be removed any more (${f.error}); forgetting it`);
    }
    if (!(await markTrashedFileDeleted(id, trashedAt, cutoff))) continue; // restored meanwhile: its pieces stay
    purged++;
    if (via) await deletePieces(row, userId, via);
  }
  const folders = await forgetExpiredFolders(cutoff);
  if (purged || kept || folders) console.log(`[trash] purge: ${purged} files deleted for good, ${kept} kept, ${folders} folder rows forgotten`);
  return { purged, kept, folders };
}

/** The purge runs at most once an hour, the first time 10 minutes after start-up. */
export const PURGE_EVERY_MS = 60 * 60_000;
export const FIRST_PURGE_AFTER_MS = 10 * 60_000;
let nextPurgeAt = Date.now() + FIRST_PURGE_AFTER_MS;
let purging = false;

/**
 * Starts a purge in the background when one is due. Called from routes the
 * apps poll (the file lists), since the server has no scheduler of its own;
 * /api/health stays off the database on purpose.
 */
export function schedulePurge(now = Date.now()): boolean {
  if (purging || now < nextPurgeAt) return false;
  purging = true;
  nextPurgeAt = now + PURGE_EVERY_MS;
  void purgeExpiredTrash(now)
    .catch((err) => console.error("[trash] purge failed:", redact(err instanceof Error ? err.message : String(err))))
    .finally(() => {
      purging = false;
    });
  return true;
}
