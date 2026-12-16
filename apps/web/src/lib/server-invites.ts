import { randomBytes } from "node:crypto";
import { INVITE_CODE } from "./invite-code";
import { hashToken } from "./token-hash";

export { INVITE_CODE };

// Invite codes are secrets (D9): 12 URL-safe characters from 9 random bytes.
// Only their SHA-256 is stored, plus the first 4 characters as a hint. A code
// is never logged.

export const INVITE_INVALID_MESSAGE = "This invite is invalid or has expired";
export const REMOVED_MESSAGE = "You were removed from this server";
export const LEFT_MESSAGE = "You left this server. Join it again through an invite to upload there.";
export const DEFAULT_INVITE_DAYS = 7;

export function newInviteCode(): { code: string; hash: string; hint: string } {
  const code = randomBytes(9).toString("base64url");
  return { code, hash: hashToken(code), hint: code.slice(0, 4) };
}

/** The hash to look a code up by, or null when it can't be a code at all. */
export function inviteHash(code: string): string | null {
  return INVITE_CODE.test(code) ? hashToken(code) : null;
}

export function inviteUrl(code: string): string {
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  return `${appUrl}/join/${code}`;
}

/**
 * Reads `{ expiresInDays?: 1 | 7 | 30 | null, maxUses?: 1..100 | null }`.
 * A missing expiresInDays means 7 days; null means never. A missing maxUses means unlimited.
 */
export function parseInviteOptions(
  body: unknown
): { ok: true; expiresInDays: number | null; maxUses: number | null } | { ok: false; error: string } {
  const b = (body && typeof body === "object" ? body : {}) as { expiresInDays?: unknown; maxUses?: unknown };
  let expiresInDays: number | null = DEFAULT_INVITE_DAYS;
  if (b.expiresInDays === null) expiresInDays = null;
  else if (b.expiresInDays !== undefined) {
    if (b.expiresInDays !== 1 && b.expiresInDays !== 7 && b.expiresInDays !== 30) {
      return { ok: false, error: "expiresInDays must be 1, 7, 30 or null" };
    }
    expiresInDays = b.expiresInDays;
  }
  let maxUses: number | null = null;
  if (b.maxUses !== undefined && b.maxUses !== null) {
    if (typeof b.maxUses !== "number" || !Number.isInteger(b.maxUses) || b.maxUses < 1 || b.maxUses > 100) {
      return { ok: false, error: "maxUses must be a whole number from 1 to 100, or null" };
    }
    maxUses = b.maxUses;
  }
  return { ok: true, expiresInDays, maxUses };
}
