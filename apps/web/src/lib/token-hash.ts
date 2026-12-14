import { createHash } from "node:crypto";

/**
 * Session tokens are stored only as their SHA-256, so a copy of the database
 * cannot be used to sign in. The same function hashes on write and on lookup.
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
