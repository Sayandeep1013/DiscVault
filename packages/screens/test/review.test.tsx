import { DriveError, FakeBackend, FIXTURE_NOW, FIXTURE_USERS, type Place } from "@discvault/drive";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { clearDriveCache, DriveApp, DriveStore, LAST_DRIVE_KEY, type StorageLike, useMemoryNav } from "../src";
import { findIgnoringCase, highlight } from "../src/dialogs/SearchPalette";
import { cantMove } from "../src/parts/ItemsView";
import { daysLeft, trashText } from "../src/lib/items";
import { findList, renderDrive, V } from "./helpers";

/** localStorage-like, with length and key() so clearing can find every key. */
function memory(seed: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
  };
}

const A = { id: "100000000000000001", name: "Sayan" };
const B = { id: "100000000000000009", name: "Someone else" };

describe("the saved cache belongs to one person", () => {
  it("saves lists under the signed-in user's id", async () => {
    const storage = memory();
    const store = new DriveStore(storage);
    await store.load("me", async () => A);
    await store.load("drives", async () => [{ id: "sp_a" }]);
    expect(storage.getItem(`dv-drive:v1:${A.id}:drives`)).toBe('[{"id":"sp_a"}]');
    expect(storage.getItem("dv-drive:v1:drives")).toBeNull();
  });

  it("shows the saved lists to the same person, and drops them when someone else signs in", async () => {
    const storage = memory({
      "dv-drive:v1:me": JSON.stringify(A),
      [`dv-drive:v1:${A.id}:drives`]: '[{"id":"sp_a"}]',
      [`dv-drive:v1:${A.id}:folders:sp_a`]: "[]",
      [LAST_DRIVE_KEY]: "sp_a",
      "dv-theme": "dark",
    });
    const same = new DriveStore(storage);
    expect(same.get<Array<{ id: string }>>("drives")?.data).toEqual([{ id: "sp_a" }]);

    const store = new DriveStore(storage);
    expect(store.get("drives")?.data).toBeTruthy(); // shown while the server wakes…
    await store.load("me", async () => B); // …until the server says it's someone else
    expect(store.get("drives")).toBeUndefined();
    expect([...storage.data.keys()].filter((k) => k.startsWith("dv-drive:v1:"))).toEqual(["dv-drive:v1:me"]);
    expect(JSON.parse(storage.getItem("dv-drive:v1:me") ?? "null")).toEqual(B);
    expect(storage.getItem(LAST_DRIVE_KEY)).toBeNull();
    expect(storage.getItem("dv-theme")).toBe("dark");
  });

  it("ignores another person's saved lists from the start", () => {
    const storage = memory({ "dv-drive:v1:me": JSON.stringify(B), [`dv-drive:v1:${A.id}:drives`]: '[{"id":"sp_a"}]' });
    expect(new DriveStore(storage).get("drives")).toBeUndefined();
  });

  it("forgets everything when signed out: on the server's word, on clear(), and from the host", async () => {
    const seed = () => ({
      "dv-drive:v1:me": JSON.stringify(A),
      [`dv-drive:v1:${A.id}:drives`]: "[]",
      [`dv-drive:v1:${A.id}:list:folder:sp_a:`]: "{}",
      "dv-drive:v1:drives": "[]", // from before the cache was per person
      [LAST_DRIVE_KEY]: "sp_a",
    });
    const s1 = memory(seed());
    await new DriveStore(s1).load("me", async () => null);
    expect([...s1.data.keys()]).toEqual([]);

    const s2 = memory(seed());
    new DriveStore(s2).clear();
    expect([...s2.data.keys()]).toEqual([]);

    const s3 = memory({ ...seed(), "dv-view": "grid" });
    clearDriveCache(s3);
    expect([...s3.data.keys()]).toEqual(["dv-view"]);
  });
});

