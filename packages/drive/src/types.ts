/**
 * What the screens see: one shape per thing, the same from every backend (web, desktop, fake).
 * Field names are camelCase, as the Rust engine's serde output will be (ARCHITECTURE §2.3, T1.3).
 * When the desktop engine exists, its generated types land in `src/generated/` and are checked
 * against these (see src/generated/README.md).
 */

/** A Discord user id. */
export type UserId = string;
/** A drive is one Discord server ("sp_…" on the server). "other" collects files that are in no listed drive. */
export type DriveId = string;

export interface Person {
  id: UserId;
  name: string;
}

export interface Account {
  id: UserId;
  name: string;
  avatarUrl: string | null;
  /** A vault channel or a bot of theirs exists: they can upload somewhere. */
  hasVault: boolean;
  /** A member of at least one drive. */
  hasDrives: boolean;
  /** The biggest file the website takes (null: no limit). */
  uploadLimitBytes: number | null;
}

export interface Drive {
  id: DriveId;
  name: string;
  /** "owner": yours. "member": shared with you. */
  role: "owner" | "member";
  /** This app can upload here (web: a vault channel or a bot of yours in this server). */
  canUpload: boolean;
  /** Uploads here go through the server's webhook path: 100 MB per file on the web. */
  uploadLimitBytes: number | null;
  memberCount: number;
  fileCount: number;
  totalBytes: number;
  /** Discord's id for the server. */
  guildId: string | null;
}

export interface DriveFile {
  kind: "file";
  id: string;
  driveId: DriveId;
  /** What people see (the manifest's title). */
  name: string;
  originalFilename: string;
  size: number;
  mimeType: string;
  /** 9 MB pieces on Discord. */
  pieces: number;
  sha256: string;
  folderId: string | null;
  /** "The Series/Book 1"; "" at the top. */
  folderPath: string;
  addedAt: string;
  uploader: Person | null;
  starred: boolean;
  /** Rename, move and delete: the uploader, or the drive's owner. */
  canEdit: boolean;
  trashedAt?: string | null;
  /** Who sent it to Trash (a Discord user id). */
  trashedBy?: UserId | null;
  /** The folder whose deletion took it to Trash, if any. */
  trashedWith?: string | null;
  openedAt?: string;
}

export interface DriveFolder {
  kind: "folder";
  id: string;
  driveId: DriveId;
  parentId: string | null;
  name: string;
  /** "The Series/Book 1" */
  path: string;
  createdBy: Person | null;
  createdAt: string;
  starred: boolean;
  /** Rename, move and delete: the drive's owner, or someone whose own things are all that's inside. */
  canEdit: boolean;
  trashedAt?: string | null;
  /** Who sent it to Trash (a Discord user id). */
  trashedBy?: UserId | null;
  trashedWith?: string | null;
  /** Totals of the live files inside, at every depth. Filled in by folders() and by list() for a folder or Starred. */
  stats?: FolderStats;
}

export interface FolderStats {
  files: number;
  bytes: number;
  pieces: number;
}

export type DriveItem = DriveFile | DriveFolder;

/** Things in Trash are deleted for good this many days after they went there (the server's purge). */
export const TRASH_DAYS = 30;

/** A file or folder, by id. */
export interface ItemRef {
  kind: "file" | "folder";
  id: string;
}

export const refOf = (item: DriveItem): ItemRef => ({ kind: item.kind, id: item.id });

/** Where a list comes from. */
export type Place =
  | { view: "folder"; driveId: DriveId; folderId: string | null }
  | { view: "starred" }
  | { view: "recent" }
  | { view: "trash"; driveId?: DriveId };

/** A folder's contents, or a view's. */
export interface Listing {
  folders: DriveFolder[];
  files: DriveFile[];
}

/** A destination for a move or an upload: a folder, or the top of a drive (folderId null). */
export interface FolderRef {
  driveId: DriveId;
  folderId: string | null;
}

/** Something an action couldn't do, and why, in words. */
export interface Refusal {
  kind: "file" | "folder";
  id: string;
  error: string;
}

