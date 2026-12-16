import { type ReactNode, StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles.css";
import "./gallery.css";
import {
  Avatar,
  AvatarStack,
  Badge,
  Breadcrumbs,
  Button,
  Checkbox,
  ContextMenu,
  Dialog,
  DialogSurface,
  DiscMark,
  DvRoot,
  EmptyState,
  FileGrid,
  type FileItem,
  FileList,
  Icon,
  IconButton,
  iconNames,
  KeyHint,
  type MenuEntry,
  MenuButton,
  MenuList,
  type PieceState,
  PiecesStrip,
  ProgressBar,
  SearchField,
  SearchTrigger,
  SegmentedControl,
  SelectionBar,
  SkeletonRows,
  StatusPill,
  Stepper,
  Switch,
  TextField,
  type Theme,
  ToastProvider,
  ToastView,
  TooltipBubble,
  Tree,
  type TreeNode,
  formatSize,
  summarize,
  useToast,
} from "../src";
import { bigFolder, loadPhotos, mixed, NOW, session1, tree as treeData } from "./data";

/* ------------------------------------------------------------------ helpers */

function Section({ id, title, note, children }: { id: string; title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="g-sec" id={id} aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`} className="g-sec__h">
        {title}
      </h2>
      {note ? <p className="g-sec__note">{note}</p> : null}
      {children}
    </section>
  );
}

function Row({ label, children, wrap = true }: { label?: string; children: ReactNode; wrap?: boolean }) {
  return (
    <div className="g-row">
      {label ? <div className="g-row__label">{label}</div> : null}
      <div className={wrap ? "g-row__items" : "g-row__items is-nowrap"}>{children}</div>
    </div>
  );
}

const fileMenu = (items: FileItem[]): MenuEntry[] => {
  const many = items.length > 1;
  return [
    { id: "open", label: "Open", icon: "external", keys: "Enter", disabled: many },
    { id: "download", label: many ? `Download ${items.length} items` : "Download", icon: "download" },
    { id: "star", label: "Star", icon: "star", keys: "S" },
    { id: "link", label: "Copy link", icon: "link", keys: "Ctrl+L" },
    { type: "separator" },
    { id: "rename", label: "Rename", icon: "rename", keys: "F2", disabled: many, why: many ? "Pick one item to rename" : undefined },
    { id: "move", label: "Move to…", icon: "move" },
    { id: "details", label: "Details", icon: "info", keys: "Ctrl+I" },
    { type: "separator" },
    { id: "delete", label: "Delete", icon: "trash", keys: "Del", danger: true },
  ];
};

const withMeta = (nodes: TreeNode[]): TreeNode[] =>
  nodes.map((n) => ({
    ...n,
    meta: n.id === "series" || n.id === "b3" ? <Icon name="upload" size={14} label="Uploading" className="dv-bob dv-loop" /> : undefined,
    children: n.children ? withMeta(n.children) : undefined,
  }));

/* ------------------------------------------------------------------ sections */

function Brand() {
  const [k, setK] = useState(0);
  return (
    <Section id="brand" title="Brand: the disc mark" note="A disc cut into eight pieces, one lifted out, in ink (off-white in dark); the lifted piece is the same ink, lighter. Sizes of 20 px and under use the small-size geometry (wider cuts, bigger lift).">
      <Row label="Ink">
        {[16, 20, 28, 48, 96].map((s) => (
          <span key={s} className="g-mark">
            <DiscMark size={s} />
            <small>{s}</small>
          </span>
        ))}
      </Row>
      <Row label="App icon, mono, faint">
        <span className="g-tile-ink">
          <DiscMark size={48} variant="reverse" />
        </span>
        <span style={{ color: "var(--dv-text)" }}>
          <DiscMark size={48} variant="mono" />
        </span>
        <DiscMark size={84} variant="faint" />
      </Row>
      <Row label="Lockup and first run">
        <span className="g-lockup" data-surface="rail">
          <DiscMark size={28} variant="reverse" />
          <span>DiscVault</span>
        </span>
        <span className="g-tile-big">
          <DiscMark key={k} size={120} assemble />
        </span>
        <Button size="s" icon="refresh" onClick={() => setK((x) => x + 1)}>
          Replay
        </Button>
      </Row>
    </Section>
  );
}

const SWATCHES: Array<[string, string]> = [
  ["bg", "Page: paper / vault black"],
  ["rail", "Shelf (rail)"],
  ["surface", "Panel"],
  ["raised", "Raised (menus, dialogs)"],
  ["hover", "Hover"],
  ["press", "Pressed"],
  ["line", "Hairline"],
  ["line-2", "Line 2"],
  ["line-3", "Line 3"],
  ["text", "Text: ink / off-white"],
  ["text-2", "Text 2"],
  ["text-3", "Text 3"],
  ["accent", "Fill (primary button)"],
  ["sel", "Selection"],
  ["frame", "Frame at rest"],
  ["frame-on", "Frame inked"],
  ["warm", "Warm: Delete, offline, warnings"],
];

function Tokens() {
  return (
    <Section id="tokens" title="Tokens" note="CSS variables (--dv-*) for light and dark; light is the inverse of dark. Spacing on a 4 px base; motion drops to 1 ms (fades to 100 ms) with reduced motion.">
      <div className="g-swatches">
        {SWATCHES.map(([n, l]) => (
          <div key={n} className="g-swatch">
            <span className="g-swatch__chip" style={{ background: `var(--dv-${n})` }} />
            <span>
              <b>--dv-{n}</b>
              <small>{l}</small>
            </span>
          </div>
        ))}
      </div>
      <div className="g-type">
        <div className="dv-title" style={{ fontSize: "var(--dv-fs-display)", letterSpacing: "var(--dv-ls-display)" }}>
          Sign in
        </div>
        <small>Sign in, Settings: Geist 500, 44, -0.05em</small>
        <div className="dv-title" style={{ fontSize: "var(--dv-fs-hero)" }}>
          Session 1
        </div>
        <small>Folder title: Geist 500, 30, -0.045em</small>
        <div className="dv-title" style={{ fontSize: "var(--dv-fs-h2)", letterSpacing: "-0.035em" }}>
          Upload your first file
        </div>
        <small>Empty state: 22</small>
        <div className="dv-title" style={{ fontSize: "var(--dv-fs-h3)", letterSpacing: "var(--dv-ls-head)" }}>
          Upload 192 files to The Series?
        </div>
        <small>Dialog title: 18</small>
        <div style={{ fontSize: "var(--dv-fs)" }}>Every file is cut into 9 MB pieces and kept in your own Discord server.</div>
        <small>Body: Geist 400, 13.5</small>
        <div className="g-nums">
          <b className="dv-num">8</b> files, <b className="dv-num">4.24</b> GB, <b className="dv-num">488</b> pieces on Discord
        </div>
        <small>Measurements: Geist Mono for the numbers, Geist for the words</small>
      </div>
      <Row label="Spacing">
        {[1, 2, 3, 4, 5, 6, 7].map((s) => (
          <span key={s} className="g-space" style={{ width: `var(--dv-s${s})` }} title={`--dv-s${s}`} />
        ))}
      </Row>
      <Row label="Radii and depth">
        {["r-s", "r-m", "r-l", "r-xl", "r-2xl"].map((r) => (
          <span key={r} className="g-radius" style={{ borderRadius: `var(--dv-${r})` }}>
            {r}
          </span>
        ))}
        {["sh-2", "sh-3", "sh-palette"].map((s) => (
          <span key={s} className="g-radius g-shadow" style={{ boxShadow: `var(--dv-${s})` }}>
            {s}
          </span>
        ))}
      </Row>
      <Row label="Motion">
        <span className="g-motion">Hover me: 160 ms</span>
        <small className="dv-dim">menus 160 in, 120 out; dialogs 200 in, 140 out; panel 200; toasts 220 in, 160 out; selection 0</small>
      </Row>
    </Section>
  );
}

function Icons() {
  return (
    <Section id="icons" title={`Icons (${iconNames.length})`} note="24 px grid, 1.6 stroke, round caps and joins, currentColor.">
      <div className="g-icons">
        {iconNames.map((n) => (
          <span key={n} className="g-icon" title={n}>
            <Icon name={n} size={20} />
            <small>{n}</small>
          </span>
        ))}
      </div>
    </Section>
  );
}

function Buttons() {
  const [busy, setBusy] = useState(false);
  const [pressed, setPressed] = useState(true);
  return (
    <Section id="buttons" title="Buttons">
      <Row label="Variants">
        <Button variant="primary" icon="upload" iconEnd="chevDown">
          Upload
        </Button>
        <Button icon="userPlus">Invite</Button>
        <Button variant="quiet" icon="sort">
          Sort
        </Button>
        <Button variant="danger" icon="trash">
          Delete
        </Button>
      </Row>
      <Row label="States">
        <Button className="is-hover-demo">Hover</Button>
        <Button className="is-press-demo">Pressed</Button>
        <Button className="is-focus-demo">Focus</Button>
        <Button disabled>Disabled</Button>
        <Button variant="danger" disabled disabledReason="Only Rohit Das can delete this">
          Delete
        </Button>
        <Button
          variant="primary"
          busy={busy}
          onClick={() => {
            setBusy(true);
            setTimeout(() => setBusy(false), 1800);
          }}
        >
          Check for updates
        </Button>
      </Row>
      <Row label="Sizes, key hints">
        <Button size="s" icon="download">
          Download
        </Button>
        <Button size="m">Cancel</Button>
        <Button size="l" variant="primary">
          Sign in with Discord
        </Button>
        <Button icon="search" keys="Ctrl+K" showKeys variant="secondary">
          Search
        </Button>
        <Button variant="quiet" icon="folderPlus" keys="Ctrl+Shift+N" showKeys>
          New folder
        </Button>
        <Button icon="link" keys="Ctrl+L">
          Copy link
        </Button>
      </Row>
      <Row label="Icon buttons">
        <IconButton icon="keyboard" label="Keyboard shortcuts" keys="?" />
        <IconButton icon="sun" label="Theme" />
        <IconButton icon="transfer" label="Transfers" keys="Ctrl+J" badge={4} />
        <IconButton icon="details" label="Details" keys="Ctrl+I" pressed={pressed} onClick={() => setPressed((p) => !p)} />
        <IconButton icon="more" label="More" size="s" />
        <IconButton icon="trash" label="Delete" disabled />
      </Row>
    </Section>
  );
}

function KbdTooltip() {
  return (
    <Section id="kbd" title="Keys and tooltips" note="Explorer's keyboard layer: shortcuts show in menus, tooltips and the search field. Focus a button with Tab to see its tooltip.">
      <Row label="Key hints">
        <KeyHint keys="Ctrl+K" />
        <KeyHint keys="Ctrl+Shift+U" />
        <KeyHint keys="Alt+D" />
        <KeyHint keys="F2" />
        <KeyHint keys="Del" />
        <KeyHint keys="?" />
        <KeyHint keys="Esc" size="s" />
      </Row>
      <Row label="Tooltip">
        <TooltipBubble content="Upload files" keys="Ctrl+U" />
        <TooltipBubble content="Only Rohit Das can delete this" />
        <IconButton icon="upload" label="Upload files" keys="Ctrl+U" />
        <IconButton icon="folderUp" label="Upload a folder" keys="Ctrl+Shift+U" />
      </Row>
    </Section>
  );
}

function Menus() {
  const [view, setView] = useState({ hidden: false, compact: false });
  return (
    <Section id="menus" title="Menus" note="Arrow keys, Home/End, type a letter to jump, Enter, Escape returns focus. Disabled items say why. Right-click the box for the context menu (or Shift+F10).">
      <div className="g-split">
        <MenuList
          label="Act 3.mp4"
          autoFocus={false}
          items={[
            { type: "heading", label: "Act 3.mp4" },
            { id: "open", label: "Open", icon: "external", keys: "Enter" },
            { id: "download", label: "Download", icon: "download" },
            { id: "link", label: "Copy link", icon: "link", keys: "Ctrl+L" },
            { type: "separator" },
            { id: "rename", label: "Rename", icon: "rename", keys: "F2" },
            { id: "details", label: "Details", icon: "info", keys: "Ctrl+I" },
            { type: "separator" },
            { id: "delete", label: "Delete", icon: "trash", keys: "Del", danger: true, disabled: true, why: "Only Rohit Das can delete this" },
          ]}
        />
        <div className="g-stack">
          <MenuButton
            variant="primary"
            icon="upload"
            label="Upload"
            items={[
              { id: "files", label: "Upload files", icon: "upload", keys: "Ctrl+U" },
              { id: "folder", label: "Upload a folder", icon: "folderUp", keys: "Ctrl+Shift+U" },
              { type: "separator" },
              { id: "new", label: "New folder", icon: "folderPlus", keys: "Ctrl+Shift+N" },
            ]}
          />
          <MenuButton
            icon="list"
            label="View"
            items={[
              { id: "hidden", label: "Show hidden files", checked: view.hidden, onSelect: () => setView((v) => ({ ...v, hidden: !v.hidden })) },
              { id: "compact", label: "Compact rows", checked: view.compact, onSelect: () => setView((v) => ({ ...v, compact: !v.compact })) },
            ]}
          />
          <MenuButton iconOnly icon="more" label="More actions" items={fileMenu([session1[0] as FileItem])} />
          <ContextMenu items={fileMenu([session1[2] as FileItem])}>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a demo target for the keyboard shortcut */}
            <div className="g-ctx" tabIndex={0}>
              Right-click here, or focus and press Shift+F10
            </div>
          </ContextMenu>
        </div>
      </div>
    </Section>
  );
}

function Dialogs() {
  const [open, setOpen] = useState<null | "rename" | "delete">(null);
  const [name, setName] = useState("Act 3.mp4");
  return (
    <Section id="dialogs" title="Dialogs" note="Focus moves in, Tab stays inside, Escape or the scrim closes, and focus goes straight back to the button that opened it.">
      <div className="g-split">
        <DialogSurface
          title="Rename file"
          description="Everyone in Sayan's vault sees the new name."
          onClose={() => {}}
          footer={
            <>
              <Button>Cancel</Button>
              <Button variant="primary">Rename</Button>
            </>
          }
          className="g-static-dialog"
        >
          <TextField label="Name" defaultValue="Act 3.mp4" />
        </DialogSurface>
        <div className="g-stack">
          <Button icon="rename" keys="F2" onClick={() => setOpen("rename")}>
            Rename…
          </Button>
          <Button variant="danger" icon="trash" onClick={() => setOpen("delete")}>
            Delete 2 items…
          </Button>
        </div>
      </div>
      <Dialog
        open={open === "rename"}
        onClose={() => setOpen(null)}
        title="Rename file"
        description="Everyone in Sayan's vault sees the new name."
        footer={
          <>
            <Button onClick={() => setOpen(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => setOpen(null)}>
              Rename
            </Button>
          </>
        }
      >
        <TextField label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} selectStem />
      </Dialog>
      <Dialog
        open={open === "delete"}
        role="alertdialog"
        size="s"
        onClose={() => setOpen(null)}
        title="Move 2 items to Trash?"
        description="They stay in Trash for 30 days. After that their pieces leave Discord for good."
        footer={
          <>
            <Button data-autofocus onClick={() => setOpen(null)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => setOpen(null)}>
              Move to Trash
            </Button>
          </>
        }
      />
    </Section>
  );
}

function Toasts() {
  const { show } = useToast();
  return (
    <Section id="toasts" title="Toasts" note="Ink in light, marigold in dark. They rise in, wait while hovered or focused, and say what happened in plain words.">
      <div className="g-stack g-stack--start">
        <ToastView message="2 items moved to Trash" icon="trash" action={{ label: "Undo", onClick: () => {} }} onDismiss={() => {}} />
        <ToastView message="The Series is uploading: 192 files" icon="upload" tone="ok" action={{ label: "Show", onClick: () => {} }} onDismiss={() => {}} />
        <ToastView message="Discord is busy. Retrying 3 pieces in 20 s" icon="warn" tone="warn" onDismiss={() => {}} />
        <Button icon="link" onClick={() => show({ message: "Link copied", icon: "link" })}>
          Show a toast
        </Button>
      </div>
    </Section>
  );
}

function Forms() {
  const [sw, setSw] = useState({ start: true, tray: false });
  const [cb, setCb] = useState<boolean | "mixed">("mixed");
  const [view, setView] = useState("list");
  const [theme, setTheme] = useState("system");
  const [n, setN] = useState(3);
  const [q, setQ] = useState("");
  return (
    <Section id="forms" title="Form controls">
      <div className="g-form">
        <Switch checked={sw.start} onChange={(v) => setSw((s) => ({ ...s, start: v }))} label="Start with Windows" description="DiscVault opens in the tray when you sign in." />
        <Switch checked={sw.tray} onChange={(v) => setSw((s) => ({ ...s, tray: v }))} label="Close to tray" description="Uploads keep going with the window closed." />
        <Switch checked={false} onChange={() => {}} label="Pause on metered networks" description="Needs Windows 11." disabled />
      </div>
      <Row label="Checkbox">
        <Checkbox checked={false} onChange={() => {}} label="Off" />
        <Checkbox checked onChange={() => {}} label="On" />
        <Checkbox checked={cb} onChange={(v) => setCb(v)} label="Mixed (click)" />
        <Checkbox checked={false} onChange={() => {}} label="Disabled" disabled />
      </Row>
      <Row label="Segmented">
        <SegmentedControl
          label="View"
          value={view}
          onChange={setView}
          options={[
            { value: "list", label: "List", icon: "list", iconOnly: true },
            { value: "grid", label: "Grid", icon: "grid", iconOnly: true },
          ]}
        />
        <SegmentedControl
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: "light", label: "Light", icon: "sun" },
            { value: "dark", label: "Dark", icon: "moon" },
            { value: "system", label: "System", icon: "monitor" },
          ]}
        />
      </Row>
      <Row label="Stepper">
        <Stepper label="Parallel uploads" value={n} onChange={setN} min={1} max={8} />
        <span className="dv-dim">at a time</span>
      </Row>
      <div className="g-form g-form--grid">
        <TextField label="Folder name" defaultValue="Book 4" description="Shown to everyone in this drive." />
        <TextField label="Folder name" defaultValue="Book 1" error="A folder called Book 1 is already here." />
        <TextField label="Discord channel" defaultValue="#vault" disabled />
        <TextField label="Invite link" placeholder="discvault://join/…" />
      </div>
      <Row label="Search">
        <SearchField value={q} onChange={setQ} placeholder="Search this folder" keys="Ctrl+F" />
        <SearchTrigger />
      </Row>
    </Section>
  );
}

function Navigation() {
  const [sel, setSel] = useState("b1s1");
  const [plainSel, setPlainSel] = useState("series");
  const nodes = useMemo(() => withMeta(treeData), []);
  const crumbs = [
    { id: "root", label: "Sayan's vault" },
    { id: "series", label: "The Series" },
    { id: "b1", label: "Book 1" },
    { id: "s1", label: "Session 1" },
  ];
  return (
    <Section id="nav" title="Breadcrumbs and tree" note="Alt+D (or a click after the last crumb) types a location. The tree: arrows, Right/Left open and close, letters jump, * opens siblings; Photos loads lazily.">
      <Row label="Breadcrumbs">
        <Breadcrumbs items={crumbs} onNavigate={() => {}} editable onSubmitPath={() => {}} />
      </Row>
      <Row label="Collapsed">
        <Breadcrumbs
          items={[...crumbs, { id: "a", label: "Extras" }, { id: "b", label: "Behind the scenes" }]}
          onNavigate={() => {}}
          maxVisible={4}
        />
      </Row>
      <Row label="Small">
        <Breadcrumbs items={crumbs} onNavigate={() => {}} size="s" />
      </Row>
      <div className="g-split">
        <div className="g-rail" data-surface="rail">
          <Tree
            label="Folders in Sayan's vault"
            nodes={nodes}
            selectedId={sel}
            onSelect={(id) => setSel(id)}
            defaultExpanded={["series", "b1"]}
            loadChildren={loadPhotos}
          />
        </div>
        <div className="g-plain-tree">
          <Tree label="Folders" nodes={nodes} selectedId={plainSel} onSelect={(id) => setPlainSel(id)} defaultExpanded={["series"]} loadChildren={loadPhotos} />
        </div>
      </div>
    </Section>
  );
}

function Files() {
  const [sel, setSel] = useState<Set<string>>(new Set(["act3", "act4"]));
  const big = useMemo(() => bigFolder(5000), []);
  const [bigSel, setBigSel] = useState<Set<string>>(new Set());
  const [gridSel, setGridSel] = useState<Set<string>>(new Set(["g-sunset"]));
  const sum = summarize(session1, sel);
  const { show } = useToast();
  const actions = [
    { id: "download", label: "Download", icon: "download" as const, onClick: () => show({ message: `Downloading ${sum.count} items`, icon: "download" }) },
    { id: "star", label: "Star", icon: "star" as const, onClick: () => {} },
    { id: "move", label: "Move", icon: "move" as const, onClick: () => {} },
    { id: "delete", label: "Delete", icon: "trash" as const, keys: "Del", onClick: () => {} },
  ];
  return (
    <Section id="files" title="Files" note="Row checkboxes and an ink selection bar (Drive's habits). Click, Ctrl+click, Shift+click; arrows, Shift+arrows, Space, Ctrl+A, Esc, Enter, F2, Del, Shift+F10.">
      <SelectionBar count={sum.count} size={sum.size} onClear={() => setSel(new Set())} actions={actions} />
      <div className="g-list">
        <FileList label="Files in Session 1" items={session1} selected={sel} onSelectionChange={setSel} menu={fileMenu} now={NOW} />
      </div>
      <h3 className="g-sub">5,000 files, virtualised</h3>
      <div className="g-list g-list--tall">
        <FileList label="Clips" items={big} selected={bigSel} onSelectionChange={setBigSel} menu={fileMenu} now={NOW} columns={["name", "pieces", "size", "modified", "more"]} />
      </div>
      <h3 className="g-sub">Grid</h3>
      <FileGrid label="Files as tiles" items={mixed} selected={gridSel} onSelectionChange={setGridSel} menu={fileMenu} />
    </Section>
  );
}

function Pieces() {
  const live = useMemo(
    () => Array.from({ length: 69 }, (_, i) => (i < 40 ? "done" : i === 40 ? "active" : "pending") as PieceState),
    []
  );
  const stuck = useMemo(() => Array.from({ length: 24 }, (_, i) => (i < 17 ? "done" : i === 17 ? "failed" : "pending") as PieceState), []);
  return (
    <Section id="pieces" title="The reel" note="Every file is a reel: a clear leader, then one frame per 9 MB piece, counted in tens. Frames are grey at rest and ink in on hover or selection. A long reel fades out; the count beside it says the rest. While uploading, sent frames are solid, the one in flight breathes and waiting frames are open.">
      <Row label="File (rest, inked, long)">
        <PiecesStrip total={7} />
        <PiecesStrip total={23} />
        <PiecesStrip total={23} className="is-lit" />
        <PiecesStrip total={420} />
      </Row>
      <Row label="Folder (one frame per file)">
        <PiecesStrip variant="blocks" total={14} />
        <PiecesStrip variant="blocks" total={192} />
      </Row>
      <Row label="Uploading, failed">
        <PiecesStrip states={live} max={69} />
        <PiecesStrip states={stuck} />
      </Row>
      <div className="g-split">
        <div className="g-ink">
          <h4>Pieces on Discord</h4>
          <PiecesStrip variant="map" total={69} />
          <p>69 pieces of up to 9 MB, in #vault.</p>
        </div>
        <div className="g-stack g-stack--start g-bars">
          <div>
            <span>Act 3.mp4, 22 of 69 pieces</span>
            <ProgressBar label="Act 3.mp4" done={22} total={69} />
          </div>
          <div>
            <span>The Series, 40%</span>
            <ProgressBar label="The Series" value={0.4} />
          </div>
          <div>
            <span>Paused</span>
            <ProgressBar label="Paused upload" value={0.62} status="paused" />
          </div>
          <div>
            <span>Needs you: 3 pieces failed</span>
            <ProgressBar label="Failed upload" value={0.81} status="failed" />
          </div>
          <div>
            <span>Done</span>
            <ProgressBar label="Finished upload" value={1} status="done" size="s" />
          </div>
        </div>
      </div>
      <div className="g-band">
        <span className="g-band__nums">
          <b className="dv-num">162</b> files <b className="dv-num">84.5</b> GB <b className="dv-num">9,614</b> pieces on Discord
          <span className="g-band__up">
            <Icon name="upload" size={14} className="dv-bob dv-loop" /> 170 files still uploading
          </span>
        </span>
        <ProgressBar label="The Series band" done={61} total={96} className="g-band__bar" />
      </div>
    </Section>
  );
}

function Feedback() {
  return (
    <Section id="feedback" title="Loading, empty and status" note="Skeletons instead of spinners; every empty view says what to do next; a waking server says Connecting… while saved files stay usable.">
      <div className="g-split">
        <div className="g-card">
          <SkeletonRows rows={5} />
        </div>
        <div className="g-card">
          <EmptyState
            title="This folder is empty"
            actions={
              <>
                <Button variant="primary" icon="upload">
                  Upload files
                </Button>
                <Button icon="folderPlus">New folder</Button>
              </>
            }
          >
            Drop files here, or upload a whole folder of folders.
          </EmptyState>
        </div>
      </div>
      <div className="g-split">
        <div className="g-card">
          <EmptyState art="star" title="Nothing starred yet" size="s">
            Star files and folders (S) to find them here.
          </EmptyState>
        </div>
        <div className="g-card">
          <EmptyState art="trash" title="Trash is empty" size="s">
            Deleted items stay here for 30 days.
          </EmptyState>
        </div>
      </div>
      <Row label="Status">
        <StatusPill status="connected" />
        <StatusPill status="connecting" detail="showing saved files" />
        <StatusPill status="offline" detail="changes wait until you're back" />
      </Row>
    </Section>
  );
}

function People() {
  return (
    <Section id="people" title="Avatars and badges">
      <Row label="Avatars">
        <Avatar name="Sayan" size={22} />
        <Avatar name="Rohit Das" size={32} />
        <Avatar name="Mia Chen" size={40} />
        <AvatarStack people={[{ name: "Sayan" }, { name: "Rohit Das" }, { name: "Mia Chen" }, { name: "Jo" }, { name: "Ana" }]} />
      </Row>
      <Row label="Badges">
        <Badge variant="count" tone="accent">
          2
        </Badge>
        <Badge variant="count" tone="marigold">
          4
        </Badge>
        <Badge tone="marigold">1 needs you</Badge>
        <Badge tone="ok" icon="check">
          Uploaded
        </Badge>
        <Badge tone="busy" icon="upload">
          Uploading
        </Badge>
        <Badge tone="warn" icon="warn">
          Retrying
        </Badge>
        <Badge tone="danger">Failed</Badge>
        <Badge variant="tag">Owner</Badge>
        <Badge variant="tag" tone="accent">
          Can upload
        </Badge>
      </Row>
    </Section>
  );
}

/* A drive screen composed from the parts, to compare against design/pieces.html. */
function Composed({ theme }: { theme: "light" | "dark" }) {
  const [sel, setSel] = useState<Set<string>>(new Set(["act3", "act4"]));
  const [treeSel, setTreeSel] = useState("b1s1");
  const [view, setView] = useState("list");
  const nodes = useMemo(() => withMeta(treeData), []);
  const sum = summarize(session1, sel);
  const files = session1.filter((f) => f.kind !== "folder");
  const totalPieces = summarize(files, new Set(files.map((f) => f.id))).pieces;
  return (
    <DvRoot theme={theme} className="g-app">
      <aside className="g-app__rail" data-surface="rail">
        <div className="g-app__brand">
          <DiscMark size={28} variant="reverse" />
          <span>DiscVault</span>
        </div>
        <button type="button" className="g-app__drive">
          <span className="g-app__glyph">SV</span>
          <span className="g-app__drive-t">
            <b>Sayan's vault</b>
            <span>Yours, 84.5 GB</span>
          </span>
          <Icon name="chevUpDown" size={16} />
        </button>
        <nav className="g-app__nav" aria-label="Places">
          <button type="button" className="g-nav-item">
            <Icon name="home" size={18} />
            <span>All files</span>
          </button>
        </nav>
        <div className="g-app__tree">
          <Tree label="Folders" nodes={nodes} selectedId={treeSel} onSelect={setTreeSel} defaultExpanded={["series", "b1"]} loadChildren={loadPhotos} />
        </div>
        <div className="g-app__sep" />
        <nav className="g-app__nav" aria-label="Views">
          {(
            [
              ["clock", "Recent"],
              ["star", "Starred"],
              ["users", "Shared with me"],
              ["trash", "Trash"],
            ] as const
          ).map(([ic, l]) => (
            <button key={l} type="button" className="g-nav-item">
              <Icon name={ic} size={18} />
              <span>{l}</span>
              {l === "Trash" ? <span className="g-nav-item__count">2</span> : null}
            </button>
          ))}
        </nav>
        <div className="g-app__tr">
          <span className="g-app__tr-top">
            4 transfers <Badge tone="marigold">1 needs you</Badge>
          </span>
          <span className="g-app__tr-name">The Series, 22 of 192 files</span>
          <ProgressBar label="All transfers" value={0.11} size="s" />
        </div>
      </aside>
      <main className="g-app__main">
        <div className="g-app__top">
          <SearchTrigger />
          <span className="g-app__grow" />
          <StatusPill status="connected" />
          <IconButton icon="transfer" label="Transfers" keys="Ctrl+J" badge={4} />
          <IconButton icon="keyboard" label="Keyboard shortcuts" keys="?" />
          <IconButton icon={theme === "dark" ? "moon" : "sun"} label="Theme" />
          <Avatar name="Sayan" size={30} />
        </div>
        <div className="g-app__content">
          <div className="g-app__head">
            <Breadcrumbs
              size="s"
              items={[
                { id: "r", label: "Sayan's vault" },
                { id: "s", label: "The Series" },
                { id: "b", label: "Book 1" },
                { id: "x", label: "Session 1" },
              ]}
              maxVisible={4}
              onNavigate={() => {}}
            />
            <div className="g-app__titlerow">
              <div className="g-app__titles">
                <h1 className="dv-title g-app__h1">Session 1</h1>
                <div className="g-app__nums">
                  <span>
                    <b className="dv-num">8</b> files
                  </span>
                  <span>
                    <b className="dv-num">4.24</b> GB
                  </span>
                  <span>
                    <b className="dv-num">{totalPieces}</b> pieces on Discord
                  </span>
                </div>
                <ProgressBar label="Pieces in this folder" done={96} total={96} tone="accent" className="g-app__band" />
              </div>
              <div className="g-app__actions">
                <MenuButton
                  variant="primary"
                  icon="upload"
                  label="Upload"
                  items={[
                    { id: "files", label: "Upload files", icon: "upload", keys: "Ctrl+U" },
                    { id: "folder", label: "Upload a folder", icon: "folderUp", keys: "Ctrl+Shift+U" },
                    { type: "separator" },
                    { id: "new", label: "New folder", icon: "folderPlus", keys: "Ctrl+Shift+N" },
                  ]}
                />
                <Button icon="userPlus">Invite</Button>
                <SegmentedControl
                  label="View"
                  value={view}
                  onChange={setView}
                  options={[
                    { value: "list", label: "List", icon: "list", iconOnly: true },
                    { value: "grid", label: "Grid", icon: "grid", iconOnly: true },
                  ]}
                />
                <IconButton icon="details" label="Details" keys="Ctrl+I" pressed />
              </div>
            </div>
          </div>
          <SelectionBar
            count={sum.count}
            size={sum.size}
            onClear={() => setSel(new Set())}
            actions={[
              { id: "download", label: "Download", icon: "download", onClick: () => {} },
              { id: "star", label: "Star", icon: "star", onClick: () => {} },
              { id: "move", label: "Move", icon: "move", onClick: () => {} },
              { id: "delete", label: "Delete", icon: "trash", onClick: () => {} },
            ]}
          />
          <div className="g-app__list">
            {view === "list" ? (
              <FileList label="Files in Session 1" items={files} selected={sel} onSelectionChange={setSel} menu={fileMenu} now={NOW} />
            ) : (
              <FileGrid label="Files in Session 1" items={files} selected={sel} onSelectionChange={setSel} menu={fileMenu} />
            )}
          </div>
        </div>
      </main>
      <aside className="g-app__details" aria-label="Details">
        <h3 className="dv-title g-app__dt">{sum.count} items selected</h3>
        <dl className="g-app__props">
          <div>
            <dt>Total size</dt>
            <dd className="dv-num">{formatSize(sum.size)}</dd>
          </div>
          <div>
            <dt>Pieces</dt>
            <dd className="dv-num">{sum.pieces}</dd>
          </div>
        </dl>
        <Button variant="primary" icon="download" className="g-app__dl">
          Download {sum.count} items
        </Button>
        <div className="g-ink">
          <h4>Pieces on Discord</h4>
          <PiecesStrip variant="map" total={sum.pieces} />
        </div>
      </aside>
    </DvRoot>
  );
}

/* ------------------------------------------------------------------ page */

function Gallery() {
  return (
    <>
      <Brand />
      <Tokens />
      <Buttons />
      <KbdTooltip />
      <Menus />
      <Dialogs />
      <Toasts />
      <Forms />
      <Navigation />
      <Files />
      <Pieces />
      <Feedback />
      <People />
      <Icons />
    </>
  );
}

function App() {
  const params = new URLSearchParams(location.search);
  const initial = (params.get("theme") as "both" | "light" | "dark" | null) ?? "both";
  const [mode, setMode] = useState<"both" | "light" | "dark">(initial);
  const [reduce, setReduce] = useState(params.has("reduce"));
  const [compact, setCompact] = useState(false);
  const themes: Theme[] = mode === "both" ? ["light", "dark"] : [mode];
  const composedThemes: Array<"light" | "dark"> = mode === "both" ? ["light", "dark"] : [mode];
  return (
    <div className="g-page">
      <DvRoot theme="light" className="g-bar">
        <DiscMark size={24} />
        <b className="dv-title g-bar__t">DiscVault UI</b>
        <span className="dv-dim">@discvault/ui · Pieces with Drive's habits</span>
        <span className="g-app__grow" />
        <SegmentedControl
          label="Themes shown"
          size="s"
          value={mode}
          onChange={(v) => setMode(v as typeof mode)}
          options={[
            { value: "both", label: "Both" },
            { value: "light", label: "Light", icon: "sun" },
            { value: "dark", label: "Dark", icon: "moon" },
          ]}
        />
        <Switch checked={compact} onChange={setCompact} label="Compact" />
        <Switch checked={reduce} onChange={setReduce} label="Reduce motion" />
      </DvRoot>
      <div className={`g-cols g-cols--${themes.length}`}>
        {themes.map((t) => (
          <DvRoot key={t} theme={t} reduceMotion={reduce} density={compact ? "compact" : "comfortable"} className="g-col">
            <ToastProvider>
              <div className="g-col__h">{t === "light" ? "Light" : "Dark"}</div>
              <Gallery />
            </ToastProvider>
          </DvRoot>
        ))}
      </div>
      <div className="g-composed">
        <h2 className="g-composed__h">Composed: the drive screen (compare with design/pieces.html)</h2>
        {composedThemes.map((t) => (
          <div key={t} className="g-composed__frame" id={`composed-${t}`}>
            <Composed theme={t} />
          </div>
        ))}
      </div>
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
