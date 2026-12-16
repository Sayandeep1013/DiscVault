import { DRIVE_IDS } from "@discvault/drive";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { findList, renderDrive, V } from "./helpers";

describe("nothing in sharing happens on one click", () => {
  it("Remove asks in the row; Cancel keeps them, Remove removes", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ route: { view: "drive", driveId: V, path: [] }, scene: { dialog: { kind: "members", driveId: V } } });
    const dialog = await screen.findByRole("dialog", { name: /People in Sayan's vault/ });
    const spy = vi.spyOn(backend, "removeMember");
    await user.click(await within(dialog).findByRole("button", { name: "Remove Rohit Das" }));
    expect(spy).not.toHaveBeenCalled();
    const ask = within(dialog).getByRole("group", { name: /Remove Rohit Das\?/ });
    expect(within(ask).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(spy).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Remove Rohit Das" }));
    await user.click(within(within(dialog).getByRole("group", { name: /Remove Rohit Das\?/ })).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
  });

  it("Leave asks first", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ route: { view: "drive", driveId: DRIVE_IDS.film, path: [] }, scene: { dialog: { kind: "members", driveId: DRIVE_IDS.film } } });
    const dialog = await screen.findByRole("dialog", { name: /People in Film Night/ });
    const spy = vi.spyOn(backend, "removeMember");
    await user.click(await within(dialog).findByRole("button", { name: "Leave Film Night" }));
    expect(spy).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("group", { name: /Leave Film Night\? You'll need a new invite/ })).toBeInTheDocument();
  });

  it("Revoke asks first: a link can't be made again", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ route: { view: "drive", driveId: V, path: [] }, scene: { dialog: { kind: "invite", driveId: V } } });
    const dialog = await screen.findByRole("dialog", { name: /Invite people/ });
    const spy = vi.spyOn(backend, "revokeInvite");
    await user.click(await within(dialog).findByRole("button", { name: "Revoke Kx7Q…" }));
    expect(spy).not.toHaveBeenCalled();
    const ask = within(dialog).getByRole("group", { name: /Revoke it\?/ });
    await user.click(within(ask).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(V, "Kx7Q"));
  });
});

describe("links are links", () => {
  it("the rail's places have real hrefs (new tab, middle-click); a plain click stays in the app", async () => {
    const user = userEvent.setup();
    const { nav } = renderDrive({ route: { view: "drive", driveId: V, path: [] } });
    await findList(/^Files in /);
    const rail = screen.getByRole("complementary", { name: "Drives and folders" });
    const recent = within(rail).getByRole("link", { name: "Recent" });
    expect(recent).toHaveAttribute("href", "/drive/recent");
    expect(within(rail).getByRole("link", { name: "All files" })).toHaveAttribute("href", `/drive/${V}`);
    await user.click(recent);
    expect(nav().route.view).toBe("recent");
  });
});

describe("when copying a link fails", () => {
  it("the link is in a field to copy by hand, not a toast that goes away", async () => {
    const user = userEvent.setup();
    // user-event puts a clipboard on navigator; this one refuses, as a browser without permission does.
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    renderDrive();
    const grid = await findList("Files in Session 1");
    await user.click(within(grid).getByText("Act 2.mp4"));
    await user.click(within(screen.getByRole("toolbar", { name: "Selection" })).getByRole("button", { name: "Copy link" }));
    const dialog = await screen.findByRole("dialog", { name: /Copy the link to “Act 2.mp4”/ });
    const field = within(dialog).getByRole("textbox", { name: "Link" });
    expect((field as HTMLInputElement).value).toMatch(/\/drive\/.*Session%201\?file=vv_b1s1a2$/);
    expect(field).toHaveAttribute("readonly");
  });
});
