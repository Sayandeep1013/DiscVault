import { DRIVE_IDS, FakeBackend, FIXTURE_NOW, refOf } from "@discvault/drive";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { findList, noPickers, renderDrive, V } from "./helpers";

const MB = 1024 * 1024;

describe("the page header", () => {
  it("at the top of a drive: its name once, as the title, a quiet count, and no pieces bar", async () => {
    const { container } = renderDrive({ route: { view: "drive", driveId: V, path: [] } });
    await findList(/^Files in /);
    const main = container.querySelector("main") as HTMLElement;
    expect(within(main).getByRole("heading", { level: 1, name: "Sayan's vault" })).toBeInTheDocument();
    expect(within(main).getAllByText("Sayan's vault")).toHaveLength(1);
    expect(within(main).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(container.querySelector(".dv-app__meta")?.textContent).toMatch(/^\d+ files · [\d.]+ [KMGT]?B/);
    expect(within(main).queryByText(/pieces on Discord/)).not.toBeInTheDocument();
  });

  it("in a folder: the folders above are links (new tab works), the folder's name is the H1", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive();
    await findList("Files in Session 1");
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    const series = within(crumbs).getByRole("link", { name: "The Series" });
    expect(series).toHaveAttribute("href", `/drive/${V}/The%20Series`);
    expect(within(crumbs).getByRole("link", { name: "Sayan's vault" })).toHaveAttribute("href", `/drive/${V}`);
    expect(within(crumbs).queryByText("Session 1")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Session 1" })).toBeInTheDocument();
    await user.click(series);
    await waitFor(() => {
      const r = nav().route;
      expect(r.view === "drive" && r.path).toEqual(["The Series"]);
    });
  });
});

describe("the command bar", () => {
  it("New holds New folder, then Upload files and Upload a folder", async () => {
    const user = userEvent.setup();
    renderDrive();
    await findList("Files in Session 1");
    const bar = screen.getByRole("toolbar", { name: "Commands" });
    await user.click(within(bar).getByRole("button", { name: "New" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((m) => m.textContent?.replace(/(Ctrl|Shift|Alt).*$/, ""))).toEqual([
      "New folder",
      "Upload files",
      "Upload a folder",
    ]);
  });

  it("Share is there for owners and members alike, and opens who's in the drive", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive({ route: { view: "drive", driveId: V, path: [] } });
    await findList(/^Files in /);
    expect(within(screen.getByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "Share" })).toBeInTheDocument();
    act(() => nav().go({ view: "drive", driveId: DRIVE_IDS.film, path: [] }));
    await findList(/^Files in Film Night/);
    const bar = screen.getByRole("toolbar", { name: "Commands" });
    expect(within(bar).getByRole("button", { name: "New" })).toHaveAttribute("aria-disabled", "true");
    await user.click(within(bar).getByRole("button", { name: "Share" }));
    expect(await screen.findByRole("dialog", { name: /People in Film Night/ })).toBeInTheDocument();
  });

  it("selecting swaps the selection's actions into the same row: the list doesn't move", async () => {
    const user = userEvent.setup();
    const { container } = renderDrive();
    const grid = await findList("Files in Session 1");
    const bar = container.querySelector(".dv-app__bar") as HTMLElement;
    const list = container.querySelector(".dv-app__list") as HTMLElement;
    expect(list.previousElementSibling).toBe(bar);
    await user.click(within(grid).getByText("Act 2.mp4"));
    expect(container.querySelector(".dv-app__bar")).toBe(bar);
    expect(list.previousElementSibling).toBe(bar);
    expect(within(bar).getByRole("toolbar", { name: "Selection" })).toBeInTheDocument();
    expect(within(bar).queryByRole("toolbar", { name: "Commands" })).not.toBeInTheDocument();
    // One word per action, the same as in the menus.
    expect(within(bar).getByRole("button", { name: "Move to Trash" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(within(bar).getByRole("toolbar", { name: "Commands" })).toBeInTheDocument();
  });
});

describe("empty views", () => {
  it("an empty Trash shows no column headers and no “0 items”", async () => {
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    await backend.emptyTrash();
    const { container } = renderDrive({ backend, route: { view: "trash" } });
    expect(await screen.findByText("Trash is empty")).toBeInTheDocument();
    expect(screen.queryByRole("columnheader")).not.toBeInTheDocument();
    expect(container.querySelector(".dv-app__head")?.textContent).not.toMatch(/0 items|0 bytes/);
  });

  it("an empty drive offers New folder next to the uploads", async () => {
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    const top = await backend.list({ view: "folder", driveId: V, folderId: null });
    await backend.trash([...top.folders, ...top.files].map(refOf));
    await backend.emptyTrash();
    renderDrive({ backend, route: { view: "drive", driveId: V, path: [] } });
    expect(await screen.findByText("Upload your first file")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New folder" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader")).not.toBeInTheDocument();
  });
});

describe("uploads over the website's limit", () => {
  it("are named before anything starts, and the rest can go up", async () => {
    const user = userEvent.setup();
    const picked = [
      { path: "Big.mp4", size: 300 * MB, source: { kind: "file" as const, file: new Blob(["x"]) } },
      { path: "a.jpg", size: 2 * MB, source: { kind: "file" as const, file: new Blob(["x"]) } },
      { path: "b.jpg", size: 3 * MB, source: { kind: "file" as const, file: new Blob(["x"]) } },
    ];
    const { backend } = renderDrive({ route: { view: "drive", driveId: DRIVE_IDS.family, path: [] }, pickers: noPickers(picked) });
    await screen.findByRole("toolbar", { name: "Commands" });
    await user.click(within(screen.getByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: /Upload files/ }));
    const ask = await screen.findByRole("alertdialog", { name: "Upload the other 2 files?" });
    expect(within(ask).getByText(/“Big.mp4” is over 100 MB/)).toBeInTheDocument();
    await user.click(within(ask).getByRole("button", { name: "Upload 2 files" }));
    await act(() => backend.whenIdle());
    const names = backend.snapshot().files.filter((f) => f.driveId === DRIVE_IDS.family).map((f) => f.name);
    expect(names).toEqual(expect.arrayContaining(["a.jpg", "b.jpg"]));
    expect(names).not.toContain("Big.mp4");
  });
});
