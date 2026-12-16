import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, FileGrid, type FileItem, FileList, MenuButton, nameTail } from "../src";
import { acts, MB } from "./fixtures";

afterEach(() => vi.restoreAllMocks());

const heads = () => screen.getAllByRole("columnheader").map((h) => h.textContent);

describe("the name gets the room", () => {
  it("the Pieces column goes first when the list is narrow; Added by has a visible header", () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1100);
    const { unmount } = render(<FileList label="Files" items={acts(2)} />);
    expect(heads()).toEqual(expect.arrayContaining(["Name", "Pieces", "Size", "Added", "Added by"]));
    expect(screen.getAllByText("Sayan").length).toBeGreaterThan(0);
    unmount();
    width.mockReturnValue(720);
    render(<FileList label="Files" items={acts(2)} />);
    expect(heads()).toEqual(expect.arrayContaining(["Name", "Size", "Added"]));
    expect(heads()).not.toContain("Pieces");
    expect(heads()).not.toContain("Added by");
  });

  it("a long name keeps its end when the middle has to go", () => {
    expect(nameTail("The Grand Tour – Season Finale Special S01E05.mkv")).toBe("S01E05.mkv");
    expect(nameTail("Holiday video from the beach 2024 final.mp4")).toBe("2024 final.mp4");
    expect(nameTail("A very long document name without numbers.pdf")).toBe("umbers.pdf");
    expect(nameTail("Act 1.mp4")).toBeNull();
    render(<FileList label="Files" items={[{ id: "x", name: "The Grand Tour – Season Finale Special S01E05.mkv", kind: "video", size: MB }]} />);
    // The whole name is read once (screen readers, copy, find) and is the tooltip; the drawn start
    // and ending sit side by side, the ending straight after the cut.
    const nm = screen.getByText("The Grand Tour – Season Finale Special S01E05.mkv").closest(".dv-row__nm") as HTMLElement;
    expect(nm).toHaveAttribute("title", "The Grand Tour – Season Finale Special S01E05.mkv");
    expect(nm.querySelector(".dv-nm__head")).toHaveTextContent("The Grand Tour – Season Finale Special");
    expect(nm.querySelector(".dv-nm__head")).toHaveAttribute("aria-hidden", "true");
    expect(nm.querySelector(".dv-nm__tail")?.textContent).toBe("S01E05.mkv");
  });

  it("says “1 piece”, not “1 pieces”", () => {
    render(<FileList label="Files" items={[{ id: "s", name: "Notes.md", kind: "doc", size: 24_512 }]} />);
    expect(screen.getByRole("img", { name: "1 piece of up to 9 MB" })).toBeInTheDocument();
  });
});

describe("selection like a desktop", () => {
  function Sel({ grid }: { grid?: boolean }) {
    const [sel, setSel] = useState<Set<string>>(new Set(["act1", "act2"]));
    const P = grid ? FileGrid : FileList;
    return <P label="Files" items={acts(3)} selected={sel} onSelectionChange={setSel} />;
  }

  it("a click on empty space clears the selection (list and grid)", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Sel />);
    const list = screen.getByRole("grid", { name: "Files" });
    expect(within(list).getAllByRole("row").filter((r) => r.getAttribute("aria-selected") === "true")).toHaveLength(2);
    await user.click(list);
    expect(within(list).getAllByRole("row").filter((r) => r.getAttribute("aria-selected") === "true")).toHaveLength(0);
    unmount();
    render(<Sel grid />);
    const box = screen.getByRole("listbox", { name: "Files" });
    await user.click(box);
    expect(within(box).getAllByRole("option").filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(0);
  });

  it("rows drag onto a folder to move there; a file is no drop target", () => {
    const onMoveInto = vi.fn();
    const items: FileItem[] = [{ id: "d1", name: "Extras", kind: "folder" }, ...acts(2)];
    render(<FileList label="Files" items={items} onMoveInto={onMoveInto} />);
    const row = (n: string) => screen.getByText(n).closest("[role=row]") as HTMLElement;
    const dataTransfer = { setData: vi.fn(), getData: vi.fn(), types: [], effectAllowed: "", dropEffect: "" };
    expect(row("Act 1.mp4")).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(row("Act 1.mp4"), { dataTransfer });
    fireEvent.dragOver(row("Act 2.mp4"), { dataTransfer });
    expect(row("Act 2.mp4")).not.toHaveClass("is-drop");
    fireEvent.dragOver(row("Extras"), { dataTransfer });
    expect(row("Extras")).toHaveClass("is-drop");
    fireEvent.drop(row("Extras"), { dataTransfer });
    expect(onMoveInto).toHaveBeenCalledWith(items[0], [items[1]]);
    expect(row("Extras")).not.toHaveClass("is-drop");
  });

  it("the column headers are not extra tab stops after the list", () => {
    render(<FileList label="Files" items={acts(2)} />);
    for (const b of within(screen.getByRole("grid")).getAllByRole("button", { name: /Name|Size|Added/ })) expect(b).toHaveAttribute("tabindex", "-1");
  });
});