describe("sign out", () => {
  it("clears what this browser saved even when the server can't be reached, and says so", async () => {
    const user = userEvent.setup();
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    const storage = memory();
    function Host() {
      const nav = useMemoryNav({ view: "drive", driveId: V, path: [] });
      return <DriveApp backend={backend} nav={nav} storage={storage} theme="light" now={() => FIXTURE_NOW} />;
    }
    render(<Host />);
    await findList(/^Files in /);
    await waitFor(() => expect([...storage.data.keys()].some((k) => k.startsWith(`dv-drive:v1:${A.id}:`))).toBe(true));
    backend.failNext("signOut", new DriveError("Service unavailable", 500));
    await user.click(screen.getByRole("button", { name: "Sayan: account" }));
    await user.click(await screen.findByRole("menuitem", { name: /Sign out/ }));
    expect((await screen.findAllByText(/Couldn't reach DiscVault to sign out/)).length).toBeGreaterThan(0);
    expect([...storage.data.keys()].filter((k) => k.startsWith("dv-drive:v1:"))).toEqual([]);
    // Lists load again (the session is still open), but nothing more is saved from this page.
    await findList(/^Files in /);
    expect([...storage.data.keys()].filter((k) => k.startsWith("dv-drive:v1:"))).toEqual([]);
  });
});

describe("Trash", () => {
  it("says when each item was deleted, by whom if not you, and how long it has left", () => {
    const now = FIXTURE_NOW;
    expect(daysLeft("2026-12-13T12:00:00Z", now)).toBe(27);
    const reel = {
      kind: "file" as const,
      id: "vv_goareel0",
      driveId: V,
      name: "Goa reel.mp4",
      originalFilename: "Goa reel.mp4",
      size: 1,
      mimeType: "video/mp4",
      pieces: 1,
      sha256: "",
      folderId: null,
      folderPath: "",
      addedAt: "2026-12-14T20:00:00Z",
      uploader: FIXTURE_USERS.priya,
      starred: false,
      canEdit: true,
      trashedAt: "2026-12-15T11:00:00Z",
      trashedBy: FIXTURE_USERS.priya.id,
    };
    expect(trashText(reel, A.id, now)).toMatch(/^Deleted .+ by Priya · gone in 29 days$/);
    expect(trashText({ ...reel, trashedBy: A.id }, A.id, now)).not.toMatch(/ by /);
  });

  it("puts Restore on each row, and names the deleter in the row", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ route: { view: "trash" } });
    const trash = await findList(/Trash/);
    expect(within(trash).getByRole("columnheader", { name: /Deleted/ })).toBeInTheDocument();
    expect(await within(trash).findByText(/by Priya · gone in 29 days/)).toBeInTheDocument();
    expect(within(trash).getByText(/^Deleted 13 Dec · gone in 27 days$/)).toBeInTheDocument();
    await user.click(within(trash).getByRole("button", { name: "Restore Old draft.docx" }));
    expect((await screen.findAllByText(/Restored “Old draft.docx”/)).length).toBeGreaterThan(0);
    expect(backend.snapshot().files.find((f) => f.id === "vv_olddraft")?.trashedAt ?? null).toBeNull();
  });

  it("Empty Trash counts what's inside the folders too", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "trash" } });
    await findList(/Trash/);
    await user.click(screen.getByRole("button", { name: /Empty Trash/ }));
    const ask = await screen.findByRole("alertdialog");
    expect(within(ask).getByText(/^1 folder with 1 file inside, and 2 files will be deleted for good/)).toBeInTheDocument();
  });

  it("says so when Undo can't put things back", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive();
    const grid = await findList("Files in Session 1");
    await user.click(within(grid).getByText("Act 6.mp4"));
    await user.keyboard("{Delete}");
    const undo = (await screen.findAllByRole("button", { name: "Undo" }))[0];
    backend.failNext("restore", new DriveError("Service unavailable", 500));
    await user.click(undo as HTMLElement);
    expect((await screen.findAllByText(/Couldn't undo, so it's still in Trash. Service unavailable/)).length).toBeGreaterThan(0);
  });

  it("the rail keeps its shape in Trash: the last drive, All files and its folders, nothing current, no skeleton", async () => {
    renderDrive({ route: { view: "trash" } });
    await findList(/Trash/);
    const rail = screen.getByRole("complementary", { name: "Drives and folders" });
    const allFiles = await within(rail).findByRole("link", { name: "All files" });
    expect(allFiles).not.toHaveAttribute("aria-current");
    expect(within(rail).getByRole("link", { name: /^Trash/ })).toHaveAttribute("aria-current", "page");
    expect(await within(rail).findByRole("tree")).toBeInTheDocument();
    expect(rail.querySelector(".is-loading")).toBeNull();
  });
});

