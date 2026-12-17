import type {
  Account,
  ActionResult,
  AllAccountsListing,
  AppSettings,
  BotServerIds,
  ChannelSetup,
  ConnectionState,
  Drive,
  DriveEvent,
  DriveFile,
  DriveFolder,
  DriveId,
  FolderRef,
  Invite,
  InvitePreview,
  FileStream,
  ItemRef,
  Listing,
  Member,
  NativeDrop,
  NewInvite,
  Place,
  SearchHit,
  SearchQuery,
  SignedInAccount,
  UploadItem,
  UploadPlan,
  UploadPlanRequest,
  UpdateStatus,
  UserId,
} from "./types";

/** What this backend can do, so the screens show or explain each action. */
export interface Capabilities {
  /** Real paths: drops from Explorer, native pickers, trees recreated on disk (desktop). */
  localPaths: boolean;
  /** Transfers keep going after the window closes (desktop tray). */
  background: boolean;
  /**
   * Several accounts can be signed in at once (desktop, T4): the switcher, Add another account,
   * and with two or more, All accounts and Open as. With this on, addAccount, switchAccount,
   * signOutAccount and allAccounts are there.
   */
  multiAccount: boolean;
  /** A whole folder downloads as a tree (desktop). The web downloads files one at a time. */
  folderDownload: boolean;
  /** The app updates itself (Settings > Updates). */
  updates: boolean;
}

/**
 * The one door from the screens to data (ARCHITECTURE §1.3), shaped by the real server API (F1-F5).
 * Web: fetch against /api/v2/* with the session cookie. Desktop: Tauri commands into the Rust engine.
 * Fake: in memory, for tests and the gallery. All three pass `test/contract.ts`.
 *
 * Errors are DriveError, with the server's words in `message` (they are written for people).
 */
export interface DriveBackend {
  readonly kind: "web" | "desktop" | "fake";
  readonly capabilities: Capabilities;

  /* session */
  /** The signed-in account, or null when signed out. */
  me(): Promise<Account | null>;
  /** Resolves once the server answers (it may be waking up); false after `timeoutMs`. Never throws. */
  ping(timeoutMs?: number): Promise<boolean>;
  /** Where "Sign in" goes (web: /login). */
  signInUrl(): string | null;
  /** Signs out. With several accounts: every one of them (signOutAccount ends one). */
  signOut(): Promise<void>;

  /* accounts (T4) */
  /**
   * The accounts signed in here, in sign-in order, the active one marked. One on the web; none when
   * signed out. Optional so a backend that holds one account can leave it out (the screens use `me`).
   */
  accounts?(): Promise<SignedInAccount[]>;
  /** Signs in one more account (desktop: Discord in the browser) and makes it active. null: cancelled. */
  addAccount?(): Promise<Account | null>;
  /** Acts as another signed-in account from now on. Emits { type: "account" }. */
  switchAccount?(id: UserId): Promise<void>;
  /** Signs out one account. If it was active, the next one becomes active. Emits { type: "account" }. */
  signOutAccount?(id: UserId): Promise<void>;
  /** Drives, Recent and Starred of every signed-in account together, each tagged with its account. */
  allAccounts?(): Promise<AllAccountsListing>;

  /* catalogue */
  drives(): Promise<Drive[]>;
  /** Every live folder of a drive, flat, parents before children: the screens build the tree. */
  folders(driveId: DriveId): Promise<DriveFolder[]>;
  /** A folder's contents, or Starred, Recent or Trash. */
  list(place: Place): Promise<Listing>;
  search(query: SearchQuery): Promise<SearchHit[]>;

  /* changes */
  /** 409-style clash: DriveError "A folder with this name is already here". */
  createFolder(at: FolderRef, name: string): Promise<DriveFolder>;
  rename(item: ItemRef, name: string): Promise<void>;
  move(items: ItemRef[], to: FolderRef): Promise<ActionResult>;
  star(items: ItemRef[], on: boolean): Promise<ActionResult>;
  /** To Trash, for TRASH_DAYS (30) days. */
  trash(items: ItemRef[]): Promise<ActionResult>;
  restore(items: ItemRef[]): Promise<ActionResult>;
  /** Delete for good, from Trash: the pieces leave Discord. */
  deleteForever(items: ItemRef[]): Promise<ActionResult>;
  /** Everything in your Trash (or one drive's). */
  emptyTrash(driveId?: DriveId): Promise<ActionResult>;

