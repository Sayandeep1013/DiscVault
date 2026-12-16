"use client";
import { WebBackend } from "@discvault/drive";
import { DriveApp, type DriveNav, hrefOf, type Route, routeFromSegments, segmentsFromPathname } from "@discvault/screens";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { driveHrefFromHome, loginHref, SITE_LINKS, signInHrefFor } from "@/site/links";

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
  const route = useMemo((): Route => routeFromSegments(segmentsFromPathname(pathname), select, params), [pathname, select, params]);
  const routerRef = useRef(router);
  routerRef.current = router;
  return useMemo(
    (): DriveNav => ({
      route,
      go(next, opts) {
        const href = hrefOf(next);
        if (opts?.replace) routerRef.current.replace(href, { scroll: false });
        else routerRef.current.push(href, { scroll: false });
      },
      href: (r) => hrefOf(r),
    }),
    [route]
  );
}

/** The site's pages, and sign-in links that come back to the page on screen (the drive asks per route). */
const DRIVE_LINKS = { ...SITE_LINKS, signInFor: signInHrefFor, signedOutFor: loginHref };

function Drive() {
  const nav = useUrlNav();
  const be = useMemo(webBackend, []);
  return <DriveApp backend={be} nav={nav} links={DRIVE_LINKS} />;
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
