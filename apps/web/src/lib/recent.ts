import { recordRecent } from "./drive-db";
import { redact } from "./webhook";

/**
 * Notes a download for Recent without holding up the download: a failure is
 * logged and otherwise ignored.
 */
export function noteOpened(userId: string, fileId: string): void {
  void recordRecent(userId, fileId).catch((err) =>
    console.error(`[recent] ${fileId}:`, redact(err instanceof Error ? err.message : String(err)))
  );
}
