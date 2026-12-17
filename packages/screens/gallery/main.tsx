import "@discvault/ui/styles.css";
import "../src/screens.css";
import "./gallery.css";
import { DRIVE_IDS, type DriveBackend, DriveError, FakeBackend, type FakeBackendOptions, FIXTURE_NOW } from "@discvault/drive";
import type { Theme } from "@discvault/ui";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { DriveApp, DriveStore, type Route, type Scene, type StorageLike, useMemoryNav } from "../src";
import type { UploadEntry } from "../src/lib/pick";

const V = DRIVE_IDS.vault;
const MB = 1024 * 1024;

/** The series as a folder upload: The Series / Book 1..5 / Session 1..8 / Act 1..8.mp4 (320 files). */
export function seriesEntries(root = "The Series", books = 5): UploadEntry[] {
  const out: UploadEntry[] = [];
  for (let b = 1; b <= books; b++)
    for (let s = 1; s <= 8; s++)
      for (let a = 1; a <= 8; a++) {
        const size = (380 + ((b * 64 + s * 8 + a) * 37) % 330) * MB;
        out.push({ path: `${root}/Book ${b}/Session ${s}/Act ${a}.mp4`, size, source: { kind: "file", file: new Blob([]) } });
      }
  return out;
}

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

interface SceneDef {
  id: string;
  title: string;
  theme?: Theme;
  route: Route;
  backend?: FakeBackendOptions;
  scene?: Scene;
  /** Runs before the app mounts (sign out, start uploads, fill the cache). */
  setup?: (b: FakeBackend, storage: StorageLike) => Promise<void>;
  /** Runs once the app is on screen (uploads, so the app sees their events). */
  afterMount?: (b: FakeBackend) => Promise<void>;
  /** The "web" capabilities (no folder download). */
  web?: boolean;
  /** Runs once the scene has settled, before the screenshot (opens a menu, clicks through a flow). */
  poke?: () => Promise<void>;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const click = (sel: string, name?: RegExp) => {
  const el = [...document.querySelectorAll<HTMLElement>(sel)].find((e) => !name || name.test(e.getAttribute("aria-label") ?? e.textContent ?? ""));
  el?.click();
};

/** Types into an input the way a person does, so React sees it. */
const typeInto = (sel: string, text: string) => {
  const el = document.querySelector<HTMLInputElement>(sel);
  if (!el) return;
  el.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};
const key = (k: string, opts: KeyboardEventInit = {}) =>
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts }));

const series = (...path: string[]): Route => ({ view: "drive", driveId: V, path });
const settings = (section?: string): Route => (section ? { view: "settings", section } : { view: "settings" });

/** A folder on "disk" for the folder download scenes: the browser's picker, stubbed, keeps it in memory. */
class GalleryDir {
  private kids = new Map<string, GalleryDir | GalleryFile>();
  async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
    const d = this.kids.get(name);
    if (d instanceof GalleryDir) return d;
    if (d) throw new DOMException(`${name} is a file`, "TypeMismatchError");
    if (!opts?.create) throw new DOMException(`${name} isn't there`, "NotFoundError");
    const n = new GalleryDir();
    this.kids.set(name, n);
    return n;
  }
  async getFileHandle(name: string, opts?: { create?: boolean }) {
    const f = this.kids.get(name);
    if (f instanceof GalleryFile) return f;
    if (f) throw new DOMException(`${name} is a folder`, "TypeMismatchError");
    if (!opts?.create) throw new DOMException(`${name} isn't there`, "NotFoundError");
    const n = new GalleryFile();
    this.kids.set(name, n);
    return n;
  }
  async removeEntry(name: string) {
    this.kids.delete(name);
  }
}
class GalleryFile {
  async createWritable() {
    return new WritableStream<Uint8Array>();
  }
}
/** The browser's folder picker: answered at once with GalleryDir, or missing (Firefox, Safari). */
function stubPicker(has: boolean) {
  Object.defineProperty(window, "showDirectoryPicker", { configurable: true, writable: true, value: has ? async () => new GalleryDir() : undefined });
}
/** Right-click a row by its name, then Download. */
async function downloadRow(name: string) {
  const row = [...document.querySelectorAll<HTMLElement>('[role="row"]')].find((r) => r.textContent?.includes(name));
  const r = row?.getBoundingClientRect();
  row?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: (r?.left ?? 0) + 180, clientY: (r?.top ?? 0) + 20 }));
  await wait(300);
  click('[role="menuitem"]', /^Download/);
  await wait(700);
}