describe("the grid's Up and Down go by what's on screen", () => {
  it("from Folders to Files (different columns) lands on the nearest tile", async () => {
    const user = userEvent.setup();
    const items: FileItem[] = [
      { id: "f1", name: "Folder 1", kind: "folder" },
      { id: "f2", name: "Folder 2", kind: "folder" },
      { id: "f3", name: "Folder 3", kind: "folder" },
      ...acts(4),
    ];
    render(<FileGrid label="Files" items={items} />);
    // Folders two to a row, files three to a row.
    const at: Record<string, [number, number]> = {
      "Folder 1": [0, 0],
      "Folder 2": [0, 200],
      "Folder 3": [60, 0],
      "Act 1.mp4": [140, 0],
      "Act 2.mp4": [140, 200],
      "Act 3.mp4": [140, 400],
      "Act 4.mp4": [340, 0],
    };
    for (const o of screen.getAllByRole("option")) {
      const name = Object.keys(at).find((n) => o.textContent?.includes(n)) as string;
      const [top, left] = at[name] as [number, number];
      o.getBoundingClientRect = () => ({ top, left, bottom: top + 50, right: left + 180, width: 180, height: 50, x: left, y: top, toJSON: () => ({}) });
    }
    const active = () => screen.getAllByRole("option").find((o) => o.classList.contains("is-active"))?.textContent ?? "";
    await user.click(screen.getByText("Folder 2"));
    await user.keyboard("{ArrowDown}");
    expect(active()).toContain("Folder 3");
    await user.click(screen.getByText("Act 3.mp4"));
    await user.keyboard("{ArrowUp}");
    expect(active()).toContain("Folder 3");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(active()).toContain("Act 4.mp4");
  });
});

describe("menus opened with the mouse", () => {
  const items = [
    { id: "a", label: "Alpha" },
    { id: "b", label: "Beta" },
  ];

  it("take focus, so the arrows and Escape work, and Escape gives focus back", async () => {
    const user = userEvent.setup();
    render(<MenuButton label="Sort" items={items} />);
    const trigger = screen.getByRole("button", { name: "Sort" });
    await user.click(trigger);
    const menu = screen.getByRole("menu");
    expect(menu.contains(document.activeElement)).toBe(true);
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Alpha" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("Escape closes one even when focus is elsewhere, and focus moving away closes it", async () => {
    const user = userEvent.setup();
    render(
      <>
        <MenuButton label="Sort" items={items} />
        <Button>Elsewhere</Button>
      </>
    );
    await user.click(screen.getByRole("button", { name: "Sort" }));
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sort" }));
    act(() => screen.getByRole("button", { name: "Elsewhere" }).focus());
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
  });
});
