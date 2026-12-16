import { type DriveBackend, FakeBackend, FIXTURE_NOW, type NativeDrop } from "@discvault/drive";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { DriveApp, useMemoryNav } from "../src";
import { baseName, entriesFromPaths, type Pickers, type UploadEntry } from "../src/lib/pick";
import { findList, noPickers, renderDrive, V } from "./helpers";

/** A FakeBackend that hears Explorer drops the way TauriBackend does. */
class DesktopFake extends FakeBackend {
  private handlers = new Set<(e: NativeDrop) => void>();
  /** Every onNativeDrop() call, to catch resubscribing on each render. */
  subscribed = 0;
  onNativeDrop(handler: (e: NativeDrop) => void): () => void {
    this.subscribed++;
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  drag(e: NativeDrop) {
    for (const h of this.handlers) h(e);
  }
  get listening() {
    return this.handlers.size;
  }
}

const path = (p: string, size: number): UploadEntry => ({ path: p, size, source: { kind: "path", path: `D:\\Videos\\${p.replace(/\//g, "\\")}` } });

/** The desktop host's walk: "D:\Videos\Book 6" is a folder with two sessions. */
const desktopPickers: Pickers = {
  ...noPickers(),
  async fromPaths(paths) {
    if (paths.some((p) => baseName(p) === "Book 6")) {
      return {
        entries: [path("Book 6/Session 1/Act 1.mp4", 11e6), path("Book 6/Session 1/Act 2.mp4", 12e6), path("Book 6/Session 2/Act 1.mp4", 13e6)],
        folders: ["Book 6", "Book 6/Session 1", "Book 6/Session 2", "Book 6/Extras"],
        hasFolders: true,
      };
    }
    return { entries: paths.map((p) => ({ path: baseName(p), size: 5e6, source: { kind: "path", path: p } })), folders: [], hasFolders: false };
  },
};

describe("drops from Explorer (desktop: backend.onNativeDrop)", () => {
  it("shows the drop overlay while a drag is over the window, and hides it when it leaves", async () => {
    const backend = new DesktopFake({ now: FIXTURE_NOW });
    const { container } = renderDrive({ backend, route: { view: "drive", driveId: V, path: ["The Series"] }, pickers: desktopPickers });
    await findList("Files in The Series");
    await waitFor(() => expect(backend.listening).toBe(2));
    act(() => backend.drag({ type: "enter", paths: ["D:\\Videos\\Act 9.mp4"] }));
    expect(screen.getByText("Drop to upload into The Series")).toBeInTheDocument();
    expect(container.querySelector(".dv-app__content.is-dropping")).not.toBeNull();
    act(() => backend.drag({ type: "over", position: { x: 300, y: 200 } }));
    expect(screen.getByText("Drop to upload into The Series")).toBeInTheDocument();
    act(() => backend.drag({ type: "leave" }));
    expect(screen.queryByText("Drop to upload into The Series")).not.toBeInTheDocument();
  });

  it("a dropped folder path opens the Upload a folder confirmation with its tree", async () => {
    const user = userEvent.setup();
    const backend = new DesktopFake({ now: FIXTURE_NOW });
    renderDrive({ backend, route: { view: "drive", driveId: V, path: ["The Series"] }, pickers: desktopPickers });
    await findList("Files in The Series");
    await waitFor(() => expect(backend.listening).toBe(2));
    act(() => backend.drag({ type: "enter", paths: ["D:\\Videos\\Book 6"] }));
    act(() => backend.drag({ type: "drop", paths: ["D:\\Videos\\Book 6"] }));
    const dialog = await screen.findByRole("dialog", { name: "Upload “Book 6”" });
    expect(screen.queryByText("Drop to upload into The Series")).not.toBeInTheDocument();
    const tree = within(dialog).getByRole("tree", { name: "What will go up" });
    expect(within(tree).getByRole("treeitem", { name: /^Session 2/ })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Upload 3 files" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Upload “Book 6”" })).not.toBeInTheDocument());
  });

  it("dropped files upload at once, each by its path", async () => {
    const backend = new DesktopFake({ now: FIXTURE_NOW });
    renderDrive({ backend, route: { view: "drive", driveId: V, path: ["The Series"] }, pickers: desktopPickers });
    await findList("Files in The Series");
    await waitFor(() => expect(backend.listening).toBe(2));
    act(() => backend.drag({ type: "drop", paths: ["D:\\Videos\\Act 9.mp4", "D:\\Videos\\Act 10.mp4"] }));
    expect((await screen.findAllByText(/Uploading 2 files/)).length).toBeGreaterThan(0);
    const up = backend.snapshot().transfers.filter((t) => t.direction === "up");
    expect(up.map((t) => t.name).sort()).toEqual(["Act 10.mp4", "Act 9.mp4"]);
  });

  it("a drive you can't upload to says so instead of uploading", async () => {
    const backend = new DesktopFake({ now: FIXTURE_NOW });
    const drives = await backend.drives();
    const readOnly = drives.find((d) => !d.canUpload);
    expect(readOnly).toBeDefined();
    renderDrive({ backend, route: { view: "drive", driveId: readOnly?.id, path: [] }, pickers: desktopPickers });
    await findList();
    await waitFor(() => expect(backend.listening).toBe(2));
    act(() => backend.drag({ type: "drop", paths: ["D:\\Videos\\Act 9.mp4"] }));
    expect((await screen.findAllByText(/Uploading needs a channel of yours/)).length).toBeGreaterThan(0);
    expect(backend.snapshot().transfers.filter((t) => t.direction === "up")).toEqual([]);
  });

  it("without the host's walk of paths, a drop is refused: no 0-byte files, no upload without the confirmation", async () => {
    const backend = new DesktopFake({ now: FIXTURE_NOW });
    renderDrive({ backend, route: { view: "drive", driveId: V, path: ["The Series"] }, pickers: noPickers() });
    await findList("Files in The Series");
    await waitFor(() => expect(backend.listening).toBe(2));
    act(() => backend.drag({ type: "drop", paths: ["D:\\Videos\\Book 6"] }));
    expect((await screen.findAllByText(/can't read dropped files yet/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(backend.snapshot().transfers.filter((t) => t.direction === "up")).toEqual([]);
  });

  it("subscribes once, however often the host renders with new pickers", async () => {
    const backend = new DesktopFake({ now: FIXTURE_NOW });
    function Host() {
      const [, setN] = useState(0);
      const nav = useMemoryNav({ view: "drive", driveId: V, path: ["The Series"] });
      return (
        <>
          <button type="button" onClick={() => setN((n) => n + 1)}>
            again
          </button>
          <DriveApp backend={backend} nav={nav} storage={null} theme="light" pickers={{ ...desktopPickers }} now={() => FIXTURE_NOW} />
        </>
      );
    }
    render(<Host />);
    await findList("Files in The Series");
    await waitFor(() => expect(backend.listening).toBe(2));
    const before = backend.subscribed;
    const user = userEvent.setup();
    for (let i = 0; i < 3; i++) await user.click(screen.getByRole("button", { name: "again" }));
    expect(backend.subscribed).toBe(before);
    // and the walk used is the latest one
    act(() => backend.drag({ type: "drop", paths: ["D:\\Videos\\Book 6"] }));
    expect(await screen.findByRole("dialog", { name: "Upload “Book 6”" })).toBeInTheDocument();
  });

  it("a drop where no folder is open says where to drop", async () => {
    const backend = new DesktopFake({ now: FIXTURE_NOW });
    renderDrive({ backend, route: { view: "starred" }, pickers: desktopPickers });
    await waitFor(() => expect(backend.listening).toBe(1));
    act(() => backend.drag({ type: "drop", paths: ["D:\\Videos\\Act 9.mp4"] }));
    expect((await screen.findAllByText(/open a drive or a folder, then drop/)).length).toBeGreaterThan(0);
    expect(backend.snapshot().transfers.filter((t) => t.direction === "up")).toEqual([]);
  });

  it("the web has no onNativeDrop: nothing listens, the page's own drop stays", async () => {
    const backend: DriveBackend = new FakeBackend({ now: FIXTURE_NOW });
    expect(backend.onNativeDrop).toBeUndefined();
    renderDrive({ backend: backend as FakeBackend, route: { view: "drive", driveId: V, path: ["The Series"] } });
    await findList("Files in The Series");
  });
});

describe("entriesFromPaths", () => {
  it("refuses without the host's walk, and uses it when there is one", async () => {
    await expect(entriesFromPaths(["D:\\Videos\\Act 1.mp4"], noPickers())).rejects.toThrow(/can't read dropped files/);
    const t = await entriesFromPaths(["D:\\Videos\\Act 1.mp4", "C:/x/y/notes.txt"], desktopPickers);
    expect(t.entries.map((e) => e.path)).toEqual(["Act 1.mp4", "notes.txt"]);
    expect(baseName("D:\\Videos\\Book 6\\")).toBe("Book 6");
  });
});
