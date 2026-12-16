import { DRIVE_IDS, FakeBackend, type FakeBackendOptions, FIXTURE_NOW } from "@discvault/drive";
import { render, screen, within } from "@testing-library/react";
import { DriveApp, type DriveNav, type HostLinks, type Route, type Scene, useMemoryNav } from "../src";
import type { Pickers, UploadEntry } from "../src/lib/pick";

export const V = DRIVE_IDS.vault;
export const session1: Route = { view: "drive", driveId: V, path: ["The Series", "Book 1", "Session 1"] };

export function noPickers(entries: UploadEntry[] = []): Pickers {
  return { files: async () => entries, folder: async () => entries };
}

/** The whole drive on a FakeBackend, in memory; returns the backend and the live nav. */
export function renderDrive(opts: { route?: Route; scene?: Scene; backend?: FakeBackend | FakeBackendOptions; pickers?: Pickers; links?: HostLinks } = {}) {
  const backend = opts.backend instanceof FakeBackend ? opts.backend : new FakeBackend({ now: FIXTURE_NOW, ...opts.backend });
  const navRef: { current: DriveNav | null } = { current: null };
  function Host() {
    const nav = useMemoryNav(opts.route ?? session1);
    navRef.current = nav;
    return <DriveApp backend={backend} nav={nav} storage={null} theme="light" scene={opts.scene} pickers={opts.pickers ?? noPickers()} links={opts.links} now={() => FIXTURE_NOW} />;
  }
  const result = render(<Host />);
  return { ...result, backend, nav: () => navRef.current as DriveNav };
}

/** The file list on screen (the grid named "Files in …"). */
export async function findList(name: string | RegExp = /^Files in /) {
  return screen.findByRole("grid", { name });
}

export function selectedNames(grid: HTMLElement): string[] {
  return within(grid)
    .getAllByRole("row")
    .filter((r) => r.getAttribute("aria-selected") === "true")
    .map((r) => within(r).getAllByRole("gridcell")[1]?.textContent ?? "");
}

export function entries(root: string, books: number, sessions = 2, acts = 3): UploadEntry[] {
  const out: UploadEntry[] = [];
  for (let b = 1; b <= books; b++)
    for (let s = 1; s <= sessions; s++)
      for (let a = 1; a <= acts; a++)
        out.push({ path: `${root}/Book ${b}/Session ${s}/Act ${a}.mp4`, size: 1024 * 1024 * (10 + a), source: { kind: "file", file: new Blob(["x"]) } });
  return out;
}
