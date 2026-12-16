/**
 * The one suite every DriveBackend must pass (ARCHITECTURE §6.1), over the seeded series data:
 * Sayan's vault (The Series / Book 1-5 / Session 1-8 / Act 1-8), Film Night (Rohit's, download
 * only for Sayan) and Family photos (Priya's). Each test gets a fresh backend.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { DriveBackend } from "../src/backend";
import { DRIVE_IDS, FIXTURE_USERS, fakeContent } from "../src/fake/fixture";
import { indexFolders } from "../src/paths";
import { type Account, DriveError, type DriveFile, type DriveFolder } from "../src/types";

const V = DRIVE_IDS.vault;
const F = DRIVE_IDS.film;

export function runContract(name: string, make: () => Promise<{ backend: DriveBackend; me: Account }>): void {
  describe(`DriveBackend contract: ${name}`, () => {
    let b: DriveBackend;
    let me: Account;
    beforeEach(async () => {
      ({ backend: b, me } = await make());
    });

    const session = async (book: number, s: number) => b.list({ view: "folder", driveId: V, folderId: `fo_b${book}s${s}` });
    const folderNamed = async (path: string): Promise<DriveFolder | undefined> =>
      (await b.folders(V)).find((f) => f.path.toLowerCase() === path.toLowerCase());
    const rejects = async (p: Promise<unknown>): Promise<DriveError> => {
      try {
        await p;
      } catch (e) {
        expect(e).toBeInstanceOf(DriveError);
        return e as DriveError;
      }
      throw new Error("expected the call to fail");
    };

    it("says who is signed in, and the server answers", async () => {
      const who = await b.me();
      expect(who?.id).toBe(me.id);
      expect(who?.name).toBe("Sayan");
      expect(await b.ping(2000)).toBe(true);
      expect(b.connection()).toBe("connected");
    });

    it("lists the signed-in account; one account unless the backend holds several", async () => {
      const list = (await b.accounts?.()) ?? [];
      expect(list.filter((a) => a.active).map((a) => a.id)).toEqual([me.id]);
      expect(list[0]).toMatchObject({ id: me.id, name: "Sayan", active: true });
      if (!b.capabilities.multiAccount) expect(list).toHaveLength(1);
    });

    it("lists the drives with roles and counts", async () => {
      const drives = await b.drives();
      const byId = new Map(drives.map((d) => [d.id, d]));
      expect(byId.get(V)).toMatchObject({ name: "Sayan's vault", role: "owner", canUpload: true });
      expect(byId.get(F)).toMatchObject({ name: "Film Night", role: "member", canUpload: false });
      expect(byId.get(DRIVE_IDS.family)).toMatchObject({ role: "member", canUpload: true, uploadLimitBytes: 100 * 1024 * 1024 });
      expect(byId.get(V)?.fileCount).toBeGreaterThanOrEqual(320);
      expect(byId.has(DRIVE_IDS.bookclub)).toBe(false);
    });

    it("gives the folder tree: The Series has 5 books of 8 sessions, with totals", async () => {
      const folders = await b.folders(V);
      const idx = indexFolders(folders);
      const books = idx.children.get("fo_series") ?? [];
      expect(books.map((x) => x.name)).toEqual(["Book 1", "Book 2", "Book 3", "Book 4", "Book 5"]);
      for (const book of books) expect((idx.children.get(book.id) ?? []).length).toBe(8);
      expect(idx.byId.get("fo_series")?.stats?.files).toBe(320);
      expect(idx.byId.get("fo_b1s1")?.stats?.files).toBe(8);
      expect(idx.byId.get("fo_oldphone")?.stats?.files).toBe(0);
      expect(folders.some((f) => f.id === "fo_temp")).toBe(false); // in Trash
    });

    it("lists a session: 8 acts with their pieces", async () => {
      const l = await session(1, 1);
      expect(l.folders).toEqual([]);
      expect(l.files.map((f) => f.name).sort()).toEqual(["Act 1.mp4", "Act 2.mp4", "Act 3.mp4", "Act 4.mp4", "Act 5.mp4", "Act 6.mp4", "Act 7.mp4", "Act 8.mp4"]);
      for (const f of l.files) {
        expect(f.pieces).toBe(Math.ceil(f.size / (9 * 1024 * 1024)));
        expect(f.folderPath).toBe("The Series/Book 1/Session 1");
        expect(f.driveId).toBe(V);
        expect(f.canEdit).toBe(true);
      }
      expect(l.files.find((f) => f.name === "Act 2.mp4")?.starred).toBe(true);
      const top = await b.list({ view: "folder", driveId: V, folderId: null });
      expect(top.folders.map((f) => f.name).sort()).toEqual(["Backups", "Photos", "The Series"]);
      expect(top.folders.find((f) => f.name === "The Series")?.stats?.files).toBe(320);
      expect(top.files.map((f) => f.name)).toContain("Wedding film.mp4");
    });

    it("creates a folder, and refuses the same name again in any case", async () => {
      const f = await b.createFolder({ driveId: V, folderId: "fo_series" }, "Extras");
      expect(f).toMatchObject({ name: "Extras", path: "The Series/Extras", parentId: "fo_series", driveId: V });
      const e = await rejects(b.createFolder({ driveId: V, folderId: "fo_series" }, "extras"));
      expect(e.status).toBe(409);
      expect(e.message).toBe("A folder with this name is already here");
      expect((await b.list({ view: "folder", driveId: V, folderId: "fo_series" })).folders.map((x) => x.name)).toContain("Extras");
    });

    it("renames a file and a folder; paths inside follow", async () => {
      await b.rename({ kind: "file", id: "vv_b1s1a1" }, "Act 1 (final).mp4");
      expect((await session(1, 1)).files.find((f) => f.id === "vv_b1s1a1")?.name).toBe("Act 1 (final).mp4");
      await b.rename({ kind: "folder", id: "fo_b1" }, "Book One");
      expect((await folderNamed("The Series/Book One/Session 1"))?.id).toBe("fo_b1s1");
      expect((await session(1, 1)).files[0]?.folderPath).toBe("The Series/Book One/Session 1");
      const e = await rejects(b.rename({ kind: "folder", id: "fo_b2" }, "book one"));
      expect(e.status).toBe(409);
    });

    it("moves a file and a folder", async () => {
      const r = await b.move([{ kind: "file", id: "vv_b1s1a8" }], { driveId: V, folderId: "fo_backups" });
      expect(r).toEqual({ done: 1, refused: [] });
      expect((await b.list({ view: "folder", driveId: V, folderId: "fo_backups" })).files.map((f) => f.id)).toContain("vv_b1s1a8");
      expect((await session(1, 1)).files).toHaveLength(7);

      const r2 = await b.move([{ kind: "folder", id: "fo_b5" }], { driveId: V, folderId: "fo_backups" });
      expect(r2.done).toBe(1);
      expect((await folderNamed("Backups/Book 5/Session 3"))?.id).toBe("fo_b5s3");
      expect((await session(5, 3)).files[0]?.folderPath).toBe("Backups/Book 5/Session 3");

      const into = await b.move([{ kind: "folder", id: "fo_series" }], { driveId: V, folderId: "fo_b1s1" });
      expect(into.done).toBe(0);
      expect(into.refused).toHaveLength(1);
    });

    it("stars and unstars; Starred lists them", async () => {
      const before = await b.list({ view: "starred" });
      expect(before.files.map((f) => f.id)).toEqual(expect.arrayContaining(["vv_wedding0", "vv_b1s1a2"]));
      expect(before.folders.map((f) => f.id)).toContain("fo_series");
      expect(before.folders.find((f) => f.id === "fo_series")?.stats?.files).toBe(320);

      expect((await b.star([{ kind: "file", id: "vv_b2s2a2" }, { kind: "folder", id: "fo_photos" }], true)).done).toBe(2);
      const after = await b.list({ view: "starred" });
      expect(after.files.map((f) => f.id)).toContain("vv_b2s2a2");
      expect(after.folders.map((f) => f.id)).toContain("fo_photos");

      await b.star([{ kind: "file", id: "vv_wedding0" }], false);
      expect((await b.list({ view: "starred" })).files.map((f) => f.id)).not.toContain("vv_wedding0");
    });

    it("lists Recent newest first", async () => {
      const r = await b.list({ view: "recent" });
      expect(r.files.map((f) => f.id).slice(0, 2)).toEqual(["vv_b1s1a1", "vv_wedding0"]);
      expect(r.files[0]?.openedAt).toBeTruthy();
    });

    it("sends a file and a folder to Trash, lists them, and restores them in place", async () => {
      const initial = await b.list({ view: "trash" });
      expect(initial.folders.map((f) => f.id)).toEqual(["fo_temp"]);
      // Temp went with Scratch.txt inside: Empty Trash can say so.
      expect(initial.folders[0]?.stats).toEqual({ files: 1, bytes: 3_102, pieces: 1 });
      expect(initial.files.map((f) => f.id)).toEqual(["vv_goareel0", "vv_olddraft"]); // newest first; Scratch.txt is inside Temp
      expect(initial.files.map((f) => f.trashedBy)).toEqual([FIXTURE_USERS.priya.id, FIXTURE_USERS.sayan.id]);

      const r = await b.trash([{ kind: "file", id: "vv_passport" }, { kind: "folder", id: "fo_b3" }]);
      expect(r).toEqual({ done: 2, refused: [] });
      expect((await b.list({ view: "folder", driveId: V, folderId: null })).files.map((f) => f.id)).not.toContain("vv_passport");
      expect((await b.folders(V)).some((f) => f.id === "fo_b3s1")).toBe(false);
      expect((await b.folders(V)).find((f) => f.id === "fo_series")?.stats?.files).toBe(256);

      const t = await b.list({ view: "trash" });
      expect(t.folders.map((f) => f.id)).toContain("fo_b3");
      expect(t.folders.map((f) => f.id)).not.toContain("fo_b3s1");
      expect(t.files.map((f) => f.id)).toContain("vv_passport");
      expect(t.files.map((f) => f.id)).not.toContain("vv_b3s1a1");
      expect(t.files.find((f) => f.id === "vv_passport")?.trashedBy).toBe(FIXTURE_USERS.sayan.id);

      expect((await b.restore([{ kind: "folder", id: "fo_b3" }, { kind: "file", id: "vv_passport" }])).done).toBe(2);
      expect((await session(3, 4)).files).toHaveLength(8);
      expect((await folderNamed("The Series/Book 3"))?.id).toBe("fo_b3");
      expect((await b.list({ view: "folder", driveId: V, folderId: null })).files.map((f) => f.id)).toContain("vv_passport");
    });

    it("deletes for good from Trash", async () => {
      await b.trash([{ kind: "file", id: "vv_taxes025" }]);
      const r = await b.deleteForever([{ kind: "file", id: "vv_taxes025" }, { kind: "folder", id: "fo_temp" }]);
      expect(r.done).toBe(2);
      const t = await b.list({ view: "trash" });
      expect(t.files.map((f) => f.id)).not.toContain("vv_taxes025");
      expect(t.folders).toEqual([]);
      expect((await b.restore([{ kind: "file", id: "vv_taxes025" }])).refused).toHaveLength(1);
    });

    it("empties Trash", async () => {
      await b.trash([{ kind: "folder", id: "fo_photos" }]);
      const r = await b.emptyTrash();
      expect(r.refused).toEqual([]);
      expect(r.done).toBeGreaterThanOrEqual(3);
      expect(await b.list({ view: "trash" })).toEqual({ folders: [], files: [] });
      expect((await b.folders(V)).some((f) => f.id === "fo_photos")).toBe(false);
    });

    it("searches files and folders across drives, with filters", async () => {
      const s3 = await b.search({ q: "session 3" });
      const folders = s3.filter((h) => h.item.kind === "folder").map((h) => (h.item as DriveFolder).path);
      expect(folders).toHaveLength(5);
      expect(folders).toContain("The Series/Book 2/Session 3");
      expect(s3[0]?.item.kind).toBe("folder");

      const act1 = await b.search({ q: "act 1", limit: 200 });
      const files = act1.filter((h) => h.item.kind === "file").map((h) => h.item as DriveFile);
      expect(files.length).toBe(40);
      expect(files.every((f) => f.name.startsWith("Act 1"))).toBe(true);

      const films = await b.search({ q: "", type: "video", driveId: F });
      expect(films.map((h) => h.item.name).sort()).toEqual(["Monsoon wedding.mp4", "Road trip 1998.mov", "The long night.mkv"]);
      const pdfs = await b.search({ q: "pa", type: "document" });
      expect(pdfs.map((h) => h.item.name)).toContain("Passport scan.pdf");
      expect(pdfs.every((h) => h.item.kind === "file")).toBe(true);
    });

    it("shows members and invites; makes and revokes an invite", async () => {
      const members = await b.members(V);
      expect(members[0]).toMatchObject({ name: "Sayan", role: "owner" });
      expect(members.map((m) => m.name).sort()).toEqual(["Arjun", "Priya", "Rohit Das", "Sayan"]);
      const live = await b.invites(V);
      expect(live.map((i) => i.hint)).toEqual(["Kx7Q"]);
      const inv = await b.makeInvite(V, { days: 7, maxUses: 5 });
      expect(inv.code).toMatch(/^[A-Za-z0-9_-]{12}$/);
      expect(inv.url).toContain(`/join/${inv.code}`);
      expect(inv.maxUses).toBe(5);
      expect((await b.invites(V)).map((i) => i.hint)).toContain(inv.hint);
      await b.revokeInvite(V, inv.hint);
      expect((await b.invites(V)).map((i) => i.hint)).not.toContain(inv.hint);
      const e = await rejects(b.invites(F));
      expect(e.status).toBe(403);
    });

    it("removes a member; the owner can't be removed", async () => {
      const arjun = (await b.members(V)).find((m) => m.name === "Arjun");
      await b.removeMember(V, arjun?.id as string);
      expect((await b.members(V)).map((m) => m.name)).not.toContain("Arjun");
      const owner = (await b.members(F)).find((m) => m.role === "owner");
      expect((await rejects(b.removeMember(F, owner?.id as string))).status).toBe(403);
    });

    it("joins a drive through an invite", async () => {
      const p = await b.previewInvite("BkClub_Join1");
      expect(p).toMatchObject({ driveName: "Book club", ownerName: "Arjun" });
      const d = await b.acceptInvite("BkClub_Join1");
      expect(d).toMatchObject({ id: DRIVE_IDS.bookclub, role: "member" });
      expect((await b.drives()).map((x) => x.id)).toContain(DRIVE_IDS.bookclub);
      expect((await rejects(b.previewInvite("nope0000nope"))).status).toBe(404);
    });

    it("plans a folder upload: makes the tree, merges into what's there, says where each file goes", async () => {
      const files: Array<{ path: string; size: number }> = [];
      for (let bk = 1; bk <= 2; bk++)
        for (let s = 1; s <= 2; s++) for (let a = 1; a <= 2; a++) files.push({ path: `The Series 2/Book ${bk}/Session ${s}/Act ${a}.mp4`, size: 400 * 1024 * 1024 });
      files.push({ path: "the series/BOOK 1/Session 1/Act 1.mp4", size: 123 });
      const plan = await b.planUpload({ to: { driveId: V, folderId: null }, files, folders: ["The Series 2/Notes"] });
      expect(plan.totals).toMatchObject({ files: 9, bytes: 8 * 400 * 1024 * 1024 + 123 });
      expect(plan.totals.newFolders).toBe(1 + 2 + 4 + 1);
      const merged = plan.files.find((f) => f.path.startsWith("the series"));
      expect(merged).toMatchObject({ folder: "The Series/Book 1/Session 1", folderId: "fo_b1s1", name: "Act 1.mp4" });
      expect(merged?.existing?.fileId).toBe("vv_b1s1a1");
      expect(plan.files[0]).toMatchObject({ folder: "The Series 2/Book 1/Session 1", existing: null });
      expect((await folderNamed("The Series 2/Book 2/Session 2"))).toBeTruthy();
      expect((await folderNamed("The Series 2/Notes"))).toBeTruthy();

      const e = await rejects(b.planUpload({ to: { driveId: F, folderId: null }, files: [{ path: "x.bin", size: 1 }] }));
      expect(e.status).toBe(409);
    });

    it("refuses changes to someone else's file in a drive you don't own", async () => {
      const movies = (await b.list({ view: "folder", driveId: F, folderId: null })).folders[0] as DriveFolder;
      const films = await b.list({ view: "folder", driveId: F, folderId: movies.id });
      expect(films.files).toHaveLength(3);
      expect(films.files.every((f) => !f.canEdit)).toBe(true);
      const id = films.files[0]?.id as string;
      const r = await b.trash([{ kind: "file", id }]);
      expect(r.done).toBe(0);
      expect(r.refused).toHaveLength(1);
      expect(r.refused[0]?.id).toBe(id);
      expect((await rejects(b.rename({ kind: "file", id }, "Mine.mkv"))).status).toBe(403);
      expect((await b.move([{ kind: "file", id }], { driveId: F, folderId: null })).refused).toHaveLength(1);
      // Starring is your own: allowed.
      expect((await b.star([{ kind: "file", id }], true)).done).toBe(1);
    });

    it("lists the vault channel and bot servers; edits and removes a bot server", async () => {
      const channels = b.channels?.bind(b);
      expect(channels).toBeTypeOf("function");
      const c = await (channels as NonNullable<typeof channels>)();
      expect(c.vault).toMatchObject({ guildId: "200000000000000001", channelId: "300000000000000001" });
      expect(c.bots.map((x) => x.guildName)).toEqual(["Sayan's old server"]);
      await b.saveBotServer?.({ guildId: "200000000000000009", vaultChannelIds: ["300000000000000012"], manifestChannelId: "300000000000000010" });
      expect((await b.channels?.())?.bots[0]?.vaultChannelIds).toEqual(["300000000000000012"]);
      expect((await rejects(b.saveBotServer?.({ guildId: "200000000000000009", vaultChannelIds: [], manifestChannelId: "1" }) as Promise<void>)).status).toBe(400);
      await b.removeBotServer?.("200000000000000009");
      expect((await b.channels?.())?.bots).toEqual([]);
    });

    it("renames a drive you own; refuses one you don't", async () => {
      await b.renameDrive?.(V, "Sayan's archive");
      expect((await b.drives()).find((d) => d.id === V)?.name).toBe("Sayan's archive");
      expect((await rejects(b.renameDrive?.(F, "Mine") as Promise<void>)).status).toBe(403);
    });

    it("streams one file's bytes (openFile), and counts it as opened", async () => {
      expect(b.openFile).toBeTypeOf("function");
      const open = b.openFile?.bind(b) as NonNullable<DriveBackend["openFile"]>;
      const act = (await session(1, 2)).files.find((f) => f.name === "Act 5.mp4") as DriveFile;
      const { stream, size } = await open({ kind: "file", id: act.id });
      const chunks: Uint8Array[] = [];
      const reader = stream.getReader();
      for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value);
      const got = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) {
        got.set(c, at);
        at += c.length;
      }
      const want = fakeContent(act);
      expect(size).toBe(want.length);
      expect([...got]).toEqual([...want]);
      expect((await b.list({ view: "recent" })).files[0]?.id).toBe(act.id);
      const e = await rejects(open({ kind: "file", id: "vv_nothere" }));
      expect(e.status).toBe(404);
    });

    it("lists every file inside a folder at any depth (filesIn)", async () => {
      const filesIn = b.filesIn?.bind(b) as NonNullable<DriveBackend["filesIn"]>;
      expect(filesIn).toBeTypeOf("function");
      const book = await filesIn({ driveId: V, folderId: "fo_b2" });
      expect(book).toHaveLength(64);
      expect(new Set(book.map((f) => f.folderPath.split("/").slice(0, 2).join("/")))).toEqual(new Set(["The Series/Book 2"]));
      expect((await filesIn({ driveId: V, folderId: "fo_series" })).length).toBe(320);
      expect((await rejects(filesIn({ driveId: V, folderId: "fo_nothere" }))).status).toBe(404);
    });

    it("explains a missing folder", async () => {
      const e = await rejects(b.list({ view: "folder", driveId: V, folderId: "fo_nothere" }));
      expect(e.status).toBe(404);
    });
  });
}
