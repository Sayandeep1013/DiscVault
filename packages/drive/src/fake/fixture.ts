import type { Account, ChannelSetup, Drive, DriveFile, DriveFolder, Invite, Member, Person } from "../types";

/**
 * The seeded data for tests, the gallery and screen work: Sayan's vault with the recorded series
 * (The Series / Book 1-5 / Session 1-8 / Act 1-8.mp4, 320 files), photos, backups and a big film,
 * plus two drives shared with him. Everything is deterministic: same ids, sizes and dates every time.
 */

export const FIXTURE_NOW = new Date("2026-12-16T15:00:00Z");

export const FIXTURE_USERS = {
  sayan: { id: "100000000000000001", name: "Sayan" },
  rohit: { id: "100000000000000002", name: "Rohit Das" },
  priya: { id: "100000000000000003", name: "Priya" },
  arjun: { id: "100000000000000004", name: "Arjun" },
} as const satisfies Record<string, Person>;

export const MiB = 1024 * 1024;
export const GiB = 1024 * MiB;
/** One piece on Discord. */
export const PIECE_BYTES = 9 * MiB;
export const piecesOf = (bytes: number): number => Math.max(1, Math.ceil(bytes / PIECE_BYTES));

export const DRIVE_IDS = {
  vault: "sp_sayanvault01",
  film: "sp_filmnight001",
  family: "sp_familyphoto1",
  bookclub: "sp_bookclub0001",
} as const;

export interface Fixture {
  me: Account;
  /** The drives `me` is a member of (counts are filled in from the files). */
  drives: Drive[];
  /** Live folders (Trash's are in `trash`). */
  folders: DriveFolder[];
  /** Live files. */
  files: DriveFile[];
  trash: { files: DriveFile[]; folders: DriveFolder[] };
  recents: Array<{ fileId: string; openedAt: string }>;
  members: Record<string, Member[]>;
  invites: Record<string, Invite[]>;
  /** A drive `me` isn't in yet, reachable through an invite code (Join). */
  invitable: { code: string; drive: Drive; members: Member[] } | null;
  /**
   * More accounts of the same person, for several accounts signed in at once (T4): who they are,
   * and what each has starred and opened. Their drives are the ones `members` lists them in.
   */
  others?: OtherAccount[];
  /** `me`'s vault channel and bot servers (Settings > Drives and channels). */
  channels?: ChannelSetup;
}

export interface OtherAccount {
  account: Account;
  /** "file:vv_x" or "folder:fo_y". */
  stars: string[];
  recents: Array<{ fileId: string; openedAt: string }>;
}

const MIME: Record<string, string> = {
  mp4: "video/mp4",
  mkv: "video/x-matroska",
  mov: "video/quicktime",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  pdf: "application/pdf",
  zip: "application/zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  md: "text/markdown",
  txt: "text/plain",
  vcf: "text/vcard",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
};

/** A MIME type from a file name, as the server stores it. */
export function mimeOf(name: string): string {
  const ext = name.includes(".") ? (name.split(".").pop() ?? "").toLowerCase() : "";
  return MIME[ext] ?? "application/octet-stream";
}