  /* sharing */
  members(driveId: DriveId): Promise<Member[]>;
  invites(driveId: DriveId): Promise<Invite[]>;
  /** days: 1, 7, 30 or null (never). maxUses: 1-100 or null. */
  makeInvite(driveId: DriveId, opts: { days: 1 | 7 | 30 | null; maxUses: number | null }): Promise<NewInvite>;
  revokeInvite(driveId: DriveId, hint: string): Promise<void>;
  /** Remove someone (owner), or leave (your own id). */
  removeMember(driveId: DriveId, userId: UserId): Promise<void>;
  previewInvite(code: string): Promise<InvitePreview>;
  acceptInvite(code: string): Promise<Drive>;

  /* transfers */
  /** Announce a folder upload: makes the folders, says where each file goes. */
  planUpload(req: UploadPlanRequest): Promise<UploadPlan>;
  /** Start uploading; progress arrives as "transfer" events. Returns the batch id. */
  upload(to: FolderRef, items: UploadItem[]): Promise<string>;
  /** Web: the browser's own download, one file at a time. */
  download(items: ItemRef[]): Promise<void>;
  /**
   * One file's bytes as a stream, through the same per-file download (web: GET /api/download/<id>).
   * The website saves a whole folder with it: the browser's File System Access API recreates the
   * tree and each file streams into its place. Aborting `signal` stops the stream. Counts as opened
   * (Recent). Errors are DriveError with the server's words (404: not found, or no longer yours).
   */
  openFile?(file: ItemRef, signal?: AbortSignal): Promise<FileStream>;
  /** Every live file inside a folder, at any depth (one call instead of a list per folder). */
  filesIn?(at: FolderRef): Promise<DriveFile[]>;
  cancel(transferId: string): Promise<void>;
  retry(transferId: string): Promise<void>;
  /**
   * Carries on a "paused" transfer from where it stopped (desktop: an upload interrupted when the
   * app closed; the pieces already in Discord are kept). Absent where nothing can pause (web).
   */
  resume?(transferId: string): Promise<void>;

  /* settings (T5): Settings shows a section only for what the backend has */
  /** Your vault channel and bot servers (web: GET /api/user/bot-config). */
  channels?(): Promise<ChannelSetup>;
  /** Changes a bot server's channel ids (the bot token stays where it is). */
  saveBotServer?(ids: BotServerIds): Promise<void>;
  /** DiscVault stops using that bot; files already in its channels stay in Discord. */
  removeBotServer?(guildId: string): Promise<void>;
  /** Renames a drive you own. */
  renameDrive?(driveId: DriveId, name: string): Promise<void>;
  /** The app's own settings; only the keys present are shown (desktop: settings.json). */
  settings?(): Promise<AppSettings>;
  setSettings?(patch: Partial<AppSettings>): Promise<AppSettings>;
  /** Pick the download folder (desktop: the Windows folder picker). null: cancelled. */
  pickDownloadFolder?(): Promise<string | null>;
  /** The installed version and the update in progress (capabilities.updates). */
  updates?(): Promise<UpdateStatus>;
  /** Check now; progress arrives as "update" events. */
  checkForUpdates?(): Promise<UpdateStatus>;
  /** Restart into a downloaded update. */
  installUpdate?(): Promise<void>;

  /* push */
  /**
   * Files and folders dragged from Explorer onto the window, as full paths (desktop: Tauri's
   * drag-drop event; HTML5 drop is off in its webview). Returns the unsubscribe. Absent on the
   * web, where the page's own drop events carry the files.
   */
  onNativeDrop?(handler: (e: NativeDrop) => void): () => void;
  connection(): ConnectionState;
  subscribe(listener: (e: DriveEvent) => void): () => void;
}