describe("a change while a list loads", () => {
  /** A load that lands when told to. */
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("loads again: what the running load brings may be from before the change", async () => {
    const store = new DriveStore();
    const first = deferred<string[]>();
    const loading = store.load("list:folder:sp_a:", () => first.promise);
    // the desktop: a rename's Files event says "changed" while the list waits on the server
    store.invalidate();
    first.resolve(["e2e-upload.bin"]);
    await loading;
    expect(store.get("list:folder:sp_a:")).toMatchObject({ data: ["e2e-upload.bin"], stale: true, loading: false });
    // the next load is a new one, not the one that just landed
    await store.load("list:folder:sp_a:", async () => ["e2e-moved.bin"]);
    expect(store.get("list:folder:sp_a:")).toMatchObject({ data: ["e2e-moved.bin"], stale: false });
  });

  it("a change before a load, or none at all, doesn't load twice", async () => {
    const store = new DriveStore();
    await store.load("drives", async () => [1]);
    expect(store.get("drives")?.stale).toBe(false);
    store.invalidate();
    expect(store.get("drives")?.stale).toBe(true);
    await store.load("drives", async () => [2]);
    expect(store.get("drives")).toMatchObject({ data: [2], stale: false });
  });

  it("a failed load with a change meanwhile tries once more", async () => {
    const store = new DriveStore();
    const first = deferred<number[]>();
    const loading = store.load("drives", () => first.promise);
    store.invalidate();
    first.reject(new DriveError("Something broke", 500));
    await loading;
    expect(store.get("drives")).toMatchObject({ stale: true, loading: false });
    await store.load("drives", () => Promise.reject(new DriveError("Something broke", 500)));
    expect(store.get("drives")?.stale).toBe(false); // no change this time: it waits for Try again
  });
});

describe("failed loads say so instead of waiting forever", () => {
  it("drives: an error in the rail and the view, and Try again loads them", async () => {
    const user = userEvent.setup();
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    backend.failNext("drives", new DriveError("Something broke", 500));
    renderDrive({ backend, route: { view: "drive", path: [] } });
    expect(await screen.findByText("Your drives didn't load")).toBeInTheDocument();
    expect(screen.getByText("Drives didn't load")).toBeInTheDocument();
    expect(screen.getByText("Something broke")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await findList(/^Files in /)).toBeInTheDocument();
  });

  it("a folder's list: an error with Try again, not an empty folder", async () => {
    const user = userEvent.setup();
    // Only the folder's list fails (Trash's count loads too, and must not take the failure).
    class Flaky extends FakeBackend {
      fails = 1;
      override list(place: Place) {
        if (place.view === "folder" && this.fails-- > 0) return Promise.reject(new DriveError("Something broke", 500));
        return super.list(place);
      }
    }
    renderDrive({ backend: new Flaky({ now: FIXTURE_NOW }) });
    expect(await screen.findByText("“Session 1” didn't load")).toBeInTheDocument();
    expect(screen.queryByText("This folder is empty")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Act 1.mp4")).toBeInTheDocument();
  });
});

describe("Move, from views that span drives", () => {
  it("refuses a selection from two drives, even when every item is yours", async () => {
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    const mine = (await backend.list({ view: "folder", driveId: V, folderId: null })).files[0];
    expect(mine?.canEdit).toBe(true);
    if (!mine) return;
    expect(cantMove([mine])).toBeUndefined();
    expect(cantMove([mine, { ...mine, id: "vv_elsewhere", driveId: "sp_familyphoto1" }])).toMatch(/different drives/);
    expect(cantMove([{ ...mine, canEdit: false }])).toMatch(/uploader/);
  });

  it("is off, with the reason, when the selection is in more than one drive", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "starred" } });
    const list = await findList(/Starred/);
    await within(list).findByText("Wedding film.mp4");
    act(() => list.focus());
    await user.keyboard("{Control>}a{/Control}");
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    const move = within(bar).getByRole("button", { name: /^Move$/ });
    expect(move).toHaveAttribute("aria-disabled", "true");
    await user.click(move);
    expect(screen.queryByRole("dialog", { name: /Move/ })).not.toBeInTheDocument();
  });
});

describe("the address bar (F4 on the website)", () => {
  it("prefers this drive's folders over a friend's drive with the same name", async () => {
    const user = userEvent.setup();
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    await backend.createFolder({ driveId: V, folderId: null }, "Film Night");
    const { nav } = renderDrive({ backend, route: { view: "drive", driveId: V, path: [] } });
    await findList(/^Files in /);
    await user.keyboard("{F4}");
    const box = await screen.findByRole("textbox", { name: "Location" });
    await user.clear(box);
    await user.type(box, "Film Night{Enter}");
    await waitFor(() => expect(nav().route).toMatchObject({ view: "drive", driveId: V, path: ["Film Night"] }));
  });
});

describe("search highlight", () => {
  it("marks the right letters when lower-casing changes a name's length", () => {
    expect(findIgnoringCase("İstanbul notes", "NOTES")).toEqual([9, 14]);
    expect(findIgnoringCase("\u0130stanbul", "\u0069\u0307st")).toEqual([0, 3]);
    const { container } = render(<span>{highlight("İstanbul notes.txt", "notes")}</span>);
    expect(container.querySelector("mark")?.textContent).toBe("notes");
  });
});