const SCENES: SceneDef[] = [
  { id: "drive-session", title: "Drive: Session 1, two acts selected, details", route: series("The Series", "Book 1", "Session 1"), scene: { selected: ["file:vv_b1s1a3", "file:vv_b1s1a4"], panel: "details" } },
  { id: "drive-top", title: "Drive: the top of Sayan's vault", route: series() },
  { id: "drive-series-dark", title: "The Series, Book 2 selected, details (dark)", theme: "dark", route: series("The Series"), scene: { selected: ["folder:fo_b2"], panel: "details" } },
  { id: "drive-grid", title: "Grid view: Photos / Goa trip", route: series("Photos", "Goa trip"), scene: { view: "grid" } },
  { id: "folder-empty", title: "An empty folder", route: series("Backups", "Old phone") },
  { id: "drive-shared", title: "A drive shared with you (download only)", route: { view: "drive", driveId: DRIVE_IDS.film, path: ["Movies"] }, web: true },
  { id: "file-details", title: "One file's details and its pieces", route: series(), scene: { selected: ["file:vv_wedding0"], panel: "details" } },
  { id: "context-menu", title: "Right-click menu", route: series("The Series", "Book 1", "Session 1"), scene: { selected: ["file:vv_b1s1a2"] } },
  { id: "starred", title: "Starred", route: { view: "starred" } },
  { id: "recent", title: "Recent", route: { view: "recent" } },
  { id: "shared", title: "Shared with me", route: { view: "shared" } },
  { id: "trash", title: "Trash", route: { view: "trash" } },
  { id: "trash-empty", title: "Trash, empty", route: { view: "trash" }, setup: async (b) => void (await b.emptyTrash()) },
  { id: "firstrun", title: "First run: signed out", route: { view: "drive", path: [] }, setup: async (b) => b.signOut() },
  { id: "firstrun-channel", title: "First run: signed in, no channel yet", route: { view: "drive", path: [] }, backend: { fixture: "empty" } },
  {
    id: "upload-confirm",
    title: "Upload a folder: the confirmation",
    route: series(),
    scene: { dialog: { kind: "upload", to: { driveId: V, folderId: null }, entries: seriesEntries("The Series", 3), folders: [] } },
  },
  {
    id: "move",
    title: "Move dialog",
    route: series("The Series", "Book 1", "Session 1"),
    scene: { selected: ["file:vv_b1s1a1"] },
    // the dialog opens with the real item, so the scene fills it in after loading
  },
  { id: "search", title: "Search everything (Ctrl+K), dark", theme: "dark", route: series(), scene: { dialog: { kind: "palette", query: "session 3" } } },
  { id: "search-actions", title: "Ctrl+K finds settings and actions", route: series(), scene: { dialog: { kind: "palette", query: "dark" } } },
  { id: "search-empty", title: "Ctrl+K before typing: recent files and places", route: series(), scene: { dialog: { kind: "palette" } } },
  { id: "search-results", title: "Search results: “act”, with Location", route: { view: "search", q: "act" } },
  { id: "members", title: "People in Sayan's vault", route: series(), scene: { dialog: { kind: "members", driveId: V } } },
  { id: "invite", title: "Invite people", route: series(), scene: { dialog: { kind: "invite", driveId: V } } },
  { id: "new-folder", title: "New folder", route: series("The Series"), scene: { dialog: { kind: "newFolder", at: { driveId: V, folderId: "fo_series" } } } },
  { id: "keys", title: "Keyboard shortcuts", route: series(), scene: { dialog: { kind: "keys" } } },
  {
    id: "transfers",
    title: "Uploading: the pieces land, transfers panel",
    route: series("The Series"),
    backend: { uploadMsPerPiece: 250 },
    scene: { panel: "transfers" },
    afterMount: async (b) => {
      const files: Array<{ path: string; size: number }> = [];
      for (let s = 1; s <= 3; s++) for (let a = 1; a <= 8; a++) files.push({ path: `Book 6/Session ${s}/Act ${a}.mp4`, size: (420 + s * 31 + a * 17) * MB });
      const plan = await b.planUpload({ to: { driveId: V, folderId: "fo_series" }, files });
      void b.upload(
        { driveId: V, folderId: "fo_series" },
        plan.files.map((f) => ({ name: f.name, size: f.size, folder: f.folder, source: { kind: "file" as const, file: new Blob([]) } }))
      );
    },
  },
  {
    id: "transfers-interrupted",
    title: "Uploads stopped when DiscVault closed: Resume (desktop)",
    route: series(),
    backend: { desktop: true },
    scene: { panel: "transfers" },
    afterMount: async (b) => {
      const blob = { kind: "file" as const, file: new Blob([]) };
      b.interrupted({ driveId: V, folderId: null }, { name: "Project.Hail.Mary.2026.mkv", size: 2900 * MB, folder: "", source: blob }, 184);
      b.interrupted({ driveId: V, folderId: null }, { name: "Diary month 1 day 1.mp4", size: 640 * MB, folder: "", source: blob }, 12);
    },
  },
  {
    id: "accounts-menu",
    title: "Two accounts: the switcher in the sidebar, open",
    route: series(),
    backend: { signedIn: "all" },
    poke: async () => {
      click("button.dv-app__acct");
      await wait(200);
    },
  },
  { id: "all-accounts", title: "All accounts: drives, Recent and Starred of Sayan and Priya", route: { view: "all" }, backend: { signedIn: "all" } },
  {
    id: "open-as",
    title: "Open as: Family photos the way Priya sees it",
    route: { view: "drive", driveId: DRIVE_IDS.family, path: [] },
    backend: { signedIn: "all" },
    poke: async () => {
      click("button", /^Open as/);
      await wait(200);
      click('[role="menuitem"]', /Priya/);
      await wait(500);
    },
  },
  { id: "settings-appearance", title: "Settings: Appearance (website)", route: settings("appearance"), web: true },
  { id: "settings-drives", title: "Settings: Drives and channels (website)", route: settings("drives"), web: true },
  { id: "settings-accounts", title: "Settings: Accounts, two signed in (desktop)", route: settings("accounts"), backend: { signedIn: "all", desktop: true } },
  { id: "settings-transfers", title: "Settings: Transfers (desktop)", route: settings("transfers"), backend: { desktop: true } },
  {
    id: "settings-updates",
    title: "Settings: Updates, downloading 0.2.1 (desktop)",
    route: settings("updates"),
    backend: { desktop: true, updateStepMs: 250 },
    poke: async () => {
      click("button", /^Check now$/);
      await wait(600);
    },
  },
  {
    id: "settings-search",
    title: "Settings: searching “folder”",
    route: settings(),
    backend: { desktop: true },
    poke: async () => {
      typeInto('input[aria-label="Search settings"]', "folder");
      await wait(250);
    },
  },
  {
    id: "settings-jump",
    title: "Ctrl+K “tray” opens Keep running in the tray, highlighted",
    route: series("The Series"),
    backend: { desktop: true },
    poke: async () => {
      key("k", { ctrlKey: true });
      await wait(250);
      typeInto('[role="dialog"] input', "tray");
      await wait(400);
      key("Enter");
      await wait(500);
    },
  },
  { id: "accounts-add", title: "Desktop with one account: Add another account", route: series(), backend: { capabilities: { multiAccount: true } } },
  {
    id: "folder-download",
    title: "Website: download a whole folder, the first step",
    route: series("The Series"),
    web: true,
    setup: async () => stubPicker(true),
    poke: () => downloadRow("Book 1"),
  },
  {
    id: "folder-download-progress",
    title: "Website: a folder downloading into the folder you picked",
    route: series("The Series"),
    web: true,
    backend: { uploadMsPerPiece: 120 },
    setup: async () => stubPicker(true),
    poke: async () => {
      await downloadRow("Book 1");
      click("button", /^Choose a folder/);
      await wait(2200);
    },
  },
  {
    id: "folder-download-done",
    title: "Website: the folder is saved",
    route: series("The Series", "Book 1"),
    web: true,
    setup: async () => stubPicker(true),
    poke: async () => {
      await downloadRow("Session 2");
      click("button", /^Choose a folder/);
      await wait(1200);
    },
  },
  {
    id: "folder-download-failed",
    title: "Website: saved, but two files didn't come (Try again)",
    route: series("The Series", "Book 1"),
    web: true,
    setup: async (b) => {
      stubPicker(true);
      const open = b.openFile.bind(b);
      b.openFile = (ref, signal) =>
        ref.id === "vv_b1s3a4" || ref.id === "vv_b1s3a7" ? Promise.reject(new DriveError("Discord didn't send one of its pieces. Try again in a minute.", 502)) : open(ref, signal);
    },
    poke: async () => {
      await downloadRow("Session 3");
      click("button", /^Choose a folder/);
      await wait(1200);
    },
  },
  {
    id: "folder-download-unsupported",
    title: "Website in Firefox or Safari: no folder saving, files one by one instead",
    route: series("The Series", "Book 1"),
    web: true,
    setup: async () => stubPicker(false),
    poke: () => downloadRow("Session 1"),
  },
  {
    id: "connecting",
    title: "Connecting…: the server wakes, saved files stay on screen",
    route: series("The Series", "Book 1"),
    backend: { wakeAfterMs: 10 * 60_000 },
    setup: async (_b, storage) => {
      // What an earlier visit saved: the same keys the app's cache writes.
      const warm = new FakeBackend({ now: FIXTURE_NOW });
      const store = new DriveStore(storage);
      await store.load("me", () => warm.me());
      await store.load("drives", () => warm.drives());
      await store.load(`folders:${V}`, () => warm.folders(V));
      await store.load(`list:folder:${V}:fo_b1`, () => warm.list({ view: "folder", driveId: V, folderId: "fo_b1" }));
    },
  },
  {
    id: "loading",
    title: "A folder's first load: skeleton rows with empty reels",
    route: series("The Series", "Book 1"),
    backend: { latencyMs: 10 * 60_000 },
    setup: async (_b, storage) => {
      // The drive is known from an earlier visit; this folder's list has never been read.
      const warm = new FakeBackend({ now: FIXTURE_NOW });
      const store = new DriveStore(storage);
      await store.load("me", () => warm.me());
      await store.load("drives", () => warm.drives());
      await store.load(`folders:${V}`, () => warm.folders(V));
    },
  },
];

