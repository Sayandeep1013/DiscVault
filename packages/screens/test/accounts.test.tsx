import { DRIVE_IDS, FakeBackend, FIXTURE_NOW, FIXTURE_USERS } from "@discvault/drive";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { findList, renderDrive, V } from "./helpers";

const P = DRIVE_IDS.family;
const two = () => new FakeBackend({ now: FIXTURE_NOW, signedIn: "all" });
const rail = () => screen.getByRole("complementary", { name: "Drives and folders" });

describe("accounts (T4)", () => {
  it("one account on a one-account backend (the website): no switcher, no All accounts, no Open as", async () => {
    renderDrive({ route: { view: "drive", driveId: P, path: [] } });
    await findList("Files in Family photos");
    expect(within(rail()).queryByRole("button", { name: /Switch account/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open as/ })).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Sayan: account/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByText("All accounts")).not.toBeInTheDocument();
    expect(within(menu).queryByText("Add another account")).not.toBeInTheDocument();
    expect(within(menu).getByText("Signed in as Sayan")).toBeInTheDocument();
  });

  it("the website (one account): never loads the accounts list, and /drive/all goes to your files", async () => {
    const backend = new FakeBackend({ now: FIXTURE_NOW });
    let calls = 0;
    const real = backend.accounts.bind(backend);
    backend.accounts = () => {
      calls++;
      return real();
    };
    const { nav } = renderDrive({ backend, route: { view: "all" } });
    await waitFor(() => expect(nav().route).toEqual({ view: "drive", path: [] }));
    await findList();
    // A change refetches lists; it must not ask for the accounts.
    await act(() => backend.star([{ kind: "file", id: "vv_b1s1a1" }], true));
    await act(async () => {});
    expect(calls).toBe(0);
  });

  it("a backend that holds several, with one signed in: the switcher offers Add another account, and it signs Priya in", async () => {
    const user = userEvent.setup();
    const backend = new FakeBackend({ now: FIXTURE_NOW, capabilities: { multiAccount: true } });
    renderDrive({ backend });
    await findList("Files in Session 1");
    await user.click(within(rail()).getByRole("button", { name: /Account: Sayan/ }));
    const menu = await screen.findByRole("menu", { name: "Accounts" });
    expect(within(menu).queryByText("All accounts")).not.toBeInTheDocument();
    await user.click(within(menu).getByRole("menuitem", { name: /Add another account/ }));
    // The toast (it's also read out, so the words are there twice).
    expect((await screen.findAllByText(/Signed in as Priya/)).length).toBeGreaterThan(0);
    await waitFor(() => expect(within(rail()).getByRole("button", { name: /Account: Priya/ })).toBeInTheDocument());
    expect((await backend.accounts()).map((a) => a.name)).toEqual(["Sayan", "Priya"]);
  });

  it("switches account from the sidebar: the drives become Priya's", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive({ backend: two() });
    await findList("Files in Session 1");
    await user.click(within(rail()).getByRole("button", { name: /Account: Sayan/ }));
    const menu = await screen.findByRole("menu", { name: "Accounts" });
    expect(within(menu).getByRole("menuitemcheckbox", { name: /Sayan/ })).toHaveAttribute("aria-checked", "true");
    await user.click(within(menu).getByRole("menuitemcheckbox", { name: /Priya/ }));
    await waitFor(() => expect(within(rail()).getByRole("button", { name: /Account: Priya/ })).toBeInTheDocument());
    // Priya lands on her own drive; Film Night (Sayan's only) isn't in her list.
    await waitFor(() => expect(nav().route).toEqual({ view: "drive", driveId: P, path: [] }));
    await findList("Files in Family photos");
    await user.click(within(rail()).getByRole("button", { name: /Family photos/ }));
    const drives = await screen.findByRole("menu", { name: "Drives" });
    expect(within(drives).queryByText("Film Night")).not.toBeInTheDocument();
    expect(within(drives).getByText("Sayan's vault")).toBeInTheDocument();
  });

  it("All accounts: drives once each, with whose they are; Recent and Starred from both, tagged", async () => {
    renderDrive({ backend: two(), route: { view: "all" } });
    expect(await screen.findByRole("heading", { level: 1, name: "All accounts" })).toBeInTheDocument();
    const drives = await screen.findByRole("region", { name: /^Drives/ });
    const cards = within(drives).getAllByRole("button", { name: /files ·/ });
    expect(cards.map((c) => within(c).getByText(/./, { selector: "b" }).textContent)).toEqual(["Sayan's vault", "Film Night", "Family photos"]);
    // Family photos is Priya's; both accounts can open it, so it offers Open as.
    const family = cards[2]?.closest(".dv-drivecard") as HTMLElement;
    expect(within(family).getByText("Priya")).toBeInTheDocument();
    expect(within(family).getByRole("button", { name: /Open as/ })).toBeInTheDocument();
    const film = cards[1]?.closest(".dv-drivecard") as HTMLElement;
    expect(within(film).queryByRole("button", { name: /Open as/ })).not.toBeInTheDocument();

    const recent = screen.getByRole("region", { name: /^Recent/ });
    const rows = within(recent).getAllByRole("button");
    const names = rows.map((r) => within(r).getByText(/./, { selector: "b" }).textContent);
    expect(names.slice(0, 3)).toEqual(["Act 1.mp4", "Holi.jpg", "Wedding film.mp4"]);
    expect(within(rows[1] as HTMLElement).getByText("Priya")).toBeInTheDocument();
    expect(within(rows[0] as HTMLElement).getByText("Sayan")).toBeInTheDocument();
    const starred = screen.getByRole("region", { name: /^Starred/ });
    expect(within(starred).getByText("Grandma 80.jpg")).toBeInTheDocument();
    expect(within(starred).getByText("Wedding film.mp4")).toBeInTheDocument();
  });

  it("opening a row from the other account switches to it and opens the file's folder", async () => {
    const user = userEvent.setup();
    const { nav, backend } = renderDrive({ backend: two(), route: { view: "all" } });
    const recent = await screen.findByRole("region", { name: /^Recent/ });
    await user.click(within(recent).getByText("Holi.jpg"));
    await waitFor(() => expect(nav().route).toEqual({ view: "drive", driveId: P, path: [], select: "vv_fam0003" }));
    expect((await backend.me())?.name).toBe("Priya");
    await findList("Files in Family photos");
  });

  it("Open as…: Family photos the way Priya sees it, with a banner and the way back", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ backend: two(), route: { view: "drive", driveId: V, path: ["The Series"] } });
    await findList("Files in The Series");
    // In his own vault, Sayan can change everything.
    await user.click(await screen.findByRole("button", { name: /Open as/ }));
    await user.click(await screen.findByRole("menuitem", { name: /Priya/ }));
    const banner = (await screen.findByText(/You're seeing/)).closest("[role=status]") as HTMLElement;
    expect(banner).toHaveTextContent(/You're seeing Sayan's vault as Priya/);
    expect((await backend.me())?.id).toBe(FIXTURE_USERS.priya.id);
    // As Priya, Sayan's files can't be moved or deleted.
    const grid = await findList("Files in The Series");
    await user.click(within(grid).getByText("Book 1"));
    const bar = await screen.findByRole("toolbar", { name: "Selection" });
    expect(within(bar).getByRole("button", { name: /Move to Trash/ })).toHaveAttribute("aria-disabled", "true");
    await user.click(within(banner).getByRole("button", { name: "Back to Sayan" }));
    await waitFor(() => expect(screen.queryByText(/You're seeing/)).not.toBeInTheDocument());
    expect((await backend.me())?.name).toBe("Sayan");
  });

  it("signs out of one account after asking; the other stays", async () => {
    const user = userEvent.setup();
    const backend = two();
    renderDrive({ backend });
    await findList("Files in Session 1");
    await user.click(within(rail()).getByRole("button", { name: /Account: Sayan/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Sign out of Sayan" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Sign out of Sayan?" }).catch(() => screen.getByRole("dialog", { name: "Sign out of Sayan?" }));
    await user.click(within(dialog).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(within(rail()).getByRole("button", { name: /Account: Priya/ })).toBeInTheDocument());
    expect((await backend.accounts()).map((a) => a.name)).toEqual(["Priya"]);
    await act(async () => {});
  });

  it("Ctrl+K finds Switch to Priya, All accounts and Open as", async () => {
    const user = userEvent.setup();
    renderDrive({ backend: two(), route: { view: "drive", driveId: P, path: [] } });
    await findList("Files in Family photos");
    await screen.findByRole("button", { name: /Open as/ });
    await user.keyboard("{Control>}k{/Control}");
    const box = await screen.findByRole("combobox", { name: /Search files/ });
    await user.type(box, "priya");
    expect(await screen.findByRole("option", { name: /Switch to Priya/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Open Family photos as Priya/ })).toBeInTheDocument();
    await user.clear(box);
    await user.type(box, "all accounts");
    expect(await screen.findByRole("option", { name: /All accounts/ })).toBeInTheDocument();
  });
});
