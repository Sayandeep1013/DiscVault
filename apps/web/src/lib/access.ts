// Who may do what with a file or a server. The membership rule itself lives in
// db.ts (activeMemberOfGuild); these are the checks every route makes with it.

import { NextResponse } from "next/server";
import { getGuildMembership, getMembership, getSpace, userHasGuild, type FileRow, type MemberRole, type Space } from "./db";
import { LEFT_MESSAGE, REMOVED_MESSAGE } from "./server-invites";

/**
 * See and download: your own file always; otherwise an active member of its
 * server. A file in Trash is seen by nobody until it is restored.
 */
export async function canSeeFile(
  userId: string,
  row: Pick<FileRow, "ownerId" | "guildId" | "deleted" | "trashed">
): Promise<boolean> {
  if (row.deleted || row.trashed) return false;
  if (row.ownerId === userId) return true;
  return row.guildId !== null && (await userHasGuild(userId, row.guildId));
}

/**
 * Why this user may not upload into this guild's server: removed by its owner,
 * or left it (D7). Null when they may (an active member, or no server yet).
 */
export async function uploadRefusal(userId: string, guildId: string): Promise<string | null> {
  const m = await getGuildMembership(userId, guildId);
  if (m?.status === "removed") return REMOVED_MESSAGE;
  if (m?.status === "left") return LEFT_MESSAGE;
  return null;
}

/** Rename, move and delete: the uploader, or the owner of the file's server. */
export function canEditFile(userId: string, row: Pick<FileRow, "ownerId" | "spaceOwnerId">): boolean {
  return row.ownerId === userId || (!!row.spaceOwnerId && row.spaceOwnerId === userId);
}

export const NOT_UPLOADER_OR_OWNER_MESSAGE = "Only the person who uploaded this file or the server's owner can do that.";
export const SERVER_NOT_FOUND_MESSAGE = "Server not found";
export const NOT_MEMBER_MESSAGE = "You are not a member of this server";
export const OWNER_ONLY_MESSAGE = "Only the server's owner can do that";

/**
 * A server route's gate. 404 when the server doesn't exist; 403 when the caller
 * isn't an active member ("You were removed from this server" for a removed
 * member); with `owner`, 403 for anyone but the owner.
 */
export async function serverGate(
  userId: string,
  spaceId: string,
  need: "member" | "owner"
): Promise<{ ok: true; space: Space; role: MemberRole } | { ok: false; res: NextResponse }> {
  const space = await getSpace(spaceId);
  if (!space) return { ok: false, res: NextResponse.json({ error: SERVER_NOT_FOUND_MESSAGE }, { status: 404 }) };
  const m = await getMembership(spaceId, userId);
  if (!m || m.status !== "active") {
    const error = m?.status === "removed" ? REMOVED_MESSAGE : NOT_MEMBER_MESSAGE;
    return { ok: false, res: NextResponse.json({ error }, { status: 403 }) };
  }
  const role: MemberRole = space.ownerId === userId ? "owner" : "member";
  if (need === "owner" && role !== "owner") {
    return { ok: false, res: NextResponse.json({ error: OWNER_ONLY_MESSAGE }, { status: 403 }) };
  }
  return { ok: true, space, role };
}

export const NOT_YOUR_FOLDER_MESSAGE =
  "This folder holds other people's files or folders: only the server's owner can do that.";

export const OWNER_CANT_LEAVE_MESSAGE = "The owner can't leave their own server";
