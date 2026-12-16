/**
 * The suite every backend with several accounts must pass (capabilities.multiAccount, T4), over the
 * series data with Sayan and Priya signed in together. Priya owns Family photos and uploads to
 * Sayan's vault; only Sayan is in Film Night.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { DriveBackend } from "../src/backend";
import { DRIVE_IDS, FIXTURE_USERS } from "../src/fake/fixture";
import { DriveError, type DriveEvent } from "../src/types";

const { sayan, priya } = FIXTURE_USERS;
const V = DRIVE_IDS.vault;
const F = DRIVE_IDS.film;
const P = DRIVE_IDS.family;

export function runAccountsContract(name: string, make: () => Promise<DriveBackend>): void {
  describe(`DriveBackend accounts contract: ${name}`, () => {
    let b: DriveBackend;
    let events: DriveEvent[];
    beforeEach(async () => {
      b = await make();
      events = [];
      b.subscribe((e) => events.push(e));
    });
    const req = <T>(fn: T | undefined): T => {
      expect(fn).toBeTypeOf("function");
      return fn as T;
    };

    it("says it holds several accounts, and has every account method", () => {
      expect(b.capabilities.multiAccount).toBe(true);
      for (const m of ["addAccount", "switchAccount", "signOutAccount", "allAccounts"] as const) expect(b[m], m).toBeTypeOf("function");
    });

    it("lists both accounts in sign-in order, Sayan active", async () => {
      const list = (await b.accounts?.()) ?? [];
      expect(list.map((a) => [a.name, a.active])).toEqual([
        ["Sayan", true],
        ["Priya", false],
      ]);
      expect((await b.me())?.id).toBe(sayan.id);
    });

    it("switches: lists, roles and rights become the other account's", async () => {
      await req(b.switchAccount).call(b, priya.id);
      expect(events).toContainEqual({ type: "account", accountId: priya.id });
      expect((await b.me())?.name).toBe("Priya");
      expect(((await b.accounts?.()) ?? []).find((a) => a.active)?.id).toBe(priya.id);
      const drives = new Map((await b.drives()).map((d) => [d.id, d]));
      expect(drives.has(F)).toBe(false);
      expect(drives.get(P)).toMatchObject({ role: "owner" });
      expect(drives.get(V)).toMatchObject({ role: "member", canUpload: true });
      // Sayan's own file in his vault: Priya can download it, not change it.
      const acts = await b.list({ view: "folder", driveId: V, folderId: "fo_b1s1" });
      expect(acts.files.every((f) => !f.canEdit)).toBe(true);
      const r = await b.trash([{ kind: "file", id: "vv_b1s1a1" }]);
      expect(r.done).toBe(0);
      expect(r.refused).toHaveLength(1);
    });

    it("keeps Starred and Recent per account", async () => {
      const sayanStars = await b.list({ view: "starred" });
      expect(sayanStars.files.map((f) => f.id)).toContain("vv_wedding0");
      await req(b.switchAccount).call(b, priya.id);
      const stars = await b.list({ view: "starred" });
      expect(stars.files.map((f) => f.id)).toEqual(["vv_fam0001"]);
      expect(stars.folders.map((f) => f.id)).toEqual(["fo_photos"]);
      const recent = await b.list({ view: "recent" });
      expect(recent.files.map((f) => f.id)).toEqual(["vv_fam0003", "vv_phgoa00p2", "vv_b1s1a1"]);
      await b.star([{ kind: "file", id: "vv_fam0002" }], true);
      await req(b.switchAccount).call(b, sayan.id);
      expect((await b.list({ view: "starred" })).files.map((f) => f.id)).not.toContain("vv_fam0002");
    });

    it("lists All accounts: each drive and item once, tagged with its account and every account that sees it", async () => {
      const all = await req(b.allAccounts).call(b);
      expect(all.accounts.map((a) => a.name)).toEqual(["Sayan", "Priya"]);
      const drives = new Map(all.drives.map((d) => [d.id, d]));
      expect(all.drives.filter((d) => d.id === V)).toHaveLength(1);
      expect(drives.get(V)).toMatchObject({ account: sayan.id, viaAccounts: [sayan.id, priya.id], role: "owner" });
      expect(drives.get(P)).toMatchObject({ account: priya.id, viaAccounts: [sayan.id, priya.id], role: "owner" });
      expect(drives.get(F)).toMatchObject({ account: sayan.id, viaAccounts: [sayan.id] });
      // Recent: newest first; the act both opened is listed once, with Sayan's later opening.
      const opened = all.recent.map((f) => f.openedAt ?? "");
      expect([...opened].sort().reverse()).toEqual(opened);
      const act = all.recent.filter((f) => f.id === "vv_b1s1a1");
      expect(act).toHaveLength(1);
      expect(act[0]).toMatchObject({ account: sayan.id, viaAccounts: [sayan.id, priya.id] });
      expect(all.recent.find((f) => f.id === "vv_fam0003")?.account).toBe(priya.id);
      const starred = new Map(all.starred.map((i) => [`${i.kind}:${i.id}`, i]));
      expect(starred.get("file:vv_fam0001")?.account).toBe(priya.id);
      expect(starred.get("file:vv_wedding0")?.account).toBe(sayan.id);
      // Listing everything doesn't change who is active.
      expect((await b.me())?.id).toBe(sayan.id);
    });

    it("signs out one account; the other stays signed in and becomes active", async () => {
      await req(b.signOutAccount).call(b, sayan.id);
      expect(events).toContainEqual({ type: "account", accountId: priya.id });
      expect(((await b.accounts?.()) ?? []).map((a) => [a.name, a.active])).toEqual([["Priya", true]]);
      expect((await b.me())?.id).toBe(priya.id);
      await expect(req(b.switchAccount).call(b, sayan.id)).rejects.toBeInstanceOf(DriveError);
    });

    it("adds an account back, and makes it active", async () => {
      await req(b.signOutAccount).call(b, priya.id);
      expect(((await b.accounts?.()) ?? []).map((a) => a.name)).toEqual(["Sayan"]);
      const added = await req(b.addAccount).call(b);
      expect(added?.id).toBe(priya.id);
      expect(((await b.accounts?.()) ?? []).map((a) => [a.name, a.active])).toEqual([
        ["Sayan", false],
        ["Priya", true],
      ]);
    });
  });
}
