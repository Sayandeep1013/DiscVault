import { describe, expect, it } from "vitest";
import { mergeAccounts } from "../src/accounts";
import { FakeBackend } from "../src/fake/FakeBackend";
import { FIXTURE_NOW, seriesFixture } from "../src/fake/fixture";
import type { Drive, SignedInAccount } from "../src/types";
import { runAccountsContract } from "./accounts-contract";

runAccountsContract("FakeBackend (Sayan and Priya)", async () => new FakeBackend({ fixture: seriesFixture(), now: FIXTURE_NOW, signedIn: "all" }));

describe("FakeBackend with one account", () => {
  it("holds one account and refuses the multi-account calls", async () => {
    const b = new FakeBackend({ now: FIXTURE_NOW });
    expect(b.capabilities.multiAccount).toBe(false);
    expect((await b.accounts()).map((a) => a.name)).toEqual(["Sayan"]);
    await expect(b.addAccount()).rejects.toThrow(/one account/i);
  });

  it("with multiAccount on, Add another account signs Priya in", async () => {
    const b = new FakeBackend({ now: FIXTURE_NOW, capabilities: { multiAccount: true } });
    expect((await b.addAccount())?.name).toBe("Priya");
    expect(await b.addAccount()).toBeNull();
  });

  it("signed out: no accounts", async () => {
    const b = new FakeBackend({ now: FIXTURE_NOW, signedIn: "all" });
    await b.signOut();
    expect(await b.accounts()).toEqual([]);
    expect(await b.me()).toBeNull();
  });
});

describe("mergeAccounts", () => {
  const acct = (id: string, name: string, active = false): SignedInAccount => ({ id, name, avatarUrl: null, hasVault: true, hasDrives: true, uploadLimitBytes: null, active });
  const drive = (id: string, role: "owner" | "member", canUpload = false): Drive => ({ id, name: id, role, canUpload, uploadLimitBytes: null, memberCount: 2, fileCount: 0, totalBytes: 0, guildId: null });

  it("lists a shared drive once, through the account with the most rights", () => {
    const r = mergeAccounts([
      { account: acct("a", "A", true), drives: [drive("d1", "member"), drive("other", "owner")], recent: [], starred: [] },
      { account: acct("b", "B"), drives: [drive("d1", "member", true), drive("other", "owner")], recent: [], starred: [] },
    ]);
    expect(r.drives.filter((d) => d.id === "d1")).toEqual([expect.objectContaining({ account: "b", viaAccounts: ["a", "b"], canUpload: true })]);
    // Each account's "Other files" stays its own.
    expect(r.drives.filter((d) => d.id === "other").map((d) => d.account)).toEqual(["a", "b"]);
  });
});
