import { FakeBackend, FIXTURE_NOW } from "@discvault/drive";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { entries, findList, noPickers, renderDrive, selectedNames, session1, V } from "./helpers";

describe("the drive", () => {
  it("opens a folder by its path: breadcrumbs, the title, the numbers and the acts", async () => {
    renderDrive();
    const grid = await findList("Files in Session 1");
    expect(within(grid).getByText("Act 1.mp4")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Session 1" })).toBeInTheDocument();
    const crumbs = screen.getByRole("navigation", { name: /location|breadcrumb/i });
    expect(within(crumbs).getByText("The Series")).toBeInTheDocument();
    expect(within(crumbs).getByText("Book 1")).toBeInTheDocument();
  });

  it("click and Ctrl+click select; the selection bar counts them and Esc clears", async () => {
    const user = userEvent.setup();
    renderDrive();
    const grid = await findList("Files in Session 1");
    await user.click(within(grid).getByText("Act 2.mp4"));
    await user.keyboard("{Control>}");
    await user.click(within(grid).getByText("Act 5.mp4"));
    await user.keyboard("{/Control}");
    expect(selectedNames(grid)).toEqual(["Act 2.mp4", "Act 5.mp4"]);
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    expect(within(bar).getByText("2 selected")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(selectedNames(grid)).toEqual([]);
    expect(screen.queryByRole("toolbar", { name: "Selection" })).not.toBeInTheDocument();
  });

  it("the selection clears when you open another folder", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive({ scene: { selected: ["file:vv_b1s1a1"] } });
    const grid = await findList("Files in Session 1");
    expect(selectedNames(grid)).toEqual(["Act 1.mp4"]);
    act(() => nav().go({ view: "drive", driveId: V, path: ["The Series", "Book 1", "Session 2"] }));
    const next = await findList("Files in Session 2");
    expect(selectedNames(next)).toEqual([]);
    act(() => nav().back?.());
    const back = await findList("Files in Session 1");
    expect(selectedNames(back)).toEqual([]);
    expect(user).toBeTruthy();
  });

  it("F2 renames: the name is selected without the extension, Enter saves", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive();
    const grid = await findList("Files in Session 1");
    await user.click(within(grid).getByText("Act 3.mp4"));
    await user.keyboard("{F2}");
    const dialog = await screen.findByRole("dialog", { name: "Rename file" });
    const input = within(dialog).getByLabelText("Name") as HTMLInputElement;
    expect(input.value).toBe("Act 3.mp4");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
    await user.keyboard("Act 3 (final){Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rename file" })).not.toBeInTheDocument());
    expect(await within(grid).findByText("Act 3 (final).mp4")).toBeInTheDocument();
    expect(backend.snapshot().files.find((f) => f.id === "vv_b1s1a3")?.name).toBe("Act 3 (final).mp4");
  });

  it("rename refuses a folder name that's already here, and says so", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "drive", driveId: V, path: ["The Series"] } });
    const grid = await findList("Files in The Series");
    await user.click(within(grid).getByText("Book 1"));
    await user.keyboard("{F2}");
    const dialog = await screen.findByRole("dialog", { name: "Rename folder" });
    const input = within(dialog).getByLabelText("Name");
    await user.clear(input);
    await user.type(input, "book 2{Enter}");
    expect(await within(dialog).findByText(/already here/i)).toBeInTheDocument();
  });

  it("Del moves to Trash with Undo; Trash restores it", async () => {
    const user = userEvent.setup();
    const { nav, backend } = renderDrive();
    const grid = await findList("Files in Session 1");
    await user.click(within(grid).getByText("Act 6.mp4"));
    await user.keyboard("{Delete}");
    await waitFor(() => expect(within(grid).queryByText("Act 6.mp4")).not.toBeInTheDocument());
    expect((await screen.findAllByText(/Moved “Act 6.mp4” to Trash/)).length).toBeGreaterThan(0);
    expect(backend.snapshot().files.find((f) => f.id === "vv_b1s1a6")?.trashedAt).toBeTruthy();

    act(() => nav().go({ view: "trash" }));
    const trash = await findList(/Trash/);
    await user.click(await within(trash).findByText("Act 6.mp4"));
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    await user.click(within(bar).getByRole("button", { name: /Restore/ }));
    await waitFor(() => expect(within(trash).queryByText("Act 6.mp4")).not.toBeInTheDocument());
    expect(backend.snapshot().files.find((f) => f.id === "vv_b1s1a6")?.trashedAt ?? null).toBeNull();
  });

  it("Delete forever asks first; Empty Trash empties it", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ route: { view: "trash" } });
    const trash = await findList(/Trash/);
    await user.click(await within(trash).findByText("Old draft.docx"));
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    await user.click(within(bar).getByRole("button", { name: /Delete forever/ }));
    const ask = await screen.findByRole("alertdialog");
    await user.click(within(ask).getByRole("button", { name: /Delete forever/ }));
    await waitFor(() => expect(within(trash).queryByText("Old draft.docx")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /Empty Trash/ }));
    const ask2 = await screen.findByRole("alertdialog");
    await user.click(within(ask2).getByRole("button", { name: /Empty Trash/ }));
    expect((await screen.findAllByText(/Trash is empty/)).length).toBeGreaterThan(0);
    const left = await backend.list({ view: "trash" });
    expect(left.files.length + left.folders.length).toBe(0);
  });

  it("right-click shows the menu: Download, Rename, Move, Star, Copy link, Trash", async () => {
    const user = userEvent.setup();
    renderDrive();
    const grid = await findList("Files in Session 1");
    await user.pointer({ keys: "[MouseRight]", target: within(grid).getByText("Act 3.mp4") });
    const menu = await screen.findByRole("menu");
    for (const name of [/^Download/, /^Rename/, /^Move…/, /^Star/, /^Copy link/, /^Move to Trash/]) {
      expect(within(menu).getByRole("menuitem", { name })).toBeInTheDocument();
    }
    await user.click(within(menu).getByRole("menuitem", { name: /^Star/ }));
    expect((await screen.findAllByText(/Starred “Act 3.mp4”/)).length).toBeGreaterThan(0);
  });

  it("Move dialog: pick a folder in the tree and move the selection there", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive();
    const grid = await findList("Files in Session 1");
    await user.click(within(grid).getByText("Act 7.mp4"));
    await user.keyboard("{Control>}");
    await user.click(within(grid).getByText("Act 8.mp4"));
    await user.keyboard("{/Control}");
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    await user.click(within(bar).getByRole("button", { name: /^Move$/ }));
    const dialog = await screen.findByRole("dialog", { name: "Move 2 files" });
    const go = within(dialog).getByRole("button", { name: /Move here/ });
    expect(go).toHaveAttribute("aria-disabled", "true");
    // Session 1 itself: "already there"
    await within(dialog).findByRole("treeitem", { name: /^Session 1/ });
    await user.click(within(dialog).getByText("Session 1"));
    expect(within(dialog).getByText(/already in/)).toBeInTheDocument();
    await user.click(within(dialog).getByText("Session 2"));
    await user.click(within(dialog).getByRole("button", { name: "Move to Session 2" }));
    await waitFor(() => expect(within(grid).queryByText("Act 7.mp4")).not.toBeInTheDocument());
    const moved = backend.snapshot().files.filter((f) => f.id === "vv_b1s1a7" || f.id === "vv_b1s1a8");
    expect(moved.map((f) => f.folderId)).toEqual(["fo_b1s2", "fo_b1s2"]);
  });

  it("New folder (Shift+F on the website) makes it here and opens nothing else", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ route: { view: "drive", driveId: V, path: ["The Series"] } });
    await findList("Files in The Series");
    await user.keyboard("{Shift>}F{/Shift}");
    const dialog = await screen.findByRole("dialog", { name: "New folder" });
    const name = within(dialog).getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Book 6{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New folder" })).not.toBeInTheDocument());
    expect(backend.snapshot().folders.some((f) => f.parentId === "fo_series" && f.name === "Book 6")).toBe(true);
    // the list shows it: 5 books and the new one (plus the header row)
    await waitFor(async () => expect(await findList("Files in The Series")).toHaveAttribute("aria-rowcount", "7"));
  });

  it("an empty folder says what to do next", async () => {
    renderDrive({ route: { view: "drive", driveId: V, path: ["Backups", "Old phone"] } });
    expect(await screen.findByText("This folder is empty")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Upload/ }).length).toBeGreaterThan(0);
  });

  it("a folder that isn't there says so, with a way out", async () => {
    renderDrive({ route: { view: "drive", driveId: V, path: ["The Series", "Book 9"] } });
    expect(await screen.findByText("“Book 9” isn't here")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Search for it/ })).toBeInTheDocument();
  });
});

