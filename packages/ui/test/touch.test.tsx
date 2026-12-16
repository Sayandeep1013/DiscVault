import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FileGrid, type FileItem, FileList, type MenuEntry } from "../src";
import { acts } from "./fixtures";

// jsdom may not have PointerEvent; the list reads pointerType from it.
beforeAll(() => {
  if (!("PointerEvent" in window)) {
    class PointerEventLike extends MouseEvent {
      pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerType = init.pointerType ?? "mouse";
      }
    }
    (window as unknown as { PointerEvent: typeof PointerEventLike }).PointerEvent = PointerEventLike;
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const tap = (el: HTMLElement) => {
  fireEvent.pointerDown(el, { pointerType: "touch", clientX: 10, clientY: 10 });
  fireEvent.pointerUp(el, { pointerType: "touch", clientX: 10, clientY: 10 });
  fireEvent.click(el);
};
const rowOf = (name: string) => screen.getByText(name).closest("[role=row]") as HTMLElement;
const selected = () =>
  screen
    .getAllByRole("row")
    .filter((r) => r.getAttribute("aria-selected") === "true")
    .map((r) => within(r).getAllByRole("gridcell")[1]?.textContent);

function List({ onOpen, items = acts(4) }: { onOpen: (f: FileItem) => void; items?: FileItem[] }) {
  const [sel, setSel] = useState<Set<string>>(new Set());
  const menu = (): MenuEntry[] => [{ id: "download", label: "Download" }];
  return <FileList label="Files" items={items} selected={sel} onSelectionChange={setSel} onOpen={onOpen} menu={menu} />;
}

describe("touch", () => {
  it("a tap opens the item, without selecting it", () => {
    const onOpen = vi.fn();
    render(<List onOpen={onOpen} />);
    tap(rowOf("Act 2.mp4"));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0]?.[0].name).toBe("Act 2.mp4");
    expect(selected()).toEqual([]);
  });

  it("a long-press selects; then taps add and remove, and opening waits until nothing is selected", () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    render(<List onOpen={onOpen} />);
    const row = rowOf("Act 1.mp4");
    fireEvent.pointerDown(row, { pointerType: "touch", clientX: 10, clientY: 10 });
    act(() => vi.advanceTimersByTime(520));
    fireEvent.pointerUp(row, { pointerType: "touch" });
    fireEvent.click(row); // the click that ends a long-press does nothing more
    expect(selected()).toEqual(["Act 1.mp4"]);
    tap(rowOf("Act 3.mp4"));
    expect(selected()).toEqual(["Act 1.mp4", "Act 3.mp4"]);
    tap(rowOf("Act 1.mp4"));
    tap(rowOf("Act 3.mp4"));
    expect(selected()).toEqual([]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("a finger that moves (a scroll) isn't a long-press", () => {
    vi.useFakeTimers();
    render(<List onOpen={vi.fn()} />);
    const row = rowOf("Act 1.mp4");
    fireEvent.pointerDown(row, { pointerType: "touch", clientX: 10, clientY: 10 });
    fireEvent.pointerMove(row, { pointerType: "touch", clientX: 10, clientY: 60 });
    act(() => vi.advanceTimersByTime(600));
    expect(selected()).toEqual([]);
  });

  it("Android's long-press (contextmenu) selects instead of opening the menu", () => {
    render(<List onOpen={vi.fn()} />);
    const row = rowOf("Act 2.mp4");
    fireEvent.pointerDown(row, { pointerType: "touch" });
    fireEvent.contextMenu(row);
    expect(selected()).toEqual(["Act 2.mp4"]);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("a mouse click still selects, and a double-click opens", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<List onOpen={onOpen} />);
    await user.click(screen.getByText("Act 2.mp4"));
    expect(selected()).toEqual(["Act 2.mp4"]);
    expect(onOpen).not.toHaveBeenCalled();
    await user.dblClick(screen.getByText("Act 3.mp4"));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("every row and tile has a named “…” button that opens the menu", async () => {
    const user = userEvent.setup();
    const menu = (): MenuEntry[] => [{ id: "download", label: "Download" }];
    const { unmount } = render(<FileList label="Files" items={acts(2)} menu={menu} />);
    await user.click(screen.getByRole("button", { name: "More actions for Act 2.mp4" }));
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    unmount();
    render(<FileGrid label="Files" items={[{ id: "d", name: "Extras", kind: "folder" }, ...acts(2)]} menu={menu} />);
    await user.click(screen.getByRole("button", { name: "More actions for Extras" }));
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("a tap on a grid tile opens it too", () => {
    const onOpen = vi.fn();
    render(<FileGrid label="Files" items={acts(2)} onOpen={onOpen} />);
    tap(screen.getByText("Act 1.mp4").closest("[role=option]") as HTMLElement);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe("phone widths", () => {
  it("under 600 px the list is one stacked line per item: the name over size and date, no other columns", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(382);
    render(<FileList label="Files" items={acts(3)} menu={() => [{ id: "x", label: "X" }]} />);
    const heads = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(heads).toContain("Name");
    for (const gone of ["Pieces", "Size", "Added"]) expect(heads).not.toContain(gone);
    const row = rowOf("Act 1.mp4");
    expect(within(row).getByText(/^380 MB · /)).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "More actions for Act 1.mp4" })).toBeInTheDocument();
  });

  it("a wide list keeps its columns", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1100);
    render(<FileList label="Files" items={acts(3)} />);
    const heads = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(heads).toEqual(expect.arrayContaining(["Name", "Size", "Added"]));
  });
});

describe("a disabled button's reason on touch", () => {
  it("shows when tapped, where there's no hover", async () => {
    const { Button } = await import("../src");
    render(
      <Button disabled disabledReason="Download only: you have no channel in this server">
        Upload
      </Button>
    );
    const btn = screen.getByRole("button", { name: "Upload" });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.pointerDown(btn, { pointerType: "touch" });
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Download only: you have no channel in this server");
    fireEvent.pointerLeave(btn, { pointerType: "touch" });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
  });
});
