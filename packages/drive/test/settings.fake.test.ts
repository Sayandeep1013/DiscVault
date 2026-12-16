import { describe, expect, it } from "vitest";
import { DESKTOP_SETTINGS, FakeBackend } from "../src/fake/FakeBackend";
import { FIXTURE_NOW } from "../src/fake/fixture";
import type { UpdateStatus } from "../src/types";

describe("FakeBackend settings (T5)", () => {
  it("the website has no app settings and no updates", async () => {
    const b = new FakeBackend({ now: FIXTURE_NOW });
    expect(await b.settings()).toEqual({});
    expect(b.capabilities.updates).toBe(false);
    await expect(b.setSettings({ parallelTransfers: 3 })).rejects.toThrow(/no setting/);
  });

  it("the desktop app has every setting, and keeps changes", async () => {
    const b = new FakeBackend({ now: FIXTURE_NOW, desktop: true });
    expect(await b.settings()).toEqual(DESKTOP_SETTINGS);
    expect((await b.setSettings({ parallelTransfers: 4, closeToTray: false })).parallelTransfers).toBe(4);
    expect((await b.settings()).closeToTray).toBe(false);
    await expect(b.setSettings({ parallelTransfers: 9 })).rejects.toThrow(/Between 1 and 6/);
    expect(await b.pickDownloadFolder()).toMatch(/^D:\\/);
  });

  it("Check now: checking, then the download with a percentage, then ready to restart", async () => {
    const b = new FakeBackend({ now: FIXTURE_NOW, desktop: true, updateStepMs: 1 });
    const seen: UpdateStatus[] = [];
    b.subscribe((e) => e.type === "update" && seen.push(e.status));
    expect((await b.checkForUpdates()).state).toBe("checking");
    await new Promise((r) => setTimeout(r, 40));
    expect(seen.map((s) => s.state)).toContain("downloading");
    expect(seen.at(-1)).toMatchObject({ state: "ready", latest: "0.2.1", progress: 1 });
    await b.installUpdate();
    expect(await b.updates()).toMatchObject({ version: "0.2.1", state: "up-to-date" });
  });

  it("a failed check says why, and can be tried again", async () => {
    const b = new FakeBackend({ now: FIXTURE_NOW, desktop: true, updateStepMs: 1, updateScript: "fail" });
    await b.checkForUpdates();
    await new Promise((r) => setTimeout(r, 10));
    expect(await b.updates()).toMatchObject({ state: "failed", error: expect.stringMatching(/Try again/) });
    expect((await b.checkForUpdates()).state).toBe("checking");
  });
});