describe("upload a folder", () => {
  it("shows the tree with counts and size before anything goes up, then uploads into the folder picked", async () => {
    const user = userEvent.setup();
    const picked = entries("Book 6", 1, 2, 3);
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    renderDrive({ backend, route: { view: "drive", driveId: V, path: ["The Series"] }, pickers: noPickers(picked) });
    await findList("Files in The Series");
    await user.keyboard("{Alt>}{Shift>}U{/Shift}{/Alt}");
    const dialog = await screen.findByRole("dialog", { name: "Upload “Book 6”" });
    expect(within(dialog).getAllByText(/6 files/).length).toBeGreaterThan(0);
    // Book 6, Book 1 and two sessions: the top folder counts, the same in the subtitle, the tile and the root row.
    expect(within(dialog).getByText("4 folders, 6 files, with every folder kept as it is.")).toBeInTheDocument();
    expect(within(dialog).getAllByText("4 folders, 6 files")).toHaveLength(1);
    expect(within(dialog).getByText("folders").previousElementSibling?.textContent).toBe("4");
    const tree = within(dialog).getByRole("tree", { name: "What will go up" });
    expect(within(tree).getByRole("treeitem", { name: /^Session 1/ })).toBeInTheDocument();
    expect(within(tree).getByRole("treeitem", { name: /^Session 2/ })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Upload 6 files" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Upload “Book 6”" })).not.toBeInTheDocument());
    await act(() => backend.whenIdle());
    const snap = backend.snapshot();
    const up = snap.files.filter((f) => f.folderPath.startsWith("The Series/Book 6/"));
    expect(up).toHaveLength(6);
    expect(new Set(up.map((f) => f.folderPath))).toEqual(new Set(["The Series/Book 6/Book 1/Session 1", "The Series/Book 6/Book 1/Session 2"]));
  });

  it("says no politely in a drive you can only download from", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "drive", driveId: "sp_filmnight001", path: [] }, pickers: noPickers(entries("X", 1)) });
    await findList(/^Files in /);
    await user.keyboard("{Alt>}{Shift>}U{/Shift}{/Alt}");
    expect((await screen.findAllByText(/Uploading needs a channel of yours/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("search everything (Ctrl+K)", () => {
  it("finds folders and files, and Enter opens the folder", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive({ route: { view: "drive", driveId: V, path: [] } });
    await findList(/^Files in /);
    await user.keyboard("{Control>}k{/Control}");
    const box = await screen.findByRole("combobox", { name: /Search files, folders/ });
    await user.type(box, "session 3");
    const list = screen.getByRole("listbox", { name: "Results" });
    const folders = await within(list).findByRole("group", { name: "Folders" });
    expect(within(folders).getAllByRole("option").length).toBeGreaterThan(0);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("combobox", { name: /Search files, folders/ })).not.toBeInTheDocument());
    const r = nav().route;
    expect(r.view === "drive" && r.path[r.path.length - 1]).toBe("Session 3");
  });

  it("finds settings and actions by other words: “dark mode” switches the theme", async () => {
    const user = userEvent.setup();
    const { container } = renderDrive({ route: { view: "drive", driveId: V, path: [] } });
    await findList(/^Files in /);
    await user.keyboard("{Control>}k{/Control}");
    const box = await screen.findByRole("combobox", { name: /Search files, folders/ });
    await user.type(box, "dark mode");
    const settings = await within(screen.getByRole("listbox")).findByRole("group", { name: "Settings" });
    await user.click(within(settings).getByRole("option", { name: /Dark theme/ }));
    await waitFor(() => expect(container.querySelector('[data-theme="dark"]')).not.toBeNull());
  });

  it("Esc closes it and gives focus back", async () => {
    const user = userEvent.setup();
    renderDrive();
    await findList("Files in Session 1");
    await user.keyboard("{Control>}k{/Control}");
    await screen.findByRole("combobox", { name: /Search files, folders/ });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("combobox", { name: /Search files, folders/ })).not.toBeInTheDocument());
  });
});

