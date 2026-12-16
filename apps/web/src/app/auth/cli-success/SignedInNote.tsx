"use client";
import { EmptyState } from "@discvault/ui";
import { SiteFrame } from "@/site/SiteFrame";

export function SignedInNote() {
  return (
    <SiteFrame nav={false}>
      <EmptyState art="check" title="You're signed in">
        You can close this tab and go back to your terminal.
      </EmptyState>
    </SiteFrame>
  );
}
