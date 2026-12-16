"use client";
import { WebBackend } from "@discvault/drive";
import { DriveApp, type DriveNav, type HostLinks, type Route } from "@discvault/screens";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { connectMessage } from "@/lib/messages";
import { webHref, webRoute } from "@/site/drive-routes";
import { CODES_HREF, driveHrefFromHome, loginHref, PICK_CHANNEL_HREF, SITE_LINKS, signInHrefFor } from "@/site/links";

/** What the drive links to on this website. Sign-in and sign-out come back to the page on screen. */
const LINKS: HostLinks = {
  signIn: SITE_LINKS.signIn,
  signInFor: signInHrefFor,
  signedOutFor: loginHref,
  setup: SITE_LINKS.setup,
  help: SITE_LINKS.help,
  codes: CODES_HREF,
  pickChannel: PICK_CHANNEL_HREF,
  addBot: "/setup?advanced=1",
};

// One backend for the life of the tab, so uploads and the transfer list survive moving between folders.
let backend: WebBackend | null = null;
function webBackend(): WebBackend {
  backend ??= new WebBackend();
  return backend;
}

/** Routes live in the URL: /drive/<drive>/<folder path>, ?file= selects a file. Back and forward work. */
function useUrlNav(): DriveNav {
  const pathname = usePathname() ?? "/";
  const params = useSearchParams();
  const router = useRouter();
  const select = params?.get("file") ?? null;
  const route = useMemo((): Route => webRoute(pathname, select, params), [pathname, select, params]);
  const routerRef = useRef(router);
  routerRef.current = router;
  return useMemo(
    (): DriveNav => ({
      route,
      go(next, opts) {
        const href = webHref(next);
        if (opts?.replace) routerRef.current.replace(href, { scroll: false });
        else routerRef.current.push(href, { scroll: false });
      },
      href: webHref,
    }),
    [route]
  );
}

/**
 * Back from "Pick the channel" with an error: the words for Settings, read once. The error leaves
 * the address at once, so a reload or Back doesn't show it again.
 */
function noticeFromUrl(): string | null {
  const url = new URL(window.location.href);
  const e = url.searchParams.get("connect_error");
  if (!e) return null;
  const words = connectMessage(e, url.searchParams.get("wait"));
  url.searchParams.delete("connect_error");
  url.searchParams.delete("wait");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return words;
}

function Drive() {
  const nav = useUrlNav();
  const be = useMemo(webBackend, []);
  // Back from "Pick the channel" with an error: Settings says what happened.
  const [notice] = useState(() => noticeFromUrl());
  return <DriveApp backend={be} nav={nav} links={LINKS} settingsNotice={notice} />;
}

/**
 * Client-only: the drive draws from what this browser saved (lists, theme, last drive), which the
 * server can't know, so nothing of it is rendered on the server.
 */
export function DriveClient() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    // Older addresses that land on "/": /?server=<id> (a joined server), /?connected=1.
    const to = window.location.pathname === "/" ? driveHrefFromHome(window.location.search) : null;
    if (to) window.history.replaceState(null, "", to);
    setMounted(true);
  }, []);
  return (
    <div className="dv-web-drive">
      {mounted ? (
        <Suspense fallback={null}>
          <Drive />
        </Suspense>
      ) : null}
    </div>
  );
}
