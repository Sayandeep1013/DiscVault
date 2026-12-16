import { clearDriveCache, type StorageLike } from "@discvault/screens";

/**
 * Signs out: forgets what this browser saved of your drives (always, even if the server can't be
 * reached), then ends the session on the server. Returns an error to show, or null when done.
 */
export async function signOutHere(fetchFn: typeof fetch, storage: StorageLike | null): Promise<string | null> {
  clearDriveCache(storage);
  const res = await fetchFn("/api/auth/logout", { method: "POST" }).catch(() => null);
  if (res?.ok) return null;
  return "Couldn't reach DiscVault to sign out, so try again to end the session. This browser has already forgotten your files.";
}
