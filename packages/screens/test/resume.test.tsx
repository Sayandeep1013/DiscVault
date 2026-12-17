import { DRIVE_IDS, FakeBackend, FIXTURE_NOW } from "@discvault/drive";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { DriveApp, type HostRequest, useMemoryNav } from "../src";
import { noPickers, renderDrive, session1, V } from "./helpers";

// An upload stopped when the desktop app closed ("paused") says so in words, keeps what it sent,
// and offers Resume (Resume all for several). The host (desktop: a discvault:// link, the status
// line's note) can open Transfers, the Join dialog with a code, or a drive.

const MiB = 1024 * 1024;
const blob = { kind: "file" as const, file: new Blob([]) };
const film = { name: "Project.Hail.Mary.mkv", size: 90 * MiB, folder: "", source: blob };

async function transfersPanel() {
  return screen.findByRole("complementary", { name: "Transfers" });
}

describe("interrupted transfers", () => {
  it("say why they stopped and what they kept, and Resume carries them on", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ scene: { panel: "transfers" } });
    const panel = await transfersPanel();
    act(() => {
      backend.interrupted({ driveId: V, folderId: null }, film, 4);
    });
    const row = await within(panel).findByRole("listitem");
    expect(row).toHaveTextContent("Stopped when DiscVault closed · 4 of 10 pieces sent");
    expect(within(panel).getByRole("note")).toHaveTextContent("Resume carries on from there");
    // one stopped transfer: its own Resume, no Resume all
    expect(within(panel).queryByRole("button", { name: "Resume all" })).not.toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Cancel Project.Hail.Mary.mkv" })).toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: "Resume Project.Hail.Mary.mkv" }));
    await within(row).findByText("Uploaded to the top");
    expect(backend.snapshot().transfers.find((t) => t.name === film.name)?.status).toBe("done");
  });

  it("several: Resume all in the panel's header resumes each one", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ scene: { panel: "transfers" } });
    const panel = await transfersPanel();
    act(() => {
      backend.interrupted({ driveId: V, folderId: null }, film, 4);
      backend.interrupted({ driveId: V, folderId: null }, { ...film, name: "Diary day 1.mp4", size: 20 * MiB }, 1);
    });
    expect(await within(panel).findByRole("note")).toHaveTextContent("DiscVault closed while 2 transfers were moving");
    await user.click(within(panel).getByRole("button", { name: "Resume all" }));
    await waitFor(() => expect(backend.snapshot().transfers.filter((t) => t.status === "done")).toHaveLength(2));
    await waitFor(() => expect(within(panel).queryByRole("button", { name: "Resume all" })).not.toBeInTheDocument());
  });

  it("the top bar and the sidebar point at them while nothing else moves", async () => {
    const { backend } = renderDrive();
    await screen.findByRole("grid", { name: /^Files in / });
    act(() => {
      backend.interrupted({ driveId: V, folderId: null }, film, 4);
    });
    expect(await screen.findByRole("button", { name: "Transfers: 1 stopped, Resume in Transfers" })).toBeInTheDocument();
    expect(screen.getByText("1 transfer stopped. Resume")).toBeInTheDocument();
  });

  it("a failed upload offers Try again and Cancel, in words", async () => {
    const user = userEvent.setup();
    const { backend } = renderDrive({ scene: { panel: "transfers" } });
    const panel = await transfersPanel();
    await act(async () => {
      await backend.upload({ driveId: DRIVE_IDS.film, folderId: null }, [{ name: "x.bin", size: 1, folder: "", source: blob }]);
    });
    const row = await within(panel).findByRole("listitem");
    expect(within(row).getByRole("button", { name: "Try x.bin again" })).toHaveTextContent("Try again");
    await user.click(within(row).getByRole("button", { name: "Cancel x.bin" }));
    await within(row).findByText("Cancelled");
  });
});

/** The drive with a request from the host, which the test can change. */
function renderWithRequests() {
  const backend = new FakeBackend({ now: FIXTURE_NOW });
  const set: { current: (r: HostRequest) => void } = { current: () => {} };
  function Host() {
    const nav = useMemoryNav(session1);
    const [request, setRequest] = useState<HostRequest | null>(null);
    set.current = setRequest;
    return <DriveApp backend={backend} nav={nav} storage={null} theme="light" pickers={noPickers()} request={request} now={() => FIXTURE_NOW} />;
  }
  render(<Host />);
  return { backend, ask: (r: HostRequest) => act(() => set.current(r)) };
}

describe("requests from the host (desktop links)", () => {
  it("join: the Join dialog opens on the invite, looked up already", async () => {
    const { ask } = renderWithRequests();
    await screen.findByRole("grid", { name: /^Files in / });
    ask({ id: 1, kind: "join", code: "BkClub_Join1" });
    const dialog = await screen.findByRole("dialog", { name: "Join Book club?" });
    expect(within(dialog).getByRole("button", { name: "Join" })).toBeInTheDocument();
  });

  it("transfers: the panel opens", async () => {
    const { ask } = renderWithRequests();
    await screen.findByRole("grid", { name: /^Files in / });
    ask({ id: 1, kind: "transfers" });
    expect(await transfersPanel()).toBeInTheDocument();
  });

  it("open: the drive's folder, with the file selected", async () => {
    const { ask } = renderWithRequests();
    await screen.findByRole("grid", { name: /^Files in / });
    ask({ id: 2, kind: "open", route: { view: "drive", driveId: V, path: ["The Series", "Book 2", "Session 1"], select: "vv_b2s1a1" } });
    const grid = await screen.findByRole("grid", { name: "Files in Session 1" });
    await waitFor(() => expect(within(grid).getAllByRole("row").some((r) => r.getAttribute("aria-selected") === "true")).toBe(true));
  });
});