declare global {
  interface Window {
    __SCENES?: Array<{ id: string; title: string }>;
    __READY?: boolean;
  }
}
window.__SCENES = SCENES.map(({ id, title }) => ({ id, title }));

function SceneApp({ def, backend, storage, theme }: { def: SceneDef; backend: DriveBackend; storage: StorageLike; theme: Theme }) {
  const nav = useMemoryNav(def.route);
  const [scene, setScene] = useState<Scene | undefined>(def.scene);
  // The move dialog needs the real item: load it, then open the dialog.
  useEffect(() => {
    if (def.id !== "move") return;
    void backend.list({ view: "folder", driveId: V, folderId: "fo_b1s1" }).then((l) => {
      const act = l.files.find((f) => f.id === "vv_b1s1a1");
      if (act) setScene({ selected: ["file:vv_b1s1a1"], dialog: { kind: "move", items: [act], from: { driveId: V, folderId: "fo_b1s1" } } });
    });
  }, [def.id, backend]);
  if (def.id === "move" && !scene?.dialog) return null;
  return (
    <DriveApp
      key={scene?.dialog ? "d" : "n"}
      backend={backend}
      nav={nav}
      storage={storage}
      theme={theme}
      scene={scene}
      links={{ setup: "#setup", classic: "#classic", help: "#help", pickChannel: "#pick-channel", addBot: "#add-bot", codes: "#codes" }}
      now={fixtureNow}
    />
  );
}