describe("connecting", () => {
  it("says Connecting… while the server wakes, and never blocks the screen", async () => {
    const backend = new FakeBackend({ now: FIXTURE_NOW, wakeAfterMs: 60_000 });
    renderDrive({ backend, route: session1 });
    expect(await screen.findByText(/Connecting/)).toBeInTheDocument();
    // The shell is there to use: search and the rail, not a spinner over everything.
    expect(screen.getByRole("button", { name: /Search/ })).toBeInTheDocument();
    act(() => backend.setConnection("connected"));
    expect(await findList("Files in Session 1")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Connecting/)).not.toBeInTheDocument());
  });
});

describe("first run", () => {
  it("signed out: the welcome screen with the three steps", async () => {
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    await backend.signOut();
    renderDrive({ backend, route: { view: "drive", path: [] } });
    expect((await screen.findAllByText(/Sign in with Discord/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Connect a channel/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Upload your first file/).length).toBeGreaterThan(0);
  });

  it("signed out on a folder link: Sign in comes back to that folder", async () => {
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    await backend.signOut();
    const asked: string[] = [];
    const signInFor = (href: string) => {
      asked.push(href);
      return `/api/auth/login?next=${encodeURIComponent(href)}`;
    };
    renderDrive({ backend, route: { view: "drive", driveId: V, path: ["The Series", "Book 1"] }, links: { signIn: "/api/auth/login", signInFor } });
    const link = await screen.findByRole("link", { name: "Sign in with Discord" });
    const here = `/drive/${V}/The%20Series/Book%201`;
    expect(asked[asked.length - 1]).toBe(here);
    expect(link.getAttribute("href")).toBe(`/api/auth/login?next=${encodeURIComponent(here)}`);
  });

  it("signed out, with no page-aware link from the host: the plain sign-in", async () => {
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    await backend.signOut();
    renderDrive({ backend, route: { view: "drive", driveId: V, path: ["The Series"] } });
    expect((await screen.findByRole("link", { name: "Sign in with Discord" })).getAttribute("href")).toBe("/login");
  });
});

describe("sharing", () => {
  it("People lists members; Invite makes a link", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "drive", driveId: V, path: [] }, scene: { dialog: { kind: "members", driveId: V } } });
    const people = await screen.findByRole("dialog", { name: /People in/ });
    await within(people).findByText(/\(you\)/);
    await user.click(within(people).getByRole("button", { name: "Invite people" }));
    const invite = await screen.findByRole("dialog", { name: /Invite people to/ });
    await user.click(within(invite).getByRole("button", { name: "Make a link" }));
    const field = (await within(invite).findByLabelText("Send this link")) as HTMLInputElement;
    expect(field.value).toMatch(/\/join\//);
  });
});
