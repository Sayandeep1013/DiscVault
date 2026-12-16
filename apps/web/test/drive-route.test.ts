import { hrefOf, routeFromSegments, segmentsFromPathname } from "@discvault/screens";
import { describe, expect, it } from "vitest";

// /drive keeps where you are in the address: folder paths by name, so back, forward and links work.
describe("/drive URLs", () => {
  it("a folder path round-trips, spaces and all", () => {
    const route = { view: "drive" as const, driveId: "sp_x", path: ["The Series", "Book 1", "Session 1"] };
    const href = hrefOf(route);
    expect(href).toBe("/drive/sp_x/The%20Series/Book%201/Session%201");
    expect(routeFromSegments(segmentsFromPathname(href))).toEqual(route);
  });

  it("views, the bare /drive and a selected file", () => {
    expect(routeFromSegments(segmentsFromPathname("/drive/trash"))).toEqual({ view: "trash" });
    expect(routeFromSegments(segmentsFromPathname("/drive"))).toEqual({ view: "drive", path: [] });
    expect(hrefOf({ view: "drive", driveId: "sp_x", path: ["A"], select: "vv_1" })).toBe("/drive/sp_x/A?file=vv_1");
  });
});

// Settings (T5) is part of the drive now, still at /settings.
describe("/settings URLs", () => {
  it("/settings and a section map to the Settings route and back", async () => {
    const { webHref, webRoute } = await import("@/site/drive-routes");
    expect(webRoute("/settings")).toEqual({ view: "settings" });
    expect(webRoute("/settings/appearance")).toEqual({ view: "settings", section: "appearance" });
    expect(webHref({ view: "settings" })).toBe("/settings");
    expect(webHref({ view: "settings", section: "drives" })).toBe("/settings/drives");
    // Everything else stays under /drive.
    expect(webRoute("/drive/sp_x/A", "vv_1")).toEqual({ view: "drive", driveId: "sp_x", path: ["A"], select: "vv_1" });
    expect(webHref({ view: "starred" })).toBe("/drive/starred");
    expect(webRoute("/")).toEqual({ view: "drive", path: [] });
    // Search keeps its words, type and place from the query string.
    expect(webRoute("/drive/search", null, new URLSearchParams("q=act&type=video&in=sp_x/A"))).toEqual({ view: "search", q: "act", type: "video", driveId: "sp_x", path: ["A"] });
  });

  it("the drive app's own /drive/settings works too (the desktop's in-memory address)", () => {
    expect(routeFromSegments(segmentsFromPathname("/drive/settings/updates"))).toEqual({ view: "settings", section: "updates" });
  });
});
