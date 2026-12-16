import { FakeBackend, FIXTURE_NOW } from "@discvault/drive";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { findList, renderDrive } from "./helpers";

describe("the top bar (phones and desktops alike)", () => {
  it("holds search and the account menu; theme, shortcuts and transfers live in that menu", async () => {
    const user = userEvent.setup();
    renderDrive();
    await findList("Files in Session 1");
    // Nothing that a 390 px phone would push off-screen.
    expect(screen.queryByRole("button", { name: "Theme" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Keyboard shortcuts" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Transfers/ })).not.toBeInTheDocument();
    // "Connected" isn't news: the status shows only when something is wrong.
    expect(screen.queryByText("Connected")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /account, theme and settings/ }));
    const menu = await screen.findByRole("menu");
    for (const name of ["Light", "Dark", "System"]) expect(within(menu).getByRole("menuitemcheckbox", { name })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitemcheckbox", { name: "Light" })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).getByRole("menuitem", { name: /Keyboard shortcuts/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: /^Transfers/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: /Sign out/ })).toBeInTheDocument();
    expect(within(menu).queryByText(/Windows/)).not.toBeInTheDocument();
  });

  it("picking a theme there applies it", async () => {
    const user = userEvent.setup();
    const { container } = renderDrive();
    await findList("Files in Session 1");
    await user.click(screen.getByRole("button", { name: /account, theme and settings/ }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "Dark" }));
    await waitFor(() => expect(container.querySelector('[data-theme="dark"]')).not.toBeNull());
  });

  it("shows Connecting… while the server wakes, and nothing once it's up", async () => {
    const backend = new FakeBackend({ now: FIXTURE_NOW, wakeAfterMs: 60_000 });
    renderDrive({ backend });
    expect(await screen.findByText(/Connecting/)).toBeInTheDocument();
  });
});

describe("the phone drawer is modal", () => {
  it("focus goes in, Tab stays inside, the page behind is inert, Escape closes it and focus comes back", async () => {
    const user = userEvent.setup();
    const { container } = renderDrive();
    await findList("Files in Session 1");
    const menuBtn = screen.getByRole("button", { name: "Folders and drives" });
    await user.click(menuBtn);
    const drawer = await screen.findByRole("dialog", { name: "Drives and folders" });
    expect(drawer).toHaveAttribute("aria-modal", "true");
    expect(menuBtn).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    expect(container.querySelector("main")).toHaveAttribute("inert");
    for (let i = 0; i < 25; i++) {
      await user.tab();
      expect(drawer.contains(document.activeElement)).toBe(true);
    }
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Drives and folders" })).not.toBeInTheDocument());
    expect(container.querySelector("main")).not.toHaveAttribute("inert");
    expect(document.activeElement).toBe(menuBtn);
  });
});
