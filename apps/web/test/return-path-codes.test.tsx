import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { RETURN_PATH_MAX, safeReturnPath } from "@/lib/return-path";
import { loginHref, signInHrefFor } from "@/site/links";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const { CodesView, driveForGuild, importHref } = await import("@/site/CodesView");

// The page sign-in comes back to (safeReturnPath), and /codes for old DISCVAULT: share codes.

describe("safeReturnPath", () => {
  it("keeps the site's own pages, unchanged", () => {
    for (const ok of [
      "/",
      "/drive",
      "/drive/sp_x",
      "/drive/sp_x/The%20Series/Book%201/Session%203",
      "/drive/sp_x/Photos?file=vv_abc-1",
      "/drive/starred",
      "/drive/sp_x/50%25%20done",
      "/drive/sp_x/Tom's%20(old)%20films",
      "/join/AbCd1234efgh",
      "/settings",
      "/settings/appearance",
      "/settings/keys",
      "/setup",
      "/help",
      "/codes",
    ]) {
      expect(safeReturnPath(ok), ok).toBe(ok);
    }
  });

  it("refuses other sites, tricks and pages sign-in mustn't return to", () => {
    for (const bad of [
      "https://evil.example",
      "http:/evil",
      "//evil.example",
      "///evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "/%2F%2Fevil.example",
      "/%2f%2fevil.example",
      "/%5Cevil.example",
      "/%5cevil.example",
      "/drive/%2F%2Fevil.example",
      "/drive/%5C%5Cevil.example",
      "/drive/%252F%252Fevil.example",
      "/drive/%255Cevil",
      "/drive/%2e%2e/%2e%2e/api/auth/logout",
      "/drive/%252e%252e/api",
      "/drive/../../api/auth/logout",
      "/drive/./x",
      "/drive/x/..",
      "/drive//x",
      "/drive/",
      "/drive/%",
      "/drive/%E0%A4%A",
      "javascript:alert(1)",
      "/javascript:alert(1)",
      "data:text/html,hi",
      "/api/auth/logout",
      "/api/auth/desktop/start",
      "/login",
      "/login?next=/drive",
      "/auth/cli-success",
      "/ drive",
      " /drive",
      "/drive\n",
      "/drive\r\n/x",
      "/drive\t",
      "/drive\u0000",
      "/drive ",
      "/drive@evil.example",
      "/drive?next=//evil",
      "/drive?file=//evil",
      "/drive?file=a&x=1",
      "/drive?",
      "/settings?section=x",
      "/settings#x",
      "/settings/x",
      "/settings/Appearance",
      "/settings/appearance/x",
      "/settings/__proto__",
      "/join",
      "/join/short",
      "/join/AbCd1234efgh/x",
      "/join/AbCd1234efgh?x=1",
      "/Drive",
      "/drivex",
      "/constructor",
      "/__proto__",
      "/toString",
      `/drive/${"a".repeat(RETURN_PATH_MAX)}`,
      "",
    ]) {
      expect(safeReturnPath(bad), JSON.stringify(bad)).toBeNull();
    }
    for (const notString of [null, undefined, 42, ["/drive"], { toString: () => "/drive" }]) {
      expect(safeReturnPath(notString)).toBeNull();
    }
  });

  it("whatever it keeps stays on this site, at that path", () => {
    for (const p of ["/drive/sp_x/a%20b", "/codes", "/join/AbCd1234efgh", "/drive/sp_x?file=vv_1"]) {
      const kept = safeReturnPath(p);
      expect(kept).not.toBeNull();
      expect(new URL(kept as string, "https://discvault.example").origin).toBe("https://discvault.example");
    }
  });

  it("the sign-in links carry it only when it is kept", () => {
    expect(loginHref("/drive/sp_x/a%20b")).toBe("/login?next=%2Fdrive%2Fsp_x%2Fa%2520b");
    expect(loginHref("//evil.example")).toBe("/login");
    expect(loginHref("/")).toBe("/login");
    expect(loginHref(null)).toBe("/login");
    expect(signInHrefFor("/codes")).toBe("/api/auth/login?next=%2Fcodes");
    expect(signInHrefFor("https://evil.example")).toBe("/api/auth/login");
  });
});

