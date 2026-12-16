// The drive's routes as website addresses: Settings at /settings (the address it always had),
// everything else under /drive.
import { hrefOf, type Route, routeFromSegments, segmentsFromPathname } from "@discvault/screens";

export function webHref(route: Route): string {
  if (route.view !== "settings") return hrefOf(route);
  return route.section ? `/settings/${encodeURIComponent(route.section)}` : "/settings";
}

/** A URL path (and ?file=, and search's ?q=, ?type=, ?in=) to a route. */
export function webRoute(pathname: string, select: string | null = null, params: { get(name: string): string | null } | null = null): Route {
  const settings = pathname === "/settings" || pathname.startsWith("/settings/");
  return routeFromSegments(segmentsFromPathname(pathname, settings ? "" : "/drive"), select, params);
}
