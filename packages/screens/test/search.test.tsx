import { hrefOf, routeFromSegments, type SearchRoute, segmentsFromPathname } from "../src";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { findList, renderDrive, session1, V } from "./helpers";

const openPalette = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.keyboard("{Control>}k{/Control}");
  return screen.findByRole("combobox", { name: /Search files, folders/ });
};
const options = () => within(screen.getByRole("listbox", { name: "Results" })).getAllByRole("option");
const activeOption = () => options().find((o) => o.getAttribute("aria-selected") === "true");

describe("Ctrl+K goes in the order you see", () => {
  it("before typing: recent files and places, the first one active; Down goes to the next one drawn", async () => {
    const user = userEvent.setup();
    renderDrive();
    await findList("Files in Session 1");
    await openPalette(user);
    const list = screen.getByRole("listbox", { name: "Results" });
    expect(within(list).queryByRole("group", { name: "Actions" })).not.toBeInTheDocument();
    expect(within(list).getByRole("group", { name: "Go to" })).toBeInTheDocument();
    const drawn = options();
    expect(activeOption()).toBe(drawn[0]);
    await user.keyboard("{ArrowDown}");
    expect(activeOption()).toBe(drawn[1]);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(activeOption()).toBe(drawn[3]);
  });

  it("typing: the arrows follow the groups as drawn", async () => {
    const user = userEvent.setup();
    renderDrive();
    await findList("Files in Session 1");
    const box = await openPalette(user);
    await user.type(box, "s");
    await within(screen.getByRole("listbox", { name: "Results" })).findByRole("group", { name: "Folders" });
    const drawn = options();
    for (let i = 0; i < Math.min(drawn.length, 12); i++) {
      expect(activeOption()).toBe(drawn[i]);
      await user.keyboard("{ArrowDown}");
    }
  });
});

describe("search results", () => {
  it("“See all results” opens a list with a Location column; Type and Where filter it", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive();
    await findList("Files in Session 1");
    const box = await openPalette(user);
    await user.type(box, "act 1");
    // jsdom lays <mark> out as a block, so the name has spaces around the marked words.
    const results = screen.getByRole("listbox", { name: "Results" });
    await user.click(await within(results).findByRole("option", { name: /See all results for “\s*act 1\s*”/ }, { timeout: 4000 }));
    const grid = await screen.findByRole("grid", { name: "Results for act 1" }, { timeout: 4000 });
    expect(within(grid).getByRole("columnheader", { name: "Location" })).toBeInTheDocument();
    expect(await within(grid).findAllByText("Act 1.mp4")).not.toHaveLength(0);
    expect(within(grid).getAllByText(/^Sayan's vault \/ The Series \/ Book \d \/ Session \d$/).length).toBeGreaterThan(1);
    expect(screen.getByRole("heading", { level: 1, name: "Results for “act 1”" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Type: Any type" }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "Folders" }));
    await waitFor(() => expect(nav().route).toMatchObject({ view: "search", q: "act 1", type: "folder" }));
    expect(await screen.findByText("Nothing found")).toBeInTheDocument();
  });

  it("“Search in” this folder keeps to it", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive();
    await findList("Files in Session 1");
    const box = await openPalette(user);
    await user.type(box, "act");
    await user.click(await within(screen.getByRole("listbox", { name: "Results" })).findByRole("option", { name: /Search in “Session 1”/ }, { timeout: 4000 }));
    // Every act in Session 1, though the drive has 320 of them (more than the server's top 200).
    const grid = await screen.findByRole("grid", { name: "Results for act" }, { timeout: 4000 });
    await waitFor(() => expect(within(grid).getAllByText(/^Act \d\.mp4$/)).toHaveLength(8));
    expect(nav().route).toMatchObject({ view: "search", driveId: V, path: session1.view === "drive" ? session1.path : [] });
    await user.click(screen.getByRole("button", { name: "In Session 1" }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "Everywhere" }));
    await waitFor(() => expect(within(grid).getAllByText(/^Act \d\.mp4$/).length).toBeGreaterThan(8));
  });

  it("double-click on a result shows it in Details, like everywhere else", async () => {
    const user = userEvent.setup();
    renderDrive({ route: { view: "search", q: "wedding" } });
    const grid = await findList("Results for wedding");
    await user.dblClick(await within(grid).findByText("Wedding film.mp4"));
    expect(within(screen.getByRole("complementary", { name: "Details" })).getByRole("heading", { name: "Wedding film.mp4" })).toBeInTheDocument();
  });

  it("has a real URL: /drive/search?q=…&type=…&in=…", () => {
    const r: SearchRoute = { view: "search", q: "act 1", type: "video", driveId: V, path: ["The Series", "Book 1"] };
    const href = hrefOf(r);
    expect(href.startsWith("/drive/search?q=act+1&type=video&in=")).toBe(true);
    const url = new URL(href, "https://x.test");
    expect(routeFromSegments(segmentsFromPathname(url.pathname), null, url.searchParams)).toEqual(r);
  });
});
