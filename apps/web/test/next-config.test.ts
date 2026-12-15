import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";

// An invite link's code is a secret (D9): /join pages must not pass their
// address on to other sites in the Referer header.

describe("next.config headers", () => {
  it("/join/* answers with Referrer-Policy: no-referrer", async () => {
    const rules = await nextConfig.headers!();
    const join = rules.find((r) => r.source === "/join/:path*");
    expect(join?.headers).toContainEqual({ key: "Referrer-Policy", value: "no-referrer" });
  });

  it("covers every invite page and nothing else", async () => {
    const rules = await nextConfig.headers!();
    const withPolicy = rules.filter((r) => r.headers.some((h) => h.key === "Referrer-Policy"));
    expect(withPolicy.map((r) => r.source)).toEqual(["/join/:path*"]);
  });
});