const fixtureNow = () => FIXTURE_NOW;

function Frame({ def, theme }: { def: SceneDef; theme: Theme }) {
  const [ready, setReady] = useState<{ backend: FakeBackend; storage: StorageLike } | null>(null);
  useEffect(() => {
    const backend = new FakeBackend({
      now: FIXTURE_NOW,
      ...(def.web ? { capabilities: { folderDownload: false } } : {}),
      ...def.backend,
    });
    const storage = memoryStorage();
    void (def.setup?.(backend, storage) ?? Promise.resolve()).then(() => setReady({ backend, storage }));
  }, [def]);
  // Let lists load and animations settle before a screenshot.
  useEffect(() => {
    if (!ready) return;
    void def.afterMount?.(ready.backend);
    const t = setTimeout(() => {
      void (def.poke?.() ?? Promise.resolve()).then(() => {
        window.__READY = true;
      });
      if (def.id === "context-menu") {
        const row = document.querySelector<HTMLElement>('[role="row"][aria-selected="true"]');
        const r = row?.getBoundingClientRect();
        row?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: (r?.left ?? 0) + 180, clientY: (r?.top ?? 0) + 24 }));
      }
    }, 600);
    return () => clearTimeout(t);
  }, [ready, def]);
  if (!ready) return null;
  return <SceneApp def={def} backend={ready.backend} storage={ready.storage} theme={theme} />;
}

function Index() {
  return (
    <main className="sg-index">
      <h1>DiscVault screens on FakeBackend</h1>
      <p>
        Each scene is the whole drive at 1280 × 800, as <code>?scene=&lt;id&gt;</code>. Add <code>&amp;theme=dark</code> or <code>light</code>.
        Compare with <code>docs/redesign/design/shots/</code>.
      </p>
      <ul>
        {SCENES.map((s) => (
          <li key={s.id}>
            <a href={`?scene=${s.id}`}>{s.title}</a> · <a href={`?scene=${s.id}&theme=dark`}>dark</a>
          </li>
        ))}
      </ul>
    </main>
  );
}

function App() {
  const params = new URLSearchParams(location.search);
  const id = params.get("scene");
  const def = SCENES.find((s) => s.id === id);
  if (!def) return <Index />;
  const theme = (params.get("theme") as Theme | null) ?? def.theme ?? "light";
  if (params.has("reduce")) document.documentElement.dataset.motion = "reduce";
  return (
    <div className="sg-frame">
      <Frame def={def} theme={theme} />
    </div>
  );
}

const el = document.getElementById("root");
if (el)
  createRoot(el).render(
    <StrictMode>
      <App />
    </StrictMode>
  );

