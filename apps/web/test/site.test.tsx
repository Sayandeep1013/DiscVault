import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { appJoinHref, JoinView } from "@/site/JoinView";
import { botIdFromToken, botInviteUrl, driveHrefFromHome, signInError, signInHref } from "@/site/links";

// The website around the drive: the invite page's words, sign-in errors, and the small rules the
// pages share. Rendered to HTML without a browser.

const server = { name: "Film Night", ownerName: "Rohit", memberCount: 3, fileCount: 1204 };
const noop = () => {};
const view = (state: Parameters<typeof JoinView>[0]["state"]) => renderToStaticMarkup(<JoinView state={state} code="AbCd1234efgh" onJoin={noop} onSignIn={noop} />);

describe("the invite page", () => {
  it("signed out: who invited you, the drive and its numbers, and sign-in that comes back here", () => {
    const html = view({ kind: "preview", server, signedIn: false });
    expect(html).toContain("Rohit invited you to");
    expect(html).toContain("Film Night");
    expect(html).toContain("1,204");
    expect(html).toContain(`href="${signInHref("AbCd1234efgh")}"`);
    expect(signInHref("AbCd1234efgh")).toBe("/api/auth/login?next=%2Fjoin%2FAbCd1234efgh");
  });

  it("signed in: Join; then Joining; a refusal is shown", () => {
    expect(view({ kind: "preview", server, signedIn: true })).toContain("Join Film Night");
    expect(view({ kind: "joining", server })).toContain("Joining");
    expect(view({ kind: "failed", server, message: "You were removed from this server" })).toContain("You were removed from this server");
  });

  it("offers the desktop app too, quietly, with the same code", () => {
    for (const signedIn of [false, true]) {
      const html = view({ kind: "preview", server, signedIn });
      expect(html).toContain('href="discvault://join/AbCd1234efgh"');
      expect(html).toContain("Open in the DiscVault app");
    }
    expect(appJoinHref("a b/c")).toBe("discvault://join/a%20b%2Fc");
    expect(view({ kind: "invalid", message: "This invite is invalid or has expired" })).not.toContain("discvault://");
  });

  it("an invalid link says so and what to do", () => {
    const html = view({ kind: "invalid", message: "This invite is invalid or has expired" });
    expect(html).toContain("Invite not found");
    expect(html).toContain("Ask the person who sent it for a new link.");
  });
});

describe("site rules", () => {
  it("sign-in errors in plain words", () => {
    expect(signInError(null, null)).toBeNull();
    expect(signInError("invalid_state", null)).toMatch(/another tab/);
    expect(signInError("discord_busy", "3")).toMatch(/in about 3 minutes/);
    expect(signInError("anything", null)).toBe("Sign-in failed. Try again.");
  });

  it("old addresses on / lead into the drive", () => {
    expect(driveHrefFromHome("?server=sp_abc")).toBe("/drive/sp_abc");
    expect(driveHrefFromHome("?connected=1")).toBe("/drive");
    expect(driveHrefFromHome("?server=../x")).toBeNull();
    expect(driveHrefFromHome("")).toBeNull();
  });

  it("a bot token gives the bot's id, and the invite asks for four permissions", () => {
    const token = `${Buffer.from("123456789012345678").toString("base64").replace(/=+$/, "")}.abc.def`;
    expect(botIdFromToken(token)).toBe("123456789012345678");
    expect(botIdFromToken("not a token")).toBeNull();
    expect(botInviteUrl("123456789012345678")).toContain("permissions=101376");
  });
});