const CONFIG = { guildId: "200000000000000001", vaultChannelIds: ["300000000000000001", "300000000000000002"], manifestChannelId: "300000000000000009" };
const noop = () => {};
const view = (state: Parameters<typeof CodesView>[0]["state"], code = "DISCVAULT:eyJ") =>
  renderToStaticMarkup(<CodesView state={state} code={code} onCodeChange={noop} onCheck={noop} onRetry={noop} />);
const amp = (s: string) => s.replaceAll("&", "&amp;");

describe("old share codes (/codes)", () => {
  it("Import goes to Setup with the code's ids filled in", () => {
    const href = importHref(CONFIG);
    const q = new URL(href, "https://x.example");
    expect(q.pathname).toBe("/setup");
    expect(q.searchParams.get("guildId")).toBe(CONFIG.guildId);
    expect(q.searchParams.get("vaultChannelIds")).toBe("300000000000000001,300000000000000002");
    expect(q.searchParams.get("manifestChannelId")).toBe(CONFIG.manifestChannelId);
  });

  it("finds your drive in the code's server, yours before a shared one", () => {
    const drives = [
      { id: "sp_other", name: "Other", guildId: "999" },
      { id: "sp_shared", name: "Shared", guildId: CONFIG.guildId, role: "member" },
      { id: "sp_mine", name: "Mine", guildId: CONFIG.guildId, role: "owner" },
    ];
    expect(driveForGuild(drives, CONFIG.guildId)?.id).toBe("sp_mine");
    expect(driveForGuild(drives.slice(0, 2), CONFIG.guildId)?.id).toBe("sp_shared");
    expect(driveForGuild(drives.slice(0, 1), CONFIG.guildId)).toBeNull();
  });

  it("a code for one of your drives: Open it, or import it", () => {
    const html = view({ kind: "found", config: CONFIG, signedIn: true, drive: { id: "sp_mine", name: "Sayan's vault" }, drivesFailed: false });
    expect(html).toContain("What the code holds");
    expect(html).toContain(CONFIG.guildId);
    expect(html).toContain("2 channels");
    expect(html).toContain('href="/drive/sp_mine"');
    expect(html).toContain("Open Sayan&#x27;s vault");
    expect(html).toContain(`href="${amp(importHref(CONFIG))}"`);
  });

  it("no drive there: Import with your bot, with the ids filled in", () => {
    const html = view({ kind: "found", config: CONFIG, signedIn: true, drive: null, drivesFailed: false });
    expect(html).toContain("None of your drives is in this Discord server yet");
    expect(html).toContain(`href="${amp(importHref(CONFIG))}"`);
    expect(html).toContain("Import with your bot");
    expect(html).not.toContain('href="/drive/');
  });

  it("signed out: sign in and come back to /codes", () => {
    const html = view({ kind: "found", config: CONFIG, signedIn: false, drive: null, drivesFailed: false });
    expect(html).toContain('href="/api/auth/login?next=%2Fcodes"');
    expect(html).not.toContain("Import with your bot");
  });

  it("an invalid code shows the server's words and what to do next", () => {
    const html = view({ kind: "invalid", message: "Invalid invite code — must start with DISCVAULT:" }, "hello");
    expect(html).toContain("Invalid invite code — must start with DISCVAULT:");
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("Copy the whole code again");
    expect(html).not.toContain("What the code holds");
  });

  it("the server not answering, or the drives not loading, offers Try again", () => {
    expect(view({ kind: "unreachable" })).toContain("Try again");
    const html = view({ kind: "found", config: CONFIG, signedIn: true, drive: null, drivesFailed: true });
    expect(html).toContain("Your drives didn&#x27;t load");
    expect(html).toContain("Try again");
    expect(html).toContain("Import with your bot");
  });

  it("explains old codes and points to invite links", () => {
    const html = view({ kind: "idle" }, "");
    expect(html).toContain("DISCVAULT:");
    expect(html).toContain("/join/");
    expect(html).toContain("Check the code");
  });
});
