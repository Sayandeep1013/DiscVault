import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { RailServer, UploadTargetServer } from "@/lib/catalogue";

// The upload window says where the files go, defaults to the server on
// screen, lets the person pick when several take uploads, and says why when
// the open server takes none from them. Rendered to HTML without a browser.

const cat = await import("@/lib/catalogue");
const { default: UploadModal } = await import("@/components/UploadModal");

const share: RailServer = { id: "sp_new", guildId: "100", name: "DV Share Test", role: "owner", fileCount: 0, canUpload: true, canUploadFromWeb: true };
const old: RailServer = { id: "sp_old", guildId: "200", name: "ReinD Experimental", role: "member", fileCount: 4, canUpload: false, canUploadFromWeb: true };
const readOnly: RailServer = { id: "sp_ro", guildId: "300", name: "Film club", role: "member", fileCount: 9, canUpload: false, canUploadFromWeb: false };
const other: RailServer = { id: cat.OTHER_FILES, name: "Other files", role: "member", fileCount: 2 };
const noop = () => {};
const render = (targets: UploadTargetServer[], selected: RailServer | null) =>
  renderToStaticMarkup(<UploadModal targets={targets} selected={selected} onClose={noop} onDone={noop} />);
const selectedOption = (html: string, id: string, name: string) =>
  new RegExp(`<option(?=[^>]*value="${id}")(?=[^>]*selected="")[^>]*>${name}</option>`).test(html);

describe("upload targets", () => {
  it("servers the website can upload into: a webhook vault or a bot; never Other files", () => {
    expect(cat.uploadTargets([share, old, readOnly, other])).toEqual([
      { id: "sp_new", guildId: "100", name: "DV Share Test", viaWebhook: true },
      { id: "sp_old", guildId: "200", name: "ReinD Experimental", viaWebhook: false },
    ]);
  });

  it("defaults to the open server, else the only one; with several and Other files open, nothing", () => {
    const targets = cat.uploadTargets([share, old]);
    expect(cat.defaultUploadTarget(targets, "sp_old")?.name).toBe("ReinD Experimental");
    expect(cat.defaultUploadTarget(targets, cat.OTHER_FILES)).toBeNull();
    expect(cat.defaultUploadTarget(cat.uploadTargets([share]), cat.OTHER_FILES)?.name).toBe("DV Share Test");
    expect(cat.uploadBlocked(readOnly)).toBe(true);
    expect(cat.uploadBlocked(other)).toBe(false);
    expect(cat.uploadBlocked(share)).toBe(false);
  });
});

describe("the upload window", () => {
  it("one server: says where the files go", () => {
    const html = render(cat.uploadTargets([share]), share);
    expect(html).toContain("Into DV Share Test");
    expect(html).toContain("Drop files here, or click to choose them");
  });

  it("several: a picker, set to the server on screen", () => {
    const targets = cat.uploadTargets([share, old]);
    const html = render(targets, share);
    expect(html).toContain("Into");
    expect(selectedOption(html, "sp_new", "DV Share Test")).toBe(true);
    expect(html).toContain(">ReinD Experimental</option>");
    expect(selectedOption(render(targets, old), "sp_old", "ReinD Experimental")).toBe(true);
  });

  it("Other files open and several servers: pick one first; Other files is never offered", () => {
    const html = render(cat.uploadTargets([share, old, other]), other);
    expect(html).toContain("Pick a server");
    expect(html).not.toContain(">Other files</option>");
    expect(html).not.toContain("Drop files here");
  });

  it("a server you can only download from: no upload, and why", () => {
    const html = render(cat.uploadTargets([share, readOnly]), readOnly);
    expect(html).toContain(
      "You can download from this server. To upload, connect a channel in its Discord server (Settings → Change channel)."
    );
    expect(html).not.toContain("Drop files here");
    expect(html).not.toContain("<select");
  });
});
