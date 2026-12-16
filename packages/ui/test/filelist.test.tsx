import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { FileGrid, type FileItem, FileList, type MenuEntry } from "../src";
import { acts, many } from "./fixtures";

const selectedNames = () =>
  screen
    .getAllByRole("row")
    .filter((r) => r.getAttribute("aria-selected") === "true")
    .map((r) => within(r).getAllByRole("gridcell")[1]?.textContent);

function Controlled({ items, onChange }: { items: FileItem[]; onChange?: (s: Set<string>) => void }) {
  const [sel, setSel] = useState<Set<string>>(new Set());
  return (
    <FileList
      label="Files in Session 1"
      items={items}
      selected={sel}
      onSelectionChange={(s) => {
        setSel(s);
        onChange?.(s);
      }}
    />
  );
}

describe("FileList", () => {
  it("virtualises: 5,000 files render only the rows in view, with the full row count announced", () => {
    render(<FileList label="Clips" items={many(5000)} initialHeight={420} rowHeight={42} overscan={4} />);
    const grid = screen.getByRole("grid", { name: "Clips" });
    expect(grid).toHaveAttribute("aria-rowcount", "5001");
    const rows = within(grid).getAllByRole("row");
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.length).toBeLessThan(30);
    // scrolling far down draws the rows there instead
    fireEvent.scroll(grid, { target: { scrollTop: 42 * 3000 } });
    expect(screen.getByText("Clip 03000.mp4")).toBeInTheDocument();
    expect(screen.queryByText("Clip 00000.mp4")).not.toBeInTheDocument();
    expect(within(grid).getAllByRole("row").length).toBeLessThan(30);
  });

  it("click, Ctrl+click and Shift+click select like Drive", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Controlled items={acts()} onChange={onChange} />);
    await user.click(screen.getByText("Act 2.mp4"));
    expect(selectedNames()).toEqual(["Act 2.mp4"]);
    await user.keyboard("{Shift>}");
    await user.click(screen.getByText("Act 5.mp4"));
    await user.keyboard("{/Shift}");
    expect(selectedNames()).toEqual(["Act 2.mp4", "Act 3.mp4", "Act 4.mp4", "Act 5.mp4"]);
    await user.keyboard("{Control>}");
    await user.click(screen.getByText("Act 3.mp4"));
    await user.click(screen.getByText("Act 8.mp4"));
    await user.keyboard("{/Control}");
    expect(selectedNames()).toEqual(["Act 2.mp4", "Act 4.mp4", "Act 5.mp4", "Act 8.mp4"]);
    expect(onChange).toHaveBeenLastCalledWith(new Set(["act2", "act4", "act5", "act8"]));
  });

  it("row checkboxes toggle, and the header box selects all (mixed in between)", async () => {
    const user = userEvent.setup();
    const { container } = render(<Controlled items={acts(4)} />);
    const boxes = container.querySelectorAll<HTMLElement>(".dv-row .dv-cbox");
    await user.click(boxes[0] as HTMLElement);
    await user.click(boxes[2] as HTMLElement);
    expect(selectedNames()).toEqual(["Act 1.mp4", "Act 3.mp4"]);
    const all = screen.getByRole("checkbox", { name: "Select all" });
    expect(all).toHaveAttribute("aria-checked", "mixed");
    await user.click(all);
    expect(selectedNames()).toHaveLength(4);
    await user.click(screen.getByRole("checkbox", { name: "Deselect all" }));
    expect(selectedNames()).toHaveLength(0);
  });

  it("keyboard: arrows, Shift+arrows, Space, Ctrl+A, Escape; the active row is the active descendant", async () => {
    const user = userEvent.setup();
    render(<Controlled items={acts()} />);
    const grid = screen.getByRole("grid");
    grid.focus();
    await user.keyboard("{ArrowDown}");
    expect(selectedNames()).toEqual(["Act 2.mp4"]);
    const active = document.getElementById(grid.getAttribute("aria-activedescendant") ?? "");
    expect(active).toHaveTextContent("Act 2.mp4");
    await user.keyboard("{Shift>}{ArrowDown}{ArrowDown}{/Shift}");
    expect(selectedNames()).toEqual(["Act 2.mp4", "Act 3.mp4", "Act 4.mp4"]);
    await user.keyboard("{Control>}{ArrowDown}{ArrowDown}{/Control}");
    await user.keyboard(" ");
    expect(selectedNames()).toEqual(["Act 2.mp4", "Act 3.mp4", "Act 4.mp4", "Act 6.mp4"]);
    await user.keyboard("{Control>}a{/Control}");
    expect(selectedNames()).toHaveLength(8);
    await user.keyboard("{Escape}");
    expect(selectedNames()).toHaveLength(0);
    await user.keyboard("{End}");
    expect(selectedNames()).toEqual(["Act 8.mp4"]);
    await user.keyboard("{Home}");
    expect(selectedNames()).toEqual(["Act 1.mp4"]);
  });

  it("Enter opens, F2 renames, Del deletes the selection", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onRename = vi.fn();
    const onDelete = vi.fn();
    render(<FileList label="Files" items={acts(3)} onOpen={onOpen} onRename={onRename} onDelete={onDelete} />);
    screen.getByRole("grid").focus();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ name: "Act 2.mp4" }));
    await user.keyboard("{F2}");
    expect(onRename).toHaveBeenCalledWith(expect.objectContaining({ name: "Act 2.mp4" }));
    await user.keyboard("{Shift>}{ArrowDown}{/Shift}{Delete}");
    expect(onDelete.mock.calls[0]?.[0].map((i: FileItem) => i.name)).toEqual(["Act 2.mp4", "Act 3.mp4"]);
    await user.dblClick(screen.getByText("Act 1.mp4"));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Act 1.mp4" }));
  });

  it("sort headers sort (folders stay first) and say so with aria-sort", async () => {
    const user = userEvent.setup();
    const items: FileItem[] = [
      ...acts(3),
      { id: "dir", name: "Extras", kind: "folder", files: 2, size: 10 },
    ];
    render(<FileList label="Files" items={items} />);
    const names = () => screen.getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("gridcell")[1]?.textContent);
    expect(names()).toEqual(["Extras", "Act 1.mp4", "Act 2.mp4", "Act 3.mp4"]);
    const nameHeader = screen.getByRole("columnheader", { name: /Name/ });
    expect(nameHeader).toHaveAttribute("aria-sort", "ascending");
    await user.click(within(nameHeader).getByRole("button"));
    expect(nameHeader).toHaveAttribute("aria-sort", "descending");
    expect(names()).toEqual(["Extras", "Act 3.mp4", "Act 2.mp4", "Act 1.mp4"]);
    const sizeHeader = screen.getByRole("columnheader", { name: /Size/ });
    await user.click(within(sizeHeader).getByRole("button"));
    expect(sizeHeader).toHaveAttribute("aria-sort", "ascending");
    expect(nameHeader).not.toHaveAttribute("aria-sort");
  });

  it("right-click and Shift+F10 open the menu for the selection", async () => {
    const user = userEvent.setup();
    const menu = vi.fn((items: FileItem[]): MenuEntry[] => [
      { id: "download", label: items.length > 1 ? `Download ${items.length} items` : "Download" },
      { id: "rename", label: "Rename", keys: "F2" },
    ]);
    const onMenuAction = vi.fn();
    render(<FileList label="Files" items={acts(4)} menu={menu} onMenuAction={onMenuAction} />);
    await user.pointer({ keys: "[MouseRight]", target: screen.getByText("Act 3.mp4") });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(selectedNames()).toEqual(["Act 3.mp4"]); // right-clicking an unselected row selects it
    await user.keyboard("{Escape}");
    const grid = screen.getByRole("grid");
    grid.focus();
    await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
    await user.keyboard("{Shift>}{F10}{/Shift}");
    expect(screen.getByRole("menuitem", { name: "Download 2 items" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onMenuAction).toHaveBeenCalledWith("download", [expect.objectContaining({ name: "Act 3.mp4" }), expect.objectContaining({ name: "Act 4.mp4" })]);
  });

  it("draws a row action, custom date text and header labels (Trash)", async () => {
    const user = userEvent.setup();
    const onMenuAction = vi.fn();
    const items: FileItem[] = [{ id: "d", name: "Old draft.docx", kind: "doc", size: 48_211, modified: "2026-12-13T12:00:00Z", dateText: "Deleted 13 Dec · gone in 27 days" }];
    render(
      <FileList
        label="Trash"
        items={items}
        menu={() => []}
        onMenuAction={onMenuAction}
        rowAction={{ id: "restore", label: "Restore", icon: "restore" }}
        columnLabels={{ modified: "Deleted" }}
      />
    );
    expect(screen.getByRole("columnheader", { name: /Deleted/ })).toBeInTheDocument();
    expect(screen.getByText("Deleted 13 Dec · gone in 27 days")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restore Old draft.docx" }));
    expect(onMenuAction).toHaveBeenCalledWith("restore", [items[0]]);
    // the click acts on that row only; it doesn't select it
    expect(selectedNames()).toEqual([]);
  });

  it("shows skeleton rows while loading and the empty state when there is nothing", () => {
    const { rerender } = render(<FileList label="Files" items={[]} loading />);
    expect(screen.getByRole("status", { name: "Loading Files" })).toHaveAttribute("aria-busy", "true");
    rerender(<FileList label="Files" items={[]} empty={<p>This folder is empty</p>} />);
    expect(screen.getByText("This folder is empty")).toBeInTheDocument();
  });
});

describe("FileGrid", () => {
  it("is a multi-select listbox with the same selection keys", async () => {
    const user = userEvent.setup();
    render(<FileGrid label="Files" items={[{ id: "d", name: "Extras", kind: "folder" }, ...acts(3)]} />);
    const box = screen.getByRole("listbox", { name: "Files" });
    expect(box).toHaveAttribute("aria-multiselectable", "true");
    expect(within(box).getAllByRole("option")).toHaveLength(4);
    await user.click(screen.getByText("Act 1.mp4"));
    await user.keyboard("{Shift>}{ArrowRight}{/Shift}");
    const sel = within(box)
      .getAllByRole("option")
      .filter((o) => o.getAttribute("aria-selected") === "true")
      .map((o) => o.textContent);
    expect(sel).toHaveLength(2);
    expect(sel[0]).toContain("Act 1.mp4");
    expect(sel[1]).toContain("Act 2.mp4");
  });

  it("puts the row action on each tile", async () => {
    const user = userEvent.setup();
    const onMenuAction = vi.fn();
    const items = acts(2);
    render(<FileGrid label="Trash" items={items} onMenuAction={onMenuAction} rowAction={{ id: "restore", label: "Restore", icon: "restore" }} />);
    await user.click(screen.getByRole("button", { name: "Restore Act 2.mp4" }));
    expect(onMenuAction).toHaveBeenCalledWith("restore", [items[1]]);
  });
});
