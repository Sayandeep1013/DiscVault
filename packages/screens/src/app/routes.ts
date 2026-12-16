/**
 * The drive's own routes. The website maps them to real URLs under /drive (so back, forward and
 * shared links work); the desktop keeps them in memory. Folder paths are names, as people read them:
 *   /drive                                  your first drive
 *   /drive/sp_x                             the top of a drive
 *   /drive/sp_x/The Series/Book 1           a folder
 *   /drive/sp_x/The Series?file=vv_abc      a folder with a file selected (Copy link)
 *   /drive/starred | recent | shared | trash
 */

export type ViewName = "starred" | "recent" | "shared" | "trash";

export type Route =
  | { view: "drive"; driveId?: string; path: string[]; select?: string }
  | { view: ViewName };

export const VIEWS: readonly ViewName[] = ["starred", "recent", "shared", "trash"];

export interface DriveNav {
  route: Route;
  go(route: Route, opts?: { replace?: boolean }): void;
  /** In-app history (desktop). The website uses the browser's. */
  back?(): void;
  forward?(): void;
  /** The URL for a route, for links and Copy link. */
  href(route: Route): string;
}

/** URL path segments (already decoded) and the ?file= value to a route. */
export function routeFromSegments(segments: readonly string[], select?: string | null): Route {
  const [first, ...rest] = segments;
  if (!first) return { view: "drive", path: [] };
  if ((VIEWS as readonly string[]).includes(first) && rest.length === 0) return { view: first as ViewName };
  return select ? { view: "drive", driveId: first, path: rest, select } : { view: "drive", driveId: first, path: rest };
}

export function segmentsOf(route: Route): string[] {
  if (route.view !== "drive") return [route.view];
  return route.driveId ? [route.driveId, ...route.path] : [];
}

/** "/drive/sp_x/The%20Series?file=vv_a" */
export function hrefOf(route: Route, base = "/drive"): string {
  const segs = segmentsOf(route).map((s) => encodeURIComponent(s));
  const path = segs.length ? `${base}/${segs.join("/")}` : base;
  return route.view === "drive" && route.select ? `${path}?file=${encodeURIComponent(route.select)}` : path;
}

/** Splits a URL pathname under `base` back into decoded segments. */
export function segmentsFromPathname(pathname: string, base = "/drive"): string[] {
  const rest = pathname.startsWith(base) ? pathname.slice(base.length) : pathname;
  return rest
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
}

export function sameRoute(a: Route, b: Route): boolean {
  return hrefOf(a) === hrefOf(b);
}
