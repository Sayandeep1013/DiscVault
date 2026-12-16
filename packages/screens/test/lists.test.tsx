import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { findList, renderDrive, selectedNames, V } from "./helpers";

const rowOf = (grid: HTMLElement, name: string) => within(grid).getByText(name).closest("[role=row]") as HTMLElement;
const details = () => screen.queryByRole("complementary", { name: "Details" });

describe("double-click and Enter do the same everywhere", () => {
  it("a file: selected and shown in Details; nothing downloads", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive();
    const download = vi.spyOn(backend, "download");
    const grid = await findList("Files in Session 1");
    await user.dblClick(within(grid).getByText("Act 3.mp4"));
    expect(download).not.toHaveBeenCalled();
    expect(selectedNames(grid)).toEqual(["Act 3.mp4"]);
    expect(within(details() as HTMLElement).getByRole("heading", { name: "Act 3.mp4" })).toBeInTheDocument();
  });

  it("Enter in Starred does the same (it used to leave for the file's folder)", async () => {
    const user = userEvent.setup();
    const { nav, backend } = renderDrive({ route: { view: "starred" } });
    const download = vi.spyOn(backend, "download");
    const grid = await findList("Starred");
    await user.click(within(grid).getByText("Wedding film.mp4"));
    await user.keyboard("{Enter}");
    expect(nav().route.view).toBe("starred");
    expect(download).not.toHaveBeenCalled();
    expect(within(details() as HTMLElement).getByRole("heading", { name: "Wedding film.mp4" })).toBeInTheDocument();
  });

  it("in Trash too (it used to do nothing)", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "trash" } });
    const grid = await findList(/Trash/);
    await user.dblClick(within(grid).getByText("Old draft.docx"));
    expect(within(details() as HTMLElement).getByRole("heading", { name: "Old draft.docx" })).toBeInTheDocument();
  });

  it("a folder still opens", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive({ route: { view: "drive", driveId: V, path: [] } });
    const grid = await findList(/^Files in /);
    await user.dblClick(within(grid).getByText("Backups"));
    await waitFor(() => {
      const r = nav().route;
      expect(r.view === "drive" && r.path).toEqual(["Backups"]);
    });
  });
});

describe("sorting", () => {
  it("Recent and Trash start newest first; folders by name", async () => {
    const { nav } = renderDrive({ route: { view: "trash" } });
    let grid = await findList(/Trash/);
    expect(within(grid).getByRole("columnheader", { name: /Deleted/ })).toHaveAttribute("aria-sort", "descending");
    act(() => nav().go({ view: "recent" }));
    await screen.findByRole("heading", { level: 1, name: "Recent" });
    act(() => nav().go({ view: "drive", driveId: V, path: [] }));
    grid = await findList(/^Files in /);
    expect(within(grid).getByRole("columnheader", { name: /Name/ })).toHaveAttribute("aria-sort", "ascending");
  });

  it("the Sort menu works in the grid too, and each view keeps its own sort", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive({ route: { view: "drive", driveId: V, path: [] } });
    await findList(/^Files in /);
    await user.click(screen.getByRole("radio", { name: "Grid" }));
    const box = await screen.findByRole("listbox", { name: /^Files in / });
    await user.click(screen.getByRole("button", { name: /^Sort: Name, A to Z/ }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "Size" }));
    const files = () =>
      within(within(box).getByRole("group", { name: "Files" }))
        .getAllByRole("option")
        .map((o) => o.querySelector(".dv-tile__nm")?.getAttribute("title"));
    expect(files()).toEqual(["Wedding film.mp4", "Passport scan.pdf", "Tax papers 2025.pdf"]);
    expect(screen.getByRole("button", { name: "Sort: Size, Largest first" })).toBeInTheDocument();
    // Trash keeps its own; back in a folder, Size is remembered.
    act(() => nav().go({ view: "trash" }));
    expect(await screen.findByRole("button", { name: "Sort: Date deleted, Newest first" })).toBeInTheDocument();
    act(() => nav().go({ view: "drive", driveId: V, path: ["Backups"] }));
    expect(await screen.findByRole("button", { name: "Sort: Size, Largest first" })).toBeInTheDocument();
  });
});

describe("the keyboard", () => {
  it("the first Tab reaches “Skip to files”, which goes straight to the list", async () => {
    const user = userEvent.setup();
    renderDrive();
    const grid = await findList("Files in Session 1");
    await user.tab();
    const skip = screen.getByRole("link", { name: "Skip to files" });
    expect(skip).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(grid).toHaveFocus();
  });
});

describe("drag to move", () => {
  it("a file dragged onto a folder row moves there", async () => {
    const { backend } = renderDrive({ route: { view: "drive", driveId: V, path: [] } });
    const grid = await findList(/^Files in /);
    const dataTransfer = { setData: vi.fn(), getData: vi.fn(), types: [], effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(rowOf(grid, "Passport scan.pdf"), { dataTransfer });
    fireEvent.dragOver(rowOf(grid, "Backups"), { dataTransfer });
    fireEvent.drop(rowOf(grid, "Backups"), { dataTransfer });
    await waitFor(() => expect(backend.snapshot().files.find((f) => f.id === "vv_passport")?.folderId).toBe("fo_backups"));
  });
});
