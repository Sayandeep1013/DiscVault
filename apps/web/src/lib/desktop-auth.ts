import { createHash, randomBytes } from "node:crypto";

// Desktop sign-in (RFC 8252 loopback redirect + RFC 7636 PKCE, S256).
// The desktop app listens on 127.0.0.1:<port>, opens the browser at
// /api/auth/desktop/start, and later trades a one-time code plus its secret
// verifier for a device session.

const B64URL = /^[A-Za-z0-9_-]+$/;

/** A loopback port the app may listen on: an integer from 1024 to 65535. */
export function parsePort(raw: string | null): number | null {
  if (!raw || !/^\d{4,5}$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 1024 && port <= 65535 ? port : null;
}

/** PKCE S256 challenge: base64url of a SHA-256, always 43 characters. */
export function isValidChallenge(raw: string | null): raw is string {
  return !!raw && raw.length === 43 && B64URL.test(raw);
}

/** The app's own state value, echoed back to it: 16-128 base64url characters. */
export function isValidAppState(raw: string | null): raw is string {
  return !!raw && raw.length >= 16 && raw.length <= 128 && B64URL.test(raw);
}

/** PKCE verifier: 43-128 characters from the unreserved set. */
export function isValidVerifier(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length >= 43 && raw.length <= 128 && /^[A-Za-z0-9._~-]+$/.test(raw);
}

export function challengeFor(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function newLoginCode(): string {
  return randomBytes(32).toString("base64url");
}

export function loopbackRedirect(port: number, params: Record<string, string>): string {
  return `http://127.0.0.1:${port}/callback?${new URLSearchParams(params)}`;
}

/** Device names are shown in settings only; keep them short and printable. */
export function cleanDeviceName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/[^\p{L}\p{N} ._()-]/gu, "").trim().slice(0, 64);
  return name || null;
}

export const LOGIN_CODE_TTL_MS = 2 * 60 * 1000;