/** A deterministic 64-character hex "SHA-256" for an id. */
export function fakeSha(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  let out = "";
  for (let i = 0; i < 8; i++) {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return out;
}

/**
 * A fake file's bytes: deterministic and small (1-4 KB, never more than its size), the same from
 * FakeBackend.openFile and the tests' mock /api/download, so a downloaded tree can be checked.
 */
export function fakeContent(f: { id: string; name: string; size: number }): Uint8Array {
  const head = new TextEncoder().encode(`${f.name}\n${fakeSha(f.id)}\n`);
  const want = Math.max(0, Math.min(f.size, 1024 + (Number.parseInt(fakeSha(f.id).slice(0, 4), 16) % 3072)));
  const out = new Uint8Array(want);
  for (let i = 0; i < want; i++) out[i] = head[i % head.length] as number;
  return out;
}

const iso = (y: number, m: number, d: number, hh = 12, mm = 0) => new Date(Date.UTC(y, m - 1, d, hh, mm)).toISOString();

export function seriesFixture(now: Date = FIXTURE_NOW): Fixture {
  const { sayan, rohit, priya, arjun } = FIXTURE_USERS;
  // Dates are laid out relative to FIXTURE_NOW; a different `now` shifts them all together.
  const shift = now.getTime() - FIXTURE_NOW.getTime();
  const at = (y: number, m: number, d: number, hh = 12, mm = 0) => new Date(Date.parse(iso(y, m, d, hh, mm)) + shift).toISOString();

  const folders: DriveFolder[] = [];
  const files: DriveFile[] = [];

  const folder = (id: string, driveId: string, parent: DriveFolder | null, name: string, by: Person, createdAt: string): DriveFolder => {
    const f: DriveFolder = {
      kind: "folder",
      id,
      driveId,
      parentId: parent?.id ?? null,
      name,
      path: parent ? `${parent.path}/${name}` : name,
      createdBy: { ...by },
      createdAt,
      starred: false,
      canEdit: false,
      trashedAt: null,
      trashedWith: null,
    };
    folders.push(f);
    return f;
  };
  const file = (id: string, driveId: string, parent: DriveFolder | null, name: string, size: number, by: Person, addedAt: string): DriveFile => {
    const f: DriveFile = {
      kind: "file",
      id,
      driveId,
      name,
      originalFilename: name,
      size,
      mimeType: mimeOf(name),
      pieces: piecesOf(size),
      sha256: fakeSha(id),
      folderId: parent?.id ?? null,
      folderPath: parent?.path ?? "",
      addedAt,
      uploader: { ...by },
      starred: false,
      canEdit: false,
      trashedAt: null,
      trashedWith: null,
    };
    files.push(f);
    return f;
  };

  /* ---------------------------------------------------------------- Sayan's vault */
  const V = DRIVE_IDS.vault;
  const backups = folder("fo_backups", V, null, "Backups", sayan, at(2026, 11, 30, 9));
  folder("fo_oldphone", V, backups, "Old phone", sayan, at(2026, 11, 30, 9, 5));
  file("vv_laptop25", V, backups, "Laptop 2025.zip", Math.round(4.2 * GiB), sayan, at(2026, 11, 30, 9, 20));
  file("vv_contacts", V, backups, "Contacts.vcf", 182_340, sayan, at(2026, 11, 30, 9, 21));
  file("vv_notesmd0", V, backups, "Notes.md", 24_512, sayan, at(2026, 11, 30, 9, 22));

  const photos = folder("fo_photos", V, null, "Photos", sayan, at(2026, 12, 2, 18));
  const albums: Array<[string, string, string[]]> = [
    ["fo_ph2023", "2023", ["Diwali 01.jpg", "Diwali 02.jpg", "Mountains.png", "New year.jpg"]],
    ["fo_ph2024", "2024", ["Birthday.jpg", "Rain 01.jpg", "Rain 02.jpg", "Sunset 04.png", "Kite.jpg"]],
    ["fo_phgoa00", "Goa trip", ["Goa beach.jpg", "Goa fort.jpg", "Boat.jpg", "Night market.png", "Sunrise.jpg", "Team.jpg"]],
  ];
  albums.forEach(([id, name, pics], ai) => {
    const album = folder(id, V, photos, name, sayan, at(2026, 12, 2, 18, ai + 1));
    pics.forEach((p, i) => {
      const size = Math.round((2 + ((ai * 7 + i * 5) % 13) + (i % 3) * 0.4) * MiB);
      file(`vv_${id.slice(3)}p${i + 1}`, V, album, p, size, sayan, at(2026, 12, 2, 18, 10 + ai * 6 + i));
    });
  });

  const series = folder("fo_series", V, null, "The Series", sayan, at(2026, 12, 4, 17));
  for (let b = 1; b <= 5; b++) {
    const book = folder(`fo_b${b}`, V, series, `Book ${b}`, sayan, at(2026, 12, 4 + b, 17));
    for (let s = 1; s <= 8; s++) {
      const session = folder(`fo_b${b}s${s}`, V, book, `Session ${s}`, sayan, at(2026, 12, 4 + b, 17, s));
      for (let a = 1; a <= 8; a++) {
        const mb = 380 + (((b * 64 + s * 8 + a) * 37) % 331);
        const by = (b + s + a) % 11 === 0 ? rohit : sayan;
        file(`vv_b${b}s${s}a${a}`, V, session, `Act ${a}.mp4`, mb * MiB, by, at(2026, 12, 4 + b, 18, s * 6 + a));
      }
    }
  }

  file("vv_wedding0", V, null, "Wedding film.mp4", Math.round(41.3 * GiB), sayan, at(2026, 11, 28, 20));
  file("vv_passport", V, null, "Passport scan.pdf", Math.round(2.1 * MiB), sayan, at(2026, 11, 3, 11));
  file("vv_taxes025", V, null, "Tax papers 2025.pdf", Math.round(1.4 * MiB), sayan, at(2026, 11, 3, 11, 5));

  /* ---------------------------------------------------------------- Film Night (Rohit's) */
  const F = DRIVE_IDS.film;
  const movies = folder("fo_movies", F, null, "Movies", rohit, at(2026, 12, 1, 21));
  file("vv_film0001", F, movies, "The long night.mkv", Math.round(7.8 * GiB), rohit, at(2026, 12, 1, 21, 10));
  file("vv_film0002", F, movies, "Monsoon wedding.mp4", Math.round(4.6 * GiB), rohit, at(2026, 12, 3, 22));
  file("vv_film0003", F, movies, "Road trip 1998.mov", Math.round(2.9 * GiB), rohit, at(2026, 12, 8, 23));

  /* ---------------------------------------------------------------- Family photos (Priya's) */
  const P = DRIVE_IDS.family;
  ["Grandma 80.jpg", "Wedding 1994.jpg", "Holi.jpg", "Garden.png", "School day.jpg", "Train.jpg"].forEach((p, i) => {
    file(`vv_fam${String(i + 1).padStart(4, "0")}`, P, null, p, Math.round((3 + i * 1.7) * MiB), priya, at(2026, 12, 10 + (i % 4), 10, i * 7));
  });

  /* ---------------------------------------------------------------- stars, edits */
  const star = (id: string) => {
    const it = [...folders, ...files].find((x) => x.id === id);
    if (it) it.starred = true;
  };
  star("vv_wedding0");
  star("fo_series");
  star("vv_b1s1a2");
  star("vv_film0001");

  const owned = new Set<string>([V]);
  for (const f of files) f.canEdit = owned.has(f.driveId) || f.uploader?.id === sayan.id;
  for (const f of folders) f.canEdit = owned.has(f.driveId);

  /* ---------------------------------------------------------------- Trash */
  const temp: DriveFolder = {
    kind: "folder",
    id: "fo_temp",
    driveId: V,
    parentId: null,
    name: "Temp",
    path: "Temp",
    createdBy: { ...sayan },
    createdAt: at(2026, 12, 1, 10),
    starred: false,
    canEdit: true,
    trashedAt: at(2026, 12, 14, 16),
    trashedBy: sayan.id,
    trashedWith: "fo_temp",
  };
  const trashFile = (
    id: string,
    parent: DriveFolder | null,
    name: string,
    size: number,
    by: Person,
    addedAt: string,
    trashedAt: string,
    trashedWith: string | null
  ): DriveFile => ({
    kind: "file",
    id,
    driveId: V,
    name,
    originalFilename: name,
    size,
    mimeType: mimeOf(name),
    pieces: piecesOf(size),
    sha256: fakeSha(id),
    folderId: parent?.id ?? null,
    folderPath: parent?.path ?? "",
    addedAt,
    uploader: { ...by },
    starred: false,
    canEdit: true,
    trashedAt,
    // Whoever uploaded it deleted it.
    trashedBy: by.id,
    trashedWith,
  });
  const trash = {
    files: [
      trashFile("vv_olddraft", null, "Old draft.docx", 48_211, sayan, at(2026, 11, 20, 15), at(2026, 12, 13, 12), null),
      trashFile("vv_scratch0", temp, "Scratch.txt", 3_102, sayan, at(2026, 12, 1, 10, 5), at(2026, 12, 14, 16), "fo_temp"),
      // Priya's own upload to Sayan's vault, deleted by her: Sayan sees it as the drive's owner.
      trashFile("vv_goareel0", null, "Goa reel.mp4", 212 * MiB, priya, at(2026, 12, 14, 20), at(2026, 12, 15, 11), null),
    ],
    folders: [temp],
  };

  /* ---------------------------------------------------------------- people */
  const member = (p: Person, role: "owner" | "member", canUpload: boolean, joinedAt: string): Member => ({
    id: p.id,
    name: p.name,
    avatarUrl: null,
    role,
    canUpload,
    joinedAt,
  });
  const members: Record<string, Member[]> = {
    [V]: [
      member(sayan, "owner", true, at(2026, 11, 3, 9)),
      member(priya, "member", true, at(2026, 12, 14, 19)),
      member(rohit, "member", false, at(2026, 12, 12, 20)),
      member(arjun, "member", false, at(2026, 12, 15, 10)),
    ],
    [F]: [member(rohit, "owner", true, at(2026, 11, 20, 9)), member(sayan, "member", false, at(2026, 12, 1, 20))],
    [P]: [member(priya, "owner", true, at(2026, 10, 2, 9)), member(sayan, "member", true, at(2026, 12, 10, 9))],
  };
  const invites: Record<string, Invite[]> = {
    [V]: [{ hint: "Kx7Q", createdAt: at(2026, 12, 14, 18), expiresAt: at(2026, 12, 21, 18), maxUses: null, uses: 1 }],
  };

  const drive = (id: string, name: string, role: "owner" | "member", canUpload: boolean, limit: number | null, guildId: string): Drive => ({
    id,
    name,
    role,
    canUpload,
    uploadLimitBytes: limit,
    memberCount: members[id]?.length ?? 1,
    fileCount: 0,
    totalBytes: 0,
    guildId,
  });
  const drives: Drive[] = [
    drive(V, "Sayan's vault", "owner", true, null, "200000000000000001"),
    drive(F, "Film Night", "member", false, null, "200000000000000002"),
    drive(P, "Family photos", "member", true, 100 * MiB, "200000000000000003"),
  ];
  for (const d of drives) {
    const live = files.filter((f) => f.driveId === d.id);
    d.fileCount = live.length;
    d.totalBytes = live.reduce((n, f) => n + f.size, 0);
  }

  return {
    me: { id: sayan.id, name: sayan.name, avatarUrl: null, hasVault: true, hasDrives: true, uploadLimitBytes: null },
    drives,
    folders,
    files,
    trash,
    recents: [
      { fileId: "vv_b1s1a1", openedAt: at(2026, 12, 16, 14, 10) },
      { fileId: "vv_wedding0", openedAt: at(2026, 12, 15, 21, 30) },
      { fileId: "vv_passport", openedAt: at(2026, 12, 12, 9, 15) },
      { fileId: "vv_phgoa00p1", openedAt: at(2026, 12, 10, 19) },
    ],
    members,
    invites,
    invitable: {
      code: "BkClub_Join1",
      drive: {
        id: DRIVE_IDS.bookclub,
        name: "Book club",
        role: "member",
        canUpload: false,
        uploadLimitBytes: null,
        memberCount: 2,
        fileCount: 0,
        totalBytes: 0,
        guildId: "200000000000000004",
      },
      members: [member(arjun, "owner", true, at(2026, 11, 1, 9))],
    },
    channels: {
      vault: { guildId: "200000000000000001", channelId: "300000000000000001", connectedAt: at(2026, 11, 3, 9) },
      bots: [
        {
          guildId: "200000000000000009",
          guildName: "Sayan's old server",
          botUsername: "VaultBot",
          vaultChannelIds: ["300000000000000009", "300000000000000011"],
          manifestChannelId: "300000000000000010",
        },
      ],
    },
    // Priya's account, for two accounts signed in together: she owns Family photos and uploads to
    // Sayan's vault, so both accounts can open those two drives (Open as).
    others: [
      {
        account: { id: priya.id, name: priya.name, avatarUrl: null, hasVault: true, hasDrives: true, uploadLimitBytes: null },
        stars: ["file:vv_fam0001", "folder:fo_photos"],
        recents: [
          { fileId: "vv_fam0003", openedAt: at(2026, 12, 16, 11, 40) },
          { fileId: "vv_phgoa00p2", openedAt: at(2026, 12, 14, 21, 5) },
          { fileId: "vv_b1s1a1", openedAt: at(2026, 12, 13, 20, 15) },
        ],
      },
    ],
  };
}

/** A signed-in account with nothing yet: the first-run state. */
export function emptyFixture(): Fixture {
  const { sayan } = FIXTURE_USERS;
  return {
    me: { id: sayan.id, name: sayan.name, avatarUrl: null, hasVault: false, hasDrives: false, uploadLimitBytes: null },
    drives: [],
    folders: [],
    files: [],
    trash: { files: [], folders: [] },
    recents: [],
    members: {},
    invites: {},
    invitable: null,
  };
}
