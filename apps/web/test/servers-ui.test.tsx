import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { FileEntry } from "@/lib/db";

// Website W1-W4: the server rail and catalogue, server settings, the invite
// page and Move or rename. Rendered to HTML without a browser, like
// vault-channel-ui.test.tsx; the logic behind them is plain functions.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useParams: () => ({ id: "sp_1", code: "AbCd1234efgh" }),
  useSearchParams: () => new URLSearchParams(),
}));

const cat = await import("@/lib/catalogue");
const { ServerRail, Breadcrumb, FolderGrid, MoveRenameDialog, ServerHeader, JoinServerPanel } = await import("@/components/Servers");
const { ServerNameForm, MemberList, InviteSection, LeaveSection } = await import("@/components/ServerSettings");
const { JoinCard, signInHref } = await import("@/components/JoinCard");
const { default: FileCard } = await import("@/components/FileCard");
const { default: LibraryPage } = await import("@/app/page");
const { default: ServerSettingsPage } = await import("@/app/servers/[id]/page");
const { default: JoinPage } = await import("@/app/join/[code]/page");

const entry = (id: string, folder: string, extra: Partial<FileEntry> = {}): FileEntry => ({
  version: 1, fileId: id, title: `Title ${id}`, originalFilename: `${id}.mp4`, size: 2048, mimeType: "video/mp4", chunkSize: 1024,
  totalChunks: 2, fileSha256: "", createdAt: "2026-12-05T00:00:00.000Z", chunks: [],
  _serverName: "Film club", _guildId: "111", _canDelete: false, _serverId: "sp_1", _folder: folder,
  _uploader: { id: "u2", name: "friend" }, _canEdit: false, ...extra,
});
const noop = () => {};

describe("W1 catalogue helpers", () => {
  const files = [entry("a", ""), entry("b", "Movies"), entry("c", "Movies/2024"), entry("d", "Movies/2024"), entry("e", "Music"),
    entry("x", "", { _serverId: "sp_2" }), entry("o", "", { _serverId: null })];

  it("initials for the rail", () => {
    expect(cat.initials("Film club")).toBe("FC");
    expect(cat.initials("rein's server")).toBe("RS");
    expect(cat.initials("vault")).toBe("VA");
    expect(cat.initials("  ")).toBe("?");
  });

  it("one server's files; 'Other files' has those in none of your servers", () => {
    const both = [{ id: "sp_1" }, { id: "sp_2" }];
    expect(cat.filesOfServer(files, "sp_1", both).map((f) => f.fileId)).toEqual(["a", "b", "c", "d", "e"]);
    expect(cat.filesOfServer(files, cat.OTHER_FILES, both).map((f) => f.fileId)).toEqual(["o"]);
    const sp1 = { id: "sp_1", name: "Film club", role: "owner" as const, fileCount: 5 };
    // sp_2 isn't on the rail (left or removed): its file joins Other files
    const rail = cat.railServers([sp1], files);
    expect(rail.map((s) => [s.id, s.fileCount])).toEqual([["sp_1", 5], ["other", 2]]);
    expect(cat.filesOfServer(files, cat.OTHER_FILES, [sp1]).map((f) => f.fileId)).toEqual(["x", "o"]);
    expect(cat.railServers([sp1], [entry("a", "")]).map((s) => s.id)).toEqual(["sp_1"]);
    expect(cat.railServers([], [entry("a", "")]).map((s) => s.id)).toEqual(["other"]);
  });

  it("a folder shows its subfolders, with file counts at any depth, and its own files", () => {
    const sp1 = cat.filesOfServer(files, "sp_1", [{ id: "sp_1" }]);
    const top = cat.folderView(sp1, "");
    expect(top.folders).toEqual([
      { name: "Movies", path: "Movies", count: 3 },
      { name: "Music", path: "Music", count: 1 },
    ]);
    expect(top.files.map((f) => f.fileId)).toEqual(["a"]);
    const movies = cat.folderView(sp1, "Movies");
    expect(movies.folders).toEqual([{ name: "2024", path: "Movies/2024", count: 2 }]);
    expect(movies.files.map((f) => f.fileId)).toEqual(["b"]);
    // "Movies" must not match "Movies2"
    expect(cat.folderView([entry("z", "Movies2")], "Movies")).toEqual({ folders: [], files: [] });
  });

  it("breadcrumb, folder list and search across folders", () => {
    expect(cat.breadcrumb("Movies/2024")).toEqual([
      { name: "All files", path: "" }, { name: "Movies", path: "Movies" }, { name: "2024", path: "Movies/2024" },
    ]);
    expect(cat.allFolders(files)).toEqual(["Movies", "Movies/2024", "Music"]);
    expect(cat.searchFiles(files, "title c").map((f) => f.fileId)).toEqual(["c"]);
    expect(cat.searchFiles(files, "2024").map((f) => f.fileId)).toEqual(["c", "d"]);
    expect(cat.searchFiles(files, "FRIEND")).toHaveLength(files.length);
    expect(cat.searchFiles(files, "  ")).toHaveLength(files.length);
  });

  it("reads an invite link or a bare code", () => {
    expect(cat.inviteCodeFrom("https://discvault.example/join/AbCd1234efgh")).toBe("AbCd1234efgh");
    expect(cat.inviteCodeFrom("  AbCd1234efgh ")).toBe("AbCd1234efgh");
    expect(cat.inviteCodeFrom("AbCd1234efghX")).toBeNull();
    expect(cat.inviteCodeFrom("hello")).toBeNull();
  });
});

