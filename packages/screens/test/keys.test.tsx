import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { DESKTOP_KEYS, isSingleKey, WEB_KEYS } from "../src/app/keys";
import { findList, renderDrive, V } from "./helpers";

const BROWSER_KEYS = ["Ctrl+Shift+N", "Ctrl+U", "Ctrl+J", "Ctrl+L", "Alt+D", "Ctrl+I", "Ctrl+Shift+U"];

describe("the website's shortcuts leave the browser's alone", () => {
  it("none of the browser's own chords is in the web key map; the desktop keeps Explorer's", () => {
    for (const k of Object.values(WEB_KEYS)) expect(BROWSER_KEYS).not.toContain(k);
    expect(DESKTOP_KEYS.newFolder).toBe("Ctrl+Shift+N");
    expect(isSingleKey("Shift+F")).toBe(true);
    expect(isSingleKey("Ctrl+K")).toBe(false);
  });

  it("Ctrl+Shift+N and Ctrl+U do nothing on the website; Shift+F makes a folder", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "drive", driveId: V, path: ["The Series"] } });
    await findList("Files in The Series");
    await user.keyboard("{Control>}{Shift>}N{/Shift}{/Control}");
    await user.keyboard("{Control>}u{/Control}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.keyboard("{Shift>}F{/Shift}");
    expect(await screen.findByRole("dialog", { name: "New folder" })).toBeInTheDocument();
  });

  it("menus show the web keys", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "drive", driveId: V, path: ["The Series"] } });
    await findList("Files in The Series");
    await user.click(within(screen.getByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "New" }));
    const menu = await screen.findByRole("menu");
    // Each key in its own <kbd>: "Shift" "F".
    expect(within(menu).getByRole("menuitem", { name: /New folder/ }).textContent).toMatch(/ShiftF$/);
    expect(menu.textContent).not.toMatch(/Ctrl/);
  });

  it("I shows Details while the list has focus; / opens search", async () => {
    const user = userEvent.setup();
    renderDrive();
    const grid = await findList("Files in Session 1");
    await user.click(within(grid).getByText("Act 2.mp4"));
    await user.keyboard("i");
    expect(await screen.findByRole("complementary", { name: "Details" })).toBeInTheDocument();
    await user.keyboard("/");
    expect(await screen.findByRole("combobox", { name: /Search files, folders/ })).toBeInTheDocument();
  });

  it("keys without Ctrl or Alt can be turned off, and then they do nothing", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "drive", driveId: V, path: ["The Series"] } });
    await findList("Files in The Series");
    await user.keyboard("{Control>}/{/Control}");
    const dialog = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    const toggle = within(dialog).getByRole("switch", { name: "Shortcuts without Ctrl or Alt" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.keyboard("{Shift>}F{/Shift}");
    await user.keyboard("/");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("the status line stops offering a key once single keys are turned off", async () => {
    const user = userEvent.setup();
    const { container } = renderDrive({ route: { view: "drive", driveId: V, path: ["The Series"] } });
    await findList("Files in The Series");
    const line = container.querySelector(".dv-app__statusline") as HTMLElement;
    expect(line.textContent).toMatch(/Shift\+U upload/);
    await user.keyboard("{Control>}/{/Control}");
    const dialog = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    await user.click(within(dialog).getByRole("switch", { name: "Shortcuts without Ctrl or Alt" }));
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(line.textContent).not.toMatch(/upload/);
    expect(line.textContent).toMatch(/Ctrl\+K search/);
  });

  it("the status line is readable and only offers keys that work here", async () => {
    const { container, nav } = renderDrive({ route: { view: "drive", driveId: V, path: [] } });
    await findList(/^Files in /);
    const line = container.querySelector(".dv-app__statusline") as HTMLElement;
    expect(line).not.toHaveAttribute("aria-hidden");
    expect(line.textContent).toMatch(/Shift\+U upload/);
    expect(line.textContent).toMatch(/F4 type a location/);
    expect(line.textContent).not.toMatch(/Ctrl\+U|Alt\+D/);
    act(() => nav().go({ view: "trash" }));
    await findList(/Trash/);
    await waitFor(() => expect(line.textContent).not.toMatch(/upload|type a location/));
  });
});
