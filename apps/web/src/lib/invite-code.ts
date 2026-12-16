// The shape of a drive invite code: 12 URL-safe characters (9 random bytes). No imports, so pages in
// the browser can check a code too (the return path after sign-in).
export const INVITE_CODE = /^[A-Za-z0-9_-]{12}$/;
