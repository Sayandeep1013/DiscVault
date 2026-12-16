"use client";
import type { DriveError } from "@discvault/drive";
import { Button, EmptyState } from "@discvault/ui";

/** Why a load failed, in words: the server asleep or out of reach, or what it said. */
export function failReason(error: DriveError | undefined): string {
  if (!error || error.unreachable) return "DiscVault's server isn't answering. It may be waking up, which takes up to a minute.";
  return error.message;
}

/**
 * What a view shows when its data didn't come, in place of a skeleton that would wait forever.
 * "s" fits a dialog or a panel; the default fills a view.
 */
export function LoadFailed({
  what,
  error,
  onRetry,
  size = "m",
}: {
  /** "This folder", "Trash", "People in Film Night"… */
  what: string;
  error: DriveError | undefined;
  onRetry: () => void;
  size?: "s" | "m";
}) {
  return (
    <EmptyState
      art={error?.unreachable === false ? "warn" : "cloudOff"}
      size={size}
      title={`${what} didn't load`}
      className="dv-app__loadfail"
      actions={
        <Button icon="refresh" size={size === "s" ? "s" : "m"} onClick={onRetry}>
          Try again
        </Button>
      }
    >
      {failReason(error)}
    </EmptyState>
  );
}
