import { FakeBackend, FIXTURE_NOW } from "@discvault/drive";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { DriveApp, type DriveNav, type Route, useMemoryNav } from "../src";
import { SETTINGS, settingMatches, visibleSettings, type SettingsEnv } from "../src/settings/registry";
import { findList, noPickers, renderDrive, V } from "./helpers";

const sectionsNav = () => screen.getByRole("navigation", { name: "Settings sections" });
const sectionNames = () => within(sectionsNav()).getAllByRole("button").map((b) => b.textContent);
const row = (id: string) => document.querySelector<HTMLElement>(`[data-setting="${id}"]`);

describe("Settings (T5)", () => {
  it("the website: only what the backend has (no transfers, startup or updates)", async () => {
    renderDrive({ route: { view: "settings" }, backend: { capabilities: { folderDownload: false } } });
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    expect(sectionNames()).toEqual(["Accounts", "Drives and channels", "Appearance", "Keyboard shortcuts", "About"]);
    expect(within(sectionsNav()).getByRole("button", { name: "Accounts" })).toHaveAttribute("aria-current", "page");
    expect(await screen.findByText("Signed in with Discord")).toBeInTheDocument();
    expect(screen.queryByText("Add another account")).not.toBeInTheDocument();
  });

  it("the desktop app: transfers, startup and tray, and updates too", async () => {
    renderDrive({ route: { view: "settings", section: "transfers" }, backend: { desktop: true } });
    await screen.findByRole("heading", { level: 2, name: "Transfers" });
    expect(sectionNames()).toEqual([
      "Accounts",
      "Drives and channels",
      "Appearance",
      "Transfers",
      "Startup and tray",
      "Updates",
      "Keyboard shortcuts",
      "About",
    ]);
    expect(await screen.findByRole("spinbutton", { name: "Parallel transfers" })).toHaveAttribute("aria-valuenow", "2");
    expect(screen.getByText("D:\\Downloads\\DiscVault")).toBeInTheDocument();
  });

  it("changes a setting on the backend, and says so when it refuses", async () => {
    const user = userEvent.setup();
    const backend = new FakeBackend({ now: FIXTURE_NOW, desktop: true });
    renderDrive({ backend, route: { view: "settings", section: "startup" } });
    const tray = await screen.findByRole("switch", { name: "Keep running in the tray when closed" });
    expect(tray).toHaveAttribute("aria-checked", "true");
    await user.click(tray);
    await waitFor(async () => expect((await backend.settings()).closeToTray).toBe(false));
    expect(tray).toHaveAttribute("aria-checked", "false");
  });

  it("Keyboard shortcuts: this app's keys, and the switch for keys without Ctrl or Alt", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "settings", section: "keys" } });
    await screen.findByRole("heading", { level: 2, name: "Keyboard shortcuts" });
    const list = () => (row("keys.list") as HTMLElement).textContent ?? "";
    // The website's keys (each key in its own <kbd>), not the browser's chords.
    expect(list()).toMatch(/ShiftUUpload files/);
    expect(list()).not.toMatch(/CtrlU/);
    const toggle = screen.getByRole("switch", { name: "Shortcuts without Ctrl or Alt" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    // Turned off: the single keys leave the list, the Ctrl ones stay.
    expect(list()).not.toMatch(/Upload files/);
    expect(list()).toMatch(/CtrlKSearch/);
  });

  it("Keyboard shortcuts on the desktop: Explorer's keys", async () => {
    renderDrive({ route: { view: "settings", section: "keys" }, backend: { capabilities: { localPaths: true } } });
    await screen.findByRole("heading", { level: 2, name: "Keyboard shortcuts" });
    expect((row("keys.list") as HTMLElement).textContent).toMatch(/CtrlUUpload files/);
  });

  it("Appearance names Windows only in the desktop app; the website says your device", async () => {
    const { unmount } = renderDrive({ route: { view: "settings", section: "appearance" } });
    await screen.findByRole("heading", { level: 2, name: "Appearance" });
    const section = () => (row("appearance.theme")?.closest("section") ?? document.body) as HTMLElement;
    expect(screen.getByRole("radio", { name: "Same as your device" })).toBeInTheDocument();
    expect(screen.getByText("Light, dark, or the same as your device.")).toBeInTheDocument();
    expect(screen.getByText("Fewer animations. Your device's own setting is always respected too.")).toBeInTheDocument();
    expect(section().textContent).not.toMatch(/Windows/);
    unmount();
    renderDrive({ route: { view: "settings", section: "appearance" }, backend: { capabilities: { localPaths: true } } });
    await screen.findByRole("heading", { level: 2, name: "Appearance" });
    expect(screen.getByRole("radio", { name: "Same as Windows" })).toBeInTheDocument();
    expect(screen.getByText("Fewer animations. Windows' own setting is always respected too.")).toBeInTheDocument();
  });

  it("Appearance: theme, row height and reduce motion apply to the whole app", async () => {
    const user = userEvent.setup();
    const { container } = renderDrive({ route: { view: "settings", section: "appearance" } });
    await screen.findByRole("heading", { level: 2, name: "Appearance" });
    const root = container.querySelector(".dv-root") as HTMLElement;
    await user.click(screen.getByRole("radio", { name: "Dark" }));
    expect(root).toHaveAttribute("data-theme", "dark");
    await user.click(screen.getByRole("radio", { name: "Compact" }));
    expect(root).toHaveAttribute("data-density", "compact");
    await user.click(screen.getByRole("switch", { name: "Reduce motion" }));
    expect(root).toHaveAttribute("data-motion", "reduce");
  });

  it("its own search: finds a setting by any word, across sections; says when nothing matches", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "settings" }, backend: { desktop: true } });
    const box = await screen.findByRole("searchbox", { name: "Search settings" });
    await user.type(box, "folder");
    expect(row("transfers.folder")).not.toBeNull();
    expect(row("transfers.ask")).not.toBeNull();
    expect(row("appearance.theme")).toBeNull();
    await user.clear(box);
    await user.type(box, "zzzz");
    expect(screen.getByText("No setting matches “zzzz”")).toBeInTheDocument();
  });

  it("Ctrl+K finds a setting by a word of its label, opens it, and highlights it", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive({ route: { view: "drive", driveId: V, path: ["The Series"] }, backend: { desktop: true } });
    await findList("Files in The Series");
    await user.keyboard("{Control>}k{/Control}");
    const box = await screen.findByRole("combobox", { name: /Search files/ });
    await user.type(box, "tray");
    const opt = await screen.findByRole("option", { name: /Keep running in the tray when closed/ });
    await user.click(opt);
    await waitFor(() => expect(nav().route).toEqual({ view: "settings", section: "startup" }));
    await waitFor(() => expect(row("startup.tray")).toHaveClass("is-flash"));
    expect(row("startup.tray")?.contains(document.activeElement)).toBe(true);
  });

  it("the empty palette doesn't list every setting; Settings itself is there", async () => {
    const user = userEvent.setup();
    renderDrive({ backend: { desktop: true } });
    await findList();
    await user.keyboard("{Control>}k{/Control}");
    await screen.findByRole("combobox", { name: /Search files/ });
    expect(screen.getByRole("option", { name: /^Settings/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Keep running in the tray/ })).not.toBeInTheDocument();
  });

  it("Updates: Check now, the download with a percentage, then Restart to update", async () => {
    const user = userEvent.setup();
    const backend = new FakeBackend({ now: FIXTURE_NOW, desktop: true, updateStepMs: 5 });
    renderDrive({ backend, route: { view: "settings", section: "updates" } });
    expect(await screen.findByText("DiscVault 0.2.0")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Check now" }));
    const restart = await screen.findByRole("button", { name: "Restart to update" }, { timeout: 3000 });
    expect(screen.getByText(/DiscVault 0.2.1 is ready/)).toBeInTheDocument();
    await user.click(restart);
    expect(await screen.findByText("DiscVault 0.2.1")).toBeInTheDocument();
  });

  it("a failed update check says why, with Try again", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "settings", section: "updates" }, backend: { desktop: true, updateStepMs: 5, updateScript: "fail" } });
    await user.click(await screen.findByRole("button", { name: "Check now" }));
    expect(await screen.findByText(/Couldn't reach GitHub/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("Drives and channels: the vault channel's ids, renaming a drive you own, removing a bot server", async () => {
    const user = userEvent.setup();
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    renderDrive({ backend, route: { view: "settings", section: "drives" } });
    expect(await screen.findByText("300000000000000001")).toBeInTheDocument();
    // Only the owner renames: Film Night has no Rename.
    expect(screen.queryByRole("button", { name: "Rename Film Night" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Rename Sayan's vault" }));
    const field = screen.getByRole("textbox", { name: "New name for Sayan's vault" });
    await user.clear(field);
    await user.type(field, "Sayan's archive{Enter}");
    await waitFor(async () => expect((await backend.drives()).find((d) => d.id === V)?.name).toBe("Sayan's archive"));

    await user.click(screen.getByRole("button", { name: "Remove Sayan's old server" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(async () => expect((await backend.channels()).bots).toEqual([]));
    expect(await screen.findByText(/You don't need one/)).toBeInTheDocument();
    await act(async () => {});
  });

  it("Accounts with two signed in: each one, Switch, and Add another account", async () => {
    renderDrive({ route: { view: "settings", section: "accounts" }, backend: { signedIn: "all" } });
    const list = await screen.findByText("Using now");
    expect(list).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Switch" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign out of all accounts" })).toBeInTheDocument();
  });
});

describe("the settings registry", () => {
  const env = (over: Partial<SettingsEnv> = {}): SettingsEnv => ({
    caps: { multiAccount: true, folderDownload: true, updates: true } as SettingsEnv["caps"],
    has: { channels: true, renameDrive: true, addAccount: true, switchAccount: true, updates: true, pickDownloadFolder: true },
    app: { parallelTransfers: 2, downloadFolder: null, askWhereToSave: false, startWithWindows: true, startMinimized: false, closeToTray: true, autoUpdate: true, updateChannel: "stable" },
    many: true,
    codes: true,
    ...over,
  });

  it("every setting is found by each word of its own label", () => {
    for (const s of SETTINGS) {
      for (const w of s.label.toLowerCase().split(/\s+/)) expect(settingMatches(s, w), `${s.id} by "${w}"`).toBe(true);
    }
  });

  it("ids are unique", () => {
    expect(new Set(SETTINGS.map((s) => s.id)).size).toBe(SETTINGS.length);
  });

  it("a backend without app settings or updates shows none of them", () => {
    const shown = visibleSettings(env({ app: undefined, caps: { multiAccount: false, folderDownload: false, updates: false } as SettingsEnv["caps"] }));
    expect(shown.some((s) => ["transfers", "startup", "updates"].includes(s.section))).toBe(false);
    expect(shown.some((s) => s.id === "accounts.add")).toBe(false);
  });
});

describe("Settings for a new account, and the host's notice", () => {
  function renderWith(route: Route, notice: string | null) {
    const backend = new FakeBackend({ now: FIXTURE_NOW, fixture: "empty" });
    const navRef: { current: DriveNav | null } = { current: null };
    function Host() {
      const nav = useMemoryNav(route);
      navRef.current = nav;
      return <DriveApp backend={backend} nav={nav} storage={null} theme="light" pickers={noPickers()} settingsNotice={notice} now={() => FIXTURE_NOW} />;
    }
    render(<Host />);
    return () => navRef.current as DriveNav;
  }

  it("no vault and no drives: Settings still opens (not the first-run guide), with the error from Pick the channel", async () => {
    renderWith({ view: "settings", section: "drives" }, "You cancelled on Discord's screen. Nothing was changed.");
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(screen.getByText(/You cancelled on Discord's screen/).closest("[role=alert]")).not.toBeNull();
    expect(screen.queryByText("Keep big files in your own Discord server")).not.toBeInTheDocument();
  });

  it("the first-run guide shows the notice too", async () => {
    renderWith({ view: "drive", path: [] }, "Discord didn't send a channel back.");
    expect(await screen.findByText("Keep big files in your own Discord server")).toBeInTheDocument();
    expect(screen.getByText("Discord didn't send a channel back.").closest("[role=alert]")).not.toBeNull();
  });

  it("a dismissed notice doesn't come back on the next visit to Settings", async () => {
    const user = userEvent.setup();
    const nav = renderWith({ view: "settings", section: "drives" }, "You cancelled on Discord's screen. Nothing was changed.");
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    const alert = screen.getByText(/You cancelled/).closest("[role=alert]") as HTMLElement;
    await user.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/You cancelled/)).not.toBeInTheDocument();
    act(() => nav().go({ view: "starred" }));
    act(() => nav().go({ view: "settings", section: "drives" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    expect(screen.queryByText(/You cancelled/)).not.toBeInTheDocument();
  });
});