export interface ActionResult {
  /** How many items it changed. */
  done: number;
  refused: Refusal[];
}

export type SearchType = "folder" | "file" | "video" | "audio" | "image" | "document" | "archive";

export interface SearchQuery {
  q: string;
  type?: SearchType;
  driveId?: DriveId;
  uploader?: UserId;
  after?: string;
  before?: string;
  minSize?: number;
  maxSize?: number;
  limit?: number;
}

export type SearchHit = { score: number; item: DriveItem };

/* ------------------------------------------------------------------ sharing */

export interface Member {
  id: UserId;
  name: string;
  avatarUrl: string | null;
  role: "owner" | "member";
  canUpload: boolean;
  joinedAt: string;
}

export interface Invite {
  hint: string;
  createdAt: string;
  expiresAt: string | null;
  maxUses: number | null;
  uses: number;
}

export interface NewInvite extends Invite {
  code: string;
  url: string;
}

export interface InvitePreview {
  driveName: string;
  ownerName: string;
  memberCount: number;
  fileCount: number;
}

/* ---------------------------------------------------------------- transfers */

/** A folder upload, announced before it starts: the tree, made on the server, and where each file goes. */
export interface UploadPlanRequest {
  to: FolderRef;
  /** Paths relative to `to`, "/"-separated: "The Series/Book 1/Session 1/Act 1.mp4". */
  files: Array<{ path: string; size: number }>;
  /** Empty folders to make as well. */
  folders?: string[];
}

export interface UploadPlan {
  to: FolderRef;
  folders: Array<{ id: string; path: string; created: boolean }>;
  files: Array<{
    path: string;
    name: string;
    /** The folder path to upload it into. */
    folder: string;
    folderId: string | null;
    size: number;
    /** A file with this name is already there. */
    existing: { fileId: string; size: number } | null;
  }>;
  totals: { files: number; bytes: number; folders: number; newFolders: number };
}

/** The bytes to upload: a browser File (web), or a path on disk (desktop). */
export type UploadSource = { kind: "file"; file: Blob } | { kind: "path"; path: string };

export interface UploadItem {
  name: string;
  size: number;
  /** The folder path in the drive ("" for the top). */
  folder: string;
  source: UploadSource;
}

/** One file's bytes as they arrive (openFile), for writing straight to disk. */
export interface FileStream {
  stream: ReadableStream<Uint8Array>;
  /** Bytes to expect, when known. */
  size: number | null;
}

/**
 * "paused": stopped part way and waiting for Resume, with what was sent kept (desktop: DiscVault
 * closed while it ran). Nothing resumes it by itself.
 */
export type TransferStatus = "queued" | "running" | "paused" | "done" | "failed" | "cancelled";

export interface Transfer {
  id: string;
  /** Transfers started together (one folder upload) share a batch. */
  batchId: string;
  direction: "up" | "down";
  name: string;
  driveId: DriveId;
  folder: string;
  size: number;
  bytesDone: number;
  pieces: number;
  piecesDone: number;
  status: TransferStatus;
  error?: string;
  /** Failed: false when Try again can't help (you left that drive's server), so only Cancel is offered. */
  canRetry?: boolean;
  /** Once uploaded. */
  fileId?: string;
}

/* --------------------------------------------------------------- native drops */

/** Where the pointer is over the window, in CSS pixels. */
export interface DropPosition {
  x: number;
  y: number;
}

/**
 * A drag from Explorer over the desktop window (Tauri turns HTML5 drop off in the webview, so
 * files arrive as full paths). Paths come on enter and drop; "over" only says it's still there.
 */
export type NativeDrop =
  | { type: "enter"; paths: string[]; position?: DropPosition }
  | { type: "over"; position?: DropPosition }
  | { type: "drop"; paths: string[]; position?: DropPosition }
  | { type: "leave" };

/* ----------------------------------------------------------------- accounts */

/** One of the accounts signed in on this device (T4). The website has one; the desktop app may have several. */
export interface SignedInAccount extends Account {
  /** The screens act as this account now: lists, uploads and changes are its. */
  active: boolean;
}

