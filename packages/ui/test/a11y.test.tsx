import { render } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import {
  AvatarStack,
  Badge,
  Breadcrumbs,
  Button,
  Checkbox,
  DialogSurface,
  DiscMark,
  EmptyState,
  FileGrid,
  FileList,
  IconButton,
  KeyHint,
  MenuList,
  PiecesStrip,
  ProgressBar,
  SearchField,
  SegmentedControl,
  SelectionBar,
  SkeletonRows,
  StatusPill,
  Stepper,
  Switch,
  TextField,
  ToastView,
  Tree,
} from "../src";
import { acts } from "./fixtures";

async function violations(container: HTMLElement) {
  // jsdom has no layout or colours: contrast is checked by eye on the gallery screenshots instead.
  const res = await axe.run(container, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    rules: { "color-contrast": { enabled: false } },
  });
  return res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

const noop = () => {};

describe("axe", () => {
  it("controls and feedback", async () => {
    const { container } = render(
      <main>
        <DiscMark label="DiscVault" />
        <Button variant="primary" icon="upload" keys="Ctrl+U" showKeys>
          Upload
        </Button>
        <IconButton icon="settings" label="Settings" />
        <KeyHint keys="Ctrl+K" />
        <Switch checked onChange={noop} label="Dark mode" />
        <Checkbox checked={false} onChange={noop} label="Keep both" />
        <SegmentedControl label="View" value="list" onChange={noop} options={[{ value: "list", label: "List", icon: "list", iconOnly: true }, { value: "grid", label: "Grid", icon: "grid", iconOnly: true }]} />
        <Stepper label="Parallel uploads" value={3} onChange={noop} />
        <TextField label="Folder name" error="A folder with this name already exists" defaultValue="Book 1" />
        <SearchField value="" onChange={noop} placeholder="Search" keys="Ctrl+K" />
        <Breadcrumbs items={[{ id: "a", label: "Sayan's vault" }, { id: "b", label: "The Series" }]} onNavigate={noop} />
        <PiecesStrip total={42} />
        <ProgressBar label="Upload" done={3} total={10} />
        <StatusPill status="connected" />
        <AvatarStack people={[{ name: "Sayan" }, { name: "Rohit Das" }, { name: "Mia" }, { name: "Jo" }]} />
        <Badge tone="marigold">1 needs you</Badge>
        <EmptyState title="Nothing starred yet" actions={<Button>Browse files</Button>}>
          Star files to find them here.
        </EmptyState>
        <SkeletonRows rows={2} />
        <ToastView message="Link copied" icon="link" onDismiss={noop} />
      </main>
    );
    expect(await violations(container)).toEqual([]);
  });

  it("menus, dialogs, tree, list and grid", async () => {
    const { container } = render(
      <main>
        <MenuList label="Actions" autoFocus={false} items={[{ id: "a", label: "Open", keys: "Enter" }, { type: "separator" }, { id: "b", label: "Delete", disabled: true, why: "Not yours" }]} />
        <DialogSurface role="dialog" aria-modal="true" aria-labelledby="t" titleId="t" title="Rename" onClose={noop} footer={<Button>Cancel</Button>}>
          <TextField label="Name" defaultValue="Act 1.mp4" />
        </DialogSurface>
        <Tree label="Folders" nodes={[{ id: "s", label: "The Series", children: [{ id: "b", label: "Book 1" }] }, { id: "p", label: "Photos" }]} defaultExpanded={["s"]} selectedId="b" />
        <SelectionBar count={2} size={1000} onClear={noop} actions={[{ id: "d", label: "Download", icon: "download", onClick: noop }]} />
        <FileList label="Files" items={acts(4)} menu={() => []} />
        <FileGrid label="Files as tiles" items={[{ id: "f", name: "Extras", kind: "folder" }, ...acts(2)]} />
      </main>
    );
    expect(await violations(container)).toEqual([]);
  });
});
