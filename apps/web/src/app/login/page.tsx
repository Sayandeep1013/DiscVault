"use client";
import { Icon } from "@discvault/ui";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { signInError, signInHrefFor } from "@/site/links";
import { DiscordMark, Split } from "@/site/Split";

function LoginContent() {
  const params = useSearchParams();
  const error = signInError(params?.get("error") ?? null, params?.get("wait") ?? null);
  // /login?next=/drive/...: back to that page after Discord (only pages safeReturnPath allows).
  const href = signInHrefFor(params?.get("next"));
  return (
    <Split>
      <h1 className="dv-split__h dv-title">Sign in to DiscVault</h1>
      <p className="dv-split__sub">Keep big files in a Discord server of your own, and get them back whenever you need them.</p>
      {error ? (
        <p className="dv-site__alert" role="alert">
          <Icon name="warn" size={16} />
          <span>{error}</span>
        </p>
      ) : null}
      <div className="dv-split__actions">
        <a href={href} className="dv-btn dv-btn--primary dv-btn--l">
          <DiscordMark />
          <span className="dv-btn__label">Sign in with Discord</span>
        </a>
      </div>
      <p className="dv-split__note">Signing in only shares your Discord username and picture.</p>
    </Split>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginContent />
    </Suspense>
  );
}