describe("W1 the server rail and catalogue", () => {
  const servers = [
    { id: "sp_1", name: "Film club", role: "owner" as const, fileCount: 3 },
    { id: "sp_2", name: "music", role: "member" as const, fileCount: 1 },
  ];

  it("round initials, the open server marked, an owner badge, and + to join", () => {
    const html = renderToStaticMarkup(<ServerRail servers={servers} selected="sp_2" onSelect={noop} onJoin={noop} />);
    expect(html).toContain('aria-label="Servers"');
    expect(html).toMatch(/title="Film club \(yours\)"[^>]*>FC<span aria-label="Owner"/);
    expect(html).toMatch(/aria-current="page" title="music"/);
    expect(html.match(/aria-label="Owner"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Join a server"');
  });

  it("the breadcrumb links back up; the open folder is plain text", () => {
    const html = renderToStaticMarkup(<Breadcrumb path="Movies/2024" onOpen={noop} />);
    expect(html).toMatch(/<button[^>]*>All files<\/button>.*<button[^>]*>Movies<\/button>.*aria-current="page">2024</);
  });

  it("folder tiles with how many files", () => {
    const html = renderToStaticMarkup(<FolderGrid folders={[{ name: "Movies", path: "Movies", count: 3 }, { name: "Solo", path: "Solo", count: 1 }]} onOpen={noop} />);
    expect(html).toContain("Movies");
    expect(html).toContain("3 files");
    expect(html).toContain("1 file<");
    expect(renderToStaticMarkup(<FolderGrid folders={[]} onOpen={noop} />)).toBe("");
  });

  it("the header names the server, its size and members, and links to its settings", () => {
    const html = renderToStaticMarkup(
      <ServerHeader server={{ id: "sp_1", name: "Film club", role: "owner", fileCount: 3, totalBytes: 3 * 1024 * 1024, memberCount: 2 }} settingsHref="/servers/sp_1" />
    );
    expect(html).toContain("Film club");
    expect(html).toContain("3 files · 3.0 MB · 2 members · you own it");
    expect(html).toContain('href="/servers/sp_1"');
    expect(html).toContain("Server settings");
    const member = renderToStaticMarkup(
      <ServerHeader server={{ id: "sp_2", name: "music", role: "member", fileCount: 0, canUpload: false, canUploadFromWeb: false }} settingsHref="/servers/sp_2" />
    );
    expect(member).toContain(">Members<");
    expect(member).toContain("you can download from it");
  });

  it("a file shows its uploader; Move only for those who may change it; the folder while searching", () => {
    const plain = renderToStaticMarkup(<FileCard manifest={entry("a", "Movies/2024")} onDeleted={noop} onEdit={noop} />);
    expect(plain).toContain("Uploaded by");
    expect(plain).toContain("friend");
    expect(plain).not.toContain(">Move<");
    expect(plain).not.toContain(">Delete<");
    const mine = renderToStaticMarkup(
      <FileCard manifest={entry("a", "Movies/2024", { _canEdit: true, _canDelete: true })} onDeleted={noop} onEdit={noop} showFolder />
    );
    expect(mine).toContain(">Move<");
    expect(mine).toContain(">Delete<");
    expect(mine).toContain("In Movies / 2024");
  });

  it("the join panel takes a link", () => {
    const html = renderToStaticMarkup(<JoinServerPanel onSubmit={noop} onClose={noop} error="That doesn't look like an invite link." />);
    expect(html).toContain("Paste the invite link");
    expect(html).toContain("That doesn&#x27;t look like an invite link.");
  });

  it("the library page renders with the rail's place and the catalogue", () => {
    const html = renderToStaticMarkup(<LibraryPage />);
    expect(html).toContain("Loading your files");
    expect(html).toContain('placeholder="Search this server"');
  });
});

describe("W4 Move or rename", () => {
  it("lists the top level and every folder, the current one picked, and takes a new path", () => {
    const html = renderToStaticMarkup(
      <MoveRenameDialog title="Holiday" folder="Movies" folders={["Movies", "Movies/2024", "Music"]} saving={false} error={null} onSave={noop} onClose={noop} />
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('value="Holiday"');
    expect(html.match(/type="radio"/g)).toHaveLength(4);
    // React may write checked before or after value: look inside each radio tag
    const picked = (value: string) => new RegExp(`<input(?=[^>]*type="radio")(?=[^>]*value="${value}")(?=[^>]*checked="")[^>]*>`);
    expect(html).toMatch(picked("Movies"));
    expect(html).not.toMatch(picked("Music"));
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toContain("Top level");
    expect(html).toContain("Movies / 2024");
    expect(html).toContain('id="move-folder-path"');
    expect(html).toContain(">Save<");
  });

  it("shows the server's refusal", () => {
    const html = renderToStaticMarkup(
      <MoveRenameDialog title="x" folder="" folders={[]} saving error="A folder name is at most 64 characters" onSave={noop} onClose={noop} />
    );
    expect(html).toContain("A folder name is at most 64 characters");
    expect(html).toContain(">Saving<");
    expect(html).toMatch(/<input(?=[^>]*type="radio")(?=[^>]*value="")(?=[^>]*checked="")[^>]*>/);
  });
});

describe("W2 server settings", () => {
  const members = [
    { userId: "u1", name: "owner", avatarUrl: null, role: "owner" as const, canUpload: true, joinedAt: "2026-12-01T00:00:00.000Z" },
    { userId: "u2", name: "friend", avatarUrl: "https://cdn.discordapp.com/avatars/u2/h.png?size=64", role: "member" as const, canUpload: false, joinedAt: "2026-12-02T00:00:00.000Z" },
  ];

  it("the owner renames; members only read the name", () => {
    const owner = renderToStaticMarkup(<ServerNameForm name="Film club" canRename saving={false} error={null} onSave={noop} />);
    expect(owner).toContain('id="server-name"');
    expect(owner).toContain('value="Film club"');
    expect(owner).toContain(">Rename<");
    const member = renderToStaticMarkup(<ServerNameForm name="Film club" canRename={false} saving={false} error={null} onSave={noop} />);
    expect(member).not.toContain("<input");
    expect(member).toContain("Only the server&#x27;s owner can rename it.");
  });

  it("members: owner badge, what each can do; Remove for the owner, never on the owner", () => {
    const owner = renderToStaticMarkup(<MemberList members={members} canRemove removing={null} error={null} onRemove={noop} />);
    expect(owner).toContain("Members (2)");
    expect(owner).toContain(">Owner<");
    expect(owner).toContain("Adds and downloads files");
    expect(owner).toContain("Downloads files ·");
    expect(owner.match(/>Remove</g)).toHaveLength(1);
    expect(owner).toContain('src="https://cdn.discordapp.com/avatars/u2/h.png?size=64"');
    const member = renderToStaticMarkup(<MemberList members={members} canRemove={false} removing={null} error={null} onRemove={noop} />);
    expect(member).not.toContain(">Remove<");
  });

  it("invites: make a link, copy the new one (shown once), revoke live ones by hint", () => {
    const html = renderToStaticMarkup(
      <InviteSection
        invites={[
          { hint: "AbCd", createdAt: "2026-12-10T00:00:00.000Z", expiresAt: "2026-12-17T00:00:00.000Z", maxUses: 5, uses: 2 },
          { hint: "WxYz", createdAt: "2026-12-11T00:00:00.000Z", expiresAt: null, maxUses: null, uses: 0 },
        ]}
        created={{ url: "https://discvault.example/join/AbCd1234efgh", hint: "AbCd" }}
        copied={false}
        creating={false}
        revoking={null}
        error={null}
        onCreate={noop}
        onCopy={noop}
        onRevoke={noop}
      />
    );
    expect(html).toContain(">Make a link<");
    for (const label of ["1 day", "7 days", "30 days", "Never"]) expect(html).toContain(`>${label}</option>`);
    expect(html).toMatch(/<option value="7" selected="">7 days/);
    expect(html).toContain("https://discvault.example/join/AbCd1234efgh");
    expect(html).toContain("shown only this once");
    expect(html).toContain(">Copy<");
    expect(html).toContain("Links that still work (2)");
    expect(html).toContain("AbCd…");
    expect(html).toContain("2 of 5 used");
    expect(html).toContain("never expires · 0 used");
    expect(html.match(/>Revoke</g)).toHaveLength(2);
  });

  it("copied, and no links yet", () => {
    const html = renderToStaticMarkup(
      <InviteSection invites={[]} created={{ url: "u", hint: "h" }} copied creating={false} revoking={null} error={null} onCreate={noop} onCopy={noop} onRevoke={noop} />
    );
    expect(html).toContain(">Copied<");
    expect(html).toContain("None. Make one above.");
  });

  it("members can leave", () => {
    expect(renderToStaticMarkup(<LeaveSection leaving={false} error={null} onLeave={noop} />)).toContain(">Leave this server<");
  });

  it("the settings page renders", () => {
    expect(renderToStaticMarkup(<ServerSettingsPage />)).toContain("Back to the files");
  });
});

describe("W3 the invite page", () => {
  const server = { name: "Film club", ownerName: "owner", memberCount: 2, fileCount: 7 };

  it("signed out: the preview, and sign-in that comes back to this page", () => {
    expect(signInHref("AbCd1234efgh")).toBe("/api/auth/login?next=%2Fjoin%2FAbCd1234efgh");
    const html = renderToStaticMarkup(<JoinCard state={{ kind: "preview", server, signedIn: false }} code="AbCd1234efgh" onJoin={noop} onSignIn={noop} />);
    expect(html).toContain("owner invited you to");
    expect(html).toContain("Film club");
    expect(html).toMatch(/Members<\/dt><dd[^>]*>2</);
    expect(html).toMatch(/Files<\/dt><dd[^>]*>7</);
    expect(html).toContain('href="/api/auth/login?next=%2Fjoin%2FAbCd1234efgh"');
    expect(html).toContain("Sign in with Discord to join");
  });

  it("signed in: Join; then joining; a refusal is shown", () => {
    expect(renderToStaticMarkup(<JoinCard state={{ kind: "preview", server, signedIn: true }} code="c" onJoin={noop} onSignIn={noop} />)).toContain(">Join Film club<");
    expect(renderToStaticMarkup(<JoinCard state={{ kind: "joining", server }} code="c" onJoin={noop} onSignIn={noop} />)).toContain(">Joining<");
    const failed = renderToStaticMarkup(
      <JoinCard state={{ kind: "failed", server, message: "You were removed from this server" }} code="c" onJoin={noop} onSignIn={noop} />
    );
    expect(failed).toContain("You were removed from this server");
  });

  it("an invalid link says so", () => {
    const html = renderToStaticMarkup(
      <JoinCard state={{ kind: "invalid", message: "This invite is invalid or has expired" }} code="c" onJoin={noop} onSignIn={noop} />
    );
    expect(html).toContain("Invite not found");
    expect(html).toContain("This invite is invalid or has expired");
    expect(html).not.toContain("Sign in with Discord");
  });

  it("the page renders, opening the invite", () => {
    expect(renderToStaticMarkup(<JoinPage />)).toContain("Opening the invite");
  });
});
