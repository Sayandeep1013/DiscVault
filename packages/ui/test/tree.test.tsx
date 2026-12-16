import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Tree, type TreeNode } from "../src";

const nodes: TreeNode[] = [
  { id: "backups", label: "Backups" },
  { id: "photos", label: "Photos", hasChildren: true },
  {
    id: "series",
    label: "The Series",
    iconOpen: "folderOpen",
    children: [
      { id: "b1", label: "Book 1", children: [{ id: "b1s1", label: "Session 1" }, { id: "b1s2", label: "Session 2" }] },
      { id: "b2", label: "Book 2", children: [{ id: "b2s1", label: "Session 1" }] },
    ],
  },
];

describe("Tree", () => {
  it("is a tree with one tab stop and level / set information", () => {
    render(<Tree nodes={nodes} label="Folders" selectedId="series" />);
    const tree = screen.getByRole("tree", { name: "Folders" });
    const items = within(tree).getAllByRole("treeitem");
    expect(items).toHaveLength(3);
    expect(items.filter((i) => i.tabIndex === 0)).toHaveLength(1);
    const series = screen.getByRole("treeitem", { name: "The Series" });
    expect(series).toHaveAttribute("tabindex", "0"); // the selected node is the tab stop
    expect(series).toHaveAttribute("aria-selected", "true");
    expect(series).toHaveAttribute("aria-expanded", "false");
    expect(series).toHaveAttribute("aria-level", "1");
    expect(series).toHaveAttribute("aria-posinset", "3");
    expect(screen.getByRole("treeitem", { name: "Backups" })).not.toHaveAttribute("aria-expanded");
  });

  it("moves with the arrows, opens with Right, goes to the parent with Left", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<Tree nodes={nodes} label="Folders" onSelect={onSelect} />);
    screen.getByRole("treeitem", { name: "Backups" }).focus();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    const series = screen.getByRole("treeitem", { name: /The Series/ });
    expect(series).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(series).toHaveAttribute("aria-expanded", "true");
    expect(series).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    const book1 = screen.getByRole("treeitem", { name: /Book 1/ });
    expect(book1).toHaveFocus();
    expect(book1).toHaveAttribute("aria-level", "2");
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getAllByRole("treeitem", { name: "Session 1" })[0]).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(book1).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(book1).toHaveAttribute("aria-expanded", "false");
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith("b1", expect.objectContaining({ label: "Book 1" }));
    await user.keyboard("{Home}");
    expect(screen.getByRole("treeitem", { name: "Backups" })).toHaveFocus();
    await user.keyboard("{End}");
    expect(screen.getByRole("treeitem", { name: /Book 2/ })).toHaveFocus();
  });

  it("jumps by typing and opens all siblings with *", async () => {
    const user = userEvent.setup();
    render(<Tree nodes={nodes} label="Folders" defaultExpanded={["series"]} />);
    screen.getByRole("treeitem", { name: "Backups" }).focus();
    await user.keyboard("t");
    expect(screen.getByRole("treeitem", { name: /The Series/ })).toHaveFocus();
    await user.keyboard("b");
    expect(screen.getByRole("treeitem", { name: /Book 1/ })).toHaveFocus();
    await user.keyboard("*");
    expect(screen.getByRole("treeitem", { name: /Book 1/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("treeitem", { name: /Book 2/ })).toHaveAttribute("aria-expanded", "true");
  });

  it("loads children lazily, shows progress, and only once", async () => {
    const user = userEvent.setup();
    let resolve!: (n: TreeNode[]) => void;
    const loadChildren = vi.fn(() => new Promise<TreeNode[]>((r) => (resolve = r)));
    render(<Tree nodes={nodes} label="Folders" loadChildren={loadChildren} />);
    const photos = screen.getByRole("treeitem", { name: "Photos" });
    photos.focus();
    await user.keyboard("{ArrowRight}");
    expect(loadChildren).toHaveBeenCalledTimes(1);
    expect(photos).toHaveAttribute("aria-busy", "true");
    expect(within(photos).getByText("Loading…")).toBeInTheDocument();
    resolve([{ id: "p1", label: "2024" }, { id: "p2", label: "2025" }]);
    await waitFor(() => expect(screen.getByRole("treeitem", { name: "2025" })).toBeInTheDocument());
    expect(photos).not.toHaveAttribute("aria-busy");
    await user.keyboard("{ArrowLeft}{ArrowRight}");
    expect(loadChildren).toHaveBeenCalledTimes(1);
  });

  it("offers Retry when loading fails", async () => {
    const user = userEvent.setup();
    const loadChildren = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([{ id: "p1", label: "2024" }]);
    render(<Tree nodes={nodes} label="Folders" loadChildren={loadChildren} />);
    screen.getByRole("treeitem", { name: "Photos" }).focus();
    await user.keyboard("{ArrowRight}");
    const retry = await screen.findByRole("button", { name: "Retry" });
    await user.click(retry);
    expect(await screen.findByRole("treeitem", { name: "2024" })).toBeInTheDocument();
  });

  it("clicking selects; the chevron toggles without selecting", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const { container } = render(<Tree nodes={nodes} label="Folders" onSelect={onSelect} />);
    await user.click(screen.getByText("Backups"));
    expect(onSelect).toHaveBeenCalledWith("backups", expect.anything());
    const chev = container.querySelector('[role="treeitem"][aria-posinset="3"] .dv-tree__chev') as HTMLElement;
    await user.click(chev);
    expect(screen.getByRole("treeitem", { name: /The Series/ })).toHaveAttribute("aria-expanded", "true");
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});
