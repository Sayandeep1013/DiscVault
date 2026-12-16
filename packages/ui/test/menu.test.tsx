import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ContextMenu, type MenuEntry, MenuButton } from "../src";

const items = (onRename = vi.fn()): MenuEntry[] => [
  { id: "open", label: "Open", icon: "external" },
  { id: "rename", label: "Rename", icon: "rename", keys: "F2", onSelect: onRename },
  { id: "link", label: "Copy link", icon: "link", keys: "Ctrl+L" },
  { type: "separator" },
  { id: "delete", label: "Delete", icon: "trash", keys: "Del", danger: true, disabled: true, why: "Only Rohit Das can delete this" },
];

describe("MenuButton", () => {
  it("opens from the keyboard on the first item, moves with arrows and wraps", async () => {
    const user = userEvent.setup();
    render(<MenuButton label="New" items={items()} />);
    const trigger = screen.getByRole("button", { name: "New" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    trigger.focus();
    await user.keyboard("{ArrowDown}");
    const menu = screen.getByRole("menu");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(within(menu).getByRole("menuitem", { name: /Open/ })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(within(menu).getByRole("menuitem", { name: /Rename/ })).toHaveFocus();
    await user.keyboard("{End}");
    expect(within(menu).getByRole("menuitem", { name: /Delete/ })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(within(menu).getByRole("menuitem", { name: /Open/ })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(within(menu).getByRole("menuitem", { name: /Delete/ })).toHaveFocus();
  });

  it("ArrowUp opens on the last item", async () => {
    const user = userEvent.setup();
    render(<MenuButton label="New" items={items()} />);
    screen.getByRole("button", { name: "New" }).focus();
    await user.keyboard("{ArrowUp}");
    expect(screen.getByRole("menuitem", { name: /Delete/ })).toHaveFocus();
  });

  it("shows key hints and says why an item is disabled", async () => {
    const user = userEvent.setup();
    render(<MenuButton label="New" items={items()} />);
    await user.click(screen.getByRole("button", { name: "New" }));
    const rename = screen.getByRole("menuitem", { name: /Rename/ });
    expect(rename).toHaveAttribute("aria-keyshortcuts", "F2");
    expect(within(rename).getByText("F2").tagName).toBe("KBD");
    const del = screen.getByRole("menuitem", { name: /Delete/ });
    expect(del).toHaveAttribute("aria-disabled", "true");
    expect(del).toHaveTextContent("Only Rohit Das can delete this");
  });

  it("Enter selects; the menu closes and focus returns to the button", async () => {
    const user = userEvent.setup();
    const onRename = vi.fn();
    const onAction = vi.fn();
    render(<MenuButton label="New" items={items(onRename)} onAction={onAction} />);
    const trigger = screen.getByRole("button", { name: "New" });
    trigger.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onRename).toHaveBeenCalledOnce();
    expect(onAction).toHaveBeenCalledWith("rename");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("a disabled item does nothing", async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<MenuButton label="New" items={items()} onAction={onAction} />);
    await user.click(screen.getByRole("button", { name: "New" }));
    await user.click(screen.getByRole("menuitem", { name: /Delete/ }));
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("Escape closes and returns focus; typing a letter jumps", async () => {
    const user = userEvent.setup();
    render(<MenuButton label="New" items={items()} />);
    const trigger = screen.getByRole("button", { name: "New" });
    trigger.focus();
    await user.keyboard("{ArrowDown}");
    await user.keyboard("c");
    expect(screen.getByRole("menuitem", { name: /Copy link/ })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("clicking outside closes it", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <MenuButton label="New" items={items()} />
        <p>elsewhere</p>
      </div>
    );
    await user.click(screen.getByRole("button", { name: "New" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await user.click(screen.getByText("elsewhere"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("MenuButton placement", () => {
  it("an icon button keeps its element when opened, and the menu opens under it (not at the corner)", async () => {
    const user = userEvent.setup();
    render(<MenuButton label="Theme" icon="sun" iconOnly items={items()} />);
    const trigger = screen.getByRole("button", { name: "Theme" });
    trigger.getBoundingClientRect = () => ({ left: 700, top: 12, width: 32, height: 32, right: 732, bottom: 44, x: 700, y: 12, toJSON: () => ({}) });
    await user.click(trigger);
    // Same element: unwrapping the tooltip used to mount a new <button>, and the menu measured the old one.
    expect(screen.getByRole("button", { name: "Theme" })).toBe(trigger);
    const menu = screen.getByRole("menu");
    const panel = menu.closest("[style]") as HTMLElement;
    expect(panel.style.top).toBe("50px");
    expect(panel.style.left).toBe("700px");
  });
});

describe("ContextMenu", () => {
  it("opens on right-click and on Shift+F10, and gives focus back", async () => {
    const user = userEvent.setup();
    render(
      <ContextMenu items={items()}>
        <button type="button">Act 1.mp4</button>
      </ContextMenu>
    );
    const target = screen.getByRole("button", { name: "Act 1.mp4" });
    await user.pointer({ keys: "[MouseRight]", target });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    target.focus();
    await user.keyboard("{Shift>}{F10}{/Shift}");
    expect(screen.getByRole("menuitem", { name: /Open/ })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(target).toHaveFocus();
  });
});