/** Something from one of your accounts, in the All accounts view. */
export type FromAccount<T> = T & {
  /** The account it's shown through: the one with the most rights (owner, then can upload, then sign-in order). */
  account: UserId;
  /** Every signed-in account that can open it. A drive two of your accounts are in lists both. */
  viaAccounts: UserId[];
};

/** Every signed-in account's drives, Recent and Starred together (ARCHITECTURE §7, "the All accounts catalogue"). */
export interface AllAccountsListing {
  accounts: SignedInAccount[];
  /** Each drive once. */
  drives: Array<FromAccount<Drive>>;
  /** Newest first; a file two accounts opened is listed once, with the latest opening. */
  recent: Array<FromAccount<DriveFile>>;
  /** Each item once. */
  starred: Array<FromAccount<DriveItem>>;
}

/* ----------------------------------------------------------------- settings (T5) */

/** The channel picked on Discord's own screen ("Pick the channel"): where uploads go. Ids only, never the webhook. */
export interface VaultChannel {
  guildId: string;
  channelId: string;
  connectedAt: string;
}

/** A Discord server reached through the person's own bot (the old, advanced way). */
export interface BotServer {
  guildId: string;
  guildName: string;
  botUsername: string;
  vaultChannelIds: string[];
  manifestChannelId: string;
}

/** Where this account's uploads can go. */
export interface ChannelSetup {
  vault: VaultChannel | null;
  bots: BotServer[];
}

/** A bot server's channel ids, as Settings edits them. */
export interface BotServerIds {
  guildId: string;
  vaultChannelIds: string[];
  manifestChannelId: string;
}

/**
 * The app's own settings (desktop: settings.json). Settings shows a row only for the keys the
 * backend sends, so a backend without a setting simply leaves it out.
 */
export interface AppSettings {
  /** Files moving at once, 1-6. */
  parallelTransfers?: number;
  /** Where downloads go; null: Windows' Downloads folder. */
  downloadFolder?: string | null;
  /** Ask where to save each download. */
  askWhereToSave?: boolean;
  startWithWindows?: boolean;
  /** Start in the tray, without a window. */
  startMinimized?: boolean;
  /** Closing the window keeps DiscVault running in the tray. */
  closeToTray?: boolean;
  /** Download updates by themselves (they install on the next start). */
  autoUpdate?: boolean;
  updateChannel?: "stable" | "beta";
}

export type UpdateState = "idle" | "checking" | "up-to-date" | "available" | "downloading" | "ready" | "failed";

/** The app's own updates (capabilities.updates): never stuck, always with a percentage or Retry (R-D8). */
export interface UpdateStatus {
  /** Installed: "0.2.0". */
  version: string;
  state: UpdateState;
  /** The newest version found, when there is one. */
  latest?: string | null;
  /** 0-1 while downloading. */
  progress?: number;
  /** Why the check or the download failed, in words. */
  error?: string;
  checkedAt?: string | null;
  /** What's new in `latest`. */
  notesUrl?: string | null;
}

/* ------------------------------------------------------------------- events */

export type ConnectionState = "connected" | "connecting" | "offline";

export type DriveEvent =
  | { type: "transfer"; transfer: Transfer }
  /** Something changed on the server (an upload finished, another tab moved files): refetch. */
  | { type: "changed"; driveId?: DriveId }
  | { type: "connection"; state: ConnectionState }
  /** The active account changed (switch, add, sign out of one): everything on screen is someone else's now. */
  | { type: "account"; accountId: UserId | null }
  /** An update check or download moved on (capabilities.updates). */
  | { type: "update"; status: UpdateStatus };

/** An error the server or the engine gave, with its words kept for the screen. */
export class DriveError extends Error {
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = "DriveError";
    this.status = status;
  }
  /** The server is asleep or unreachable (Render's free tier waking up). */
  get unreachable(): boolean {
    return this.status === 0 || this.status === 502 || this.status === 503 || this.status === 504;
  }
}
