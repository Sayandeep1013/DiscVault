"use client";
import { DiscMark, DvRoot, type Theme, ToastProvider } from "@discvault/ui";
import Link from "next/link";
import { type ReactNode, useEffect, useState } from "react";

/** The theme the drive saved (Light, Dark or Same as Windows), so every page matches it. */
function useSavedTheme(): Theme {
  const [theme, setTheme] = useState<Theme>("system");
  useEffect(() => {
    try {
      const t = window.localStorage.getItem("dv-theme");
      if (t === "light" || t === "dark" || t === "system") setTheme(t);
    } catch {
      /* ignore */
    }
  }, []);
  return theme;
}

/**
 * The frame of the website's own pages (sign-in, setup, settings, invites, help): the brand bar on
 * top and one column of content, in the design system. The drive itself has its own shell.
 */
export function SiteFrame({ children, nav = true, wide = false }: { children: ReactNode; nav?: boolean; wide?: boolean }) {
  const theme = useSavedTheme();
  return (
    <DvRoot theme={theme} className="dv-site">
      <ToastProvider>
        <header className="dv-site__bar" data-surface="rail">
          <Link href="/" className="dv-site__brand">
            <DiscMark size={26} variant="reverse" />
            <span>DiscVault</span>
          </Link>
          {nav ? (
            <nav className="dv-site__nav" aria-label="Site">
              <Link href="/">Your files</Link>
              <Link href="/settings">Settings</Link>
              <Link href="/help">Help</Link>
            </nav>
          ) : null}
        </header>
        <main className={wide ? "dv-site__main is-wide" : "dv-site__main"}>{children}</main>
      </ToastProvider>
    </DvRoot>
  );
}

/** One titled block of a page: a heading, a line under it, then its content. */
export function Section({ title, id, children, aside }: { title: string; id: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="dv-site__sec" aria-labelledby={id}>
      <div className="dv-site__sechead">
        <h2 id={id} className="dv-title">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** A link that looks like a design-system button. */
export function LinkButton({
  href,
  children,
  variant = "secondary",
  external,
  onClick,
}: {
  href: string;
  children: ReactNode;
  variant?: "primary" | "secondary" | "quiet";
  external?: boolean;
  onClick?: () => void;
}) {
  return (
    <a href={href} className={`dv-btn dv-btn--${variant}`} onClick={onClick} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>
      <span className="dv-btn__label">{children}</span>
    </a>
  );
}
