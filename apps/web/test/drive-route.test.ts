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
