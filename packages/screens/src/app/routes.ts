/**
 * The drive's own routes. The website maps them to real URLs under /drive (so back, forward and
 * shared links work); the desktop keeps them in memory. Folder paths are names, as people read them:
 *   /drive                                  your first drive
 *   /drive/sp_x                             the top of a drive
 *   /drive/sp_x/The Series/Book 1           a folder
 *   /drive/sp_x/The Series?file=vv_abc      a folder with a file selected (Copy link)
 *   /drive/starred | recent | shared | trash
 *   /drive/search?q=act&type=video&in=sp_x/The Series   search results (in a drive or folder, or everywhere)
 *   /drive/all                              every signed-in account together (T4)
 *   /drive/settings[/appearance]            Settings, at a section (T5; the website serves it at /settings)
 */

/** The type filter of a search: as the server takes it. */
export type SearchKind = "folder" | "file" | "video" | "audio" | "image" | "document" | "archive";

/** Search results: what for, of which type, and where (a drive, and a folder path in it). */
export interface SearchRoute {
  view: "search";
  q: string;
  type?: SearchKind;
  driveId?: string;
  path?: string[];
}

export type ViewName = "starred" | "recent" | "shared" | "trash" | "all";

export type Route =
  | { view: "drive"; driveId?: string; path: string[]; select?: string }
  | { view: ViewName }
  | SearchRoute
  | { view: "settings"; section?: string };

export const VIEWS: readonly ViewName[] = ["starred", "recent", "shared", "trash", "all"];

export interface DriveNav {
  route: Route;
  go(route: Route, opts?: { replace?: boolean }): void;
  /** In-app history (desktop). The website uses the browser's. */
  back?(): void;
  forward?(): void;
  /** The URL for a route, for links and Copy link. */
  href(route: Route): string;
}

const SEARCH_KINDS: readonly SearchKind[] = ["folder", "file", "video", "audio", "image", "document", "archive"];

/** URL path segments (already decoded), the ?file= value and, for search, the query string, to a route. */
export function routeFromSegments(segments: readonly string[], select?: string | null, params?: { get(name: string): string | null } | null): Route {
  const [first, ...rest] = segments;
  if (!first) return { view: "drive", path: [] };
  if (first === "search" && rest.length === 0) {
    const r: SearchRoute = { view: "search", q: params?.get("q") ?? "" };
    const type = params?.get("type");
    if (type && (SEARCH_KINDS as readonly string[]).includes(type)) r.type = type as SearchKind;
    const [driveId, ...path] = (params?.get("in") ?? "").split("/").filter(Boolean);
    if (driveId) {
      r.driveId = driveId;
      if (path.length) r.path = path;
    }
    return r;
  }
  if (first === "settings" && rest.length <= 1) return rest[0] ? { view: "settings", section: rest[0] } : { view: "settings" };
  if ((VIEWS as readonly string[]).includes(first) && rest.length === 0) return { view: first as ViewName };
  return select ? { view: "drive", driveId: first, path: rest, select } : { view: "drive", driveId: first, path: rest };
}

export function segmentsOf(route: Route): string[] {
  if (route.view === "settings") return route.section ? ["settings", route.section] : ["settings"];
  if (route.view !== "drive") return [route.view];
  return route.driveId ? [route.driveId, ...route.path] : [];
}

/** "/drive/sp_x/The%20Series?file=vv_a" */
export function hrefOf(route: Route, base = "/drive"): string {
  const segs = segmentsOf(route).map((s) => encodeURIComponent(s));
  const path = segs.length ? `${base}/${segs.join("/")}` : base;
  if (route.view === "search") {
    const qs = new URLSearchParams({ q: route.q });
    if (route.type) qs.set("type", route.type);
    if (route.driveId) qs.set("in", [route.driveId, ...(route.path ?? [])].join("/"));
    return `${path}?${qs.toString()}`;
  }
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
