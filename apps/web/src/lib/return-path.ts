import { INVITE_CODE } from "./server-invites";

/**
 * Where a web sign-in may send someone back to. Only an invite page, so the
 * state can't be used to send people anywhere else.
 */
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = /^\/join\/([^/?#]+)$/.exec(value);
  return m && INVITE_CODE.test(m[1]!) ? value : null;
}

/** The cookie that keeps the return path through Discord's sign-in screen. */
export const RETURN_COOKIE = "dv_return";
