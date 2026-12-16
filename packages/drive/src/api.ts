/**
 * The JSON the server answers with, exactly as `apps/web/src/app/api/v2/*` sends it (16 Dec 2026, F1-F5).
 * Only WebBackend and the test mocks read these; screens see the DTOs in `types.ts`.
 * Sources: lib/file-json.ts (a file), lib/drive-db.ts (Folder, BatchPlan, search), lib/db.ts (ServerSummary,
 * InviteRow), lib/drive-items.ts (Refusal), app/api/auth/me.
 */

export interface ApiChunk {
  index: number;
  discordGuildId: string;
  discordChannelId: string;
  discordMessageId: string;
  attachmentName: string;
  chunkSha256: string;
  attachmentId?: string;
}

export interface ApiManifest {
  version: 1;
  fileId: string;
  title: string;
  originalFilename: string;
  size: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  fileSha256: string;
  createdAt: string;
  chunks: ApiChunk[];
}

/** GET /api/v2/files (and Trash, starred, recent, search hits). */
export interface ApiFile {
  manifest: ApiManifest;
  postedBy: "this-vault" | "old-vault" | "bot";
  canDelete: boolean;
  addedAt: string;
  serverId: string | null;
  folder: string;
  folderId: string | null;
  uploader: { id: string; name: string } | null;
  webhookId: string | null;
  canEdit: boolean;
  starred: boolean;
  /** Trash lists only */
  trashedAt?: string | null;
  trashedBy?: string | null;
  trashedWith?: string | null;
  /** Recent only */
  openedAt?: string;
}

/** GET /api/v2/folders, Trash, starred, search hits. */
export interface ApiFolder {
  id: string;
  serverId: string;
  parentId: string | null;
  name: string;
  path: string;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  trashedAt: string | null;
  trashedBy: string | null;
  trashedWith: string | null;
  canEdit: boolean;
  starred?: boolean;
}

/** GET /api/v2/servers */
export interface ApiServer {
  id: string;
  guildId: string;
  name: string;
  role: "owner" | "member";
  canUpload: boolean;
  canUploadFromWeb: boolean;
  memberCount: number;
  fileCount: number;
  totalBytes: number;
}

export interface ApiRefusal {
  kind: "file" | "folder";
  id: string;
  status: number;
  error: string;
}

export type ApiSearchHit = ({ kind: "file"; score: number } & ApiFile) | ({ kind: "folder"; score: number } & ApiFolder);

/** POST /api/v2/uploads/batch */
export interface ApiBatchPlan {
  serverId: string;
  parent: { id: string; path: string } | null;
  folders: Array<{ id: string; path: string; created: boolean }>;
  files: Array<{
    path: string;
    name: string;
    folder: string;
    folderId: string | null;
    size: number;
    existing: { fileId: string; size: number } | null;
  }>;
  totals: { files: number; bytes: number; folders: number; newFolders: number };
}

/** GET /api/v2/servers/:id/members */
export interface ApiMember {
  userId: string;
  name: string;
  avatarUrl: string | null;
  role: "owner" | "member";
  canUpload: boolean;
  joinedAt: string;
}

/** GET /api/v2/servers/:id/invites; POST adds code and url. */
export interface ApiInvite {
  hint: string;
  createdAt: string;
  expiresAt: string | null;
  maxUses: number | null;
  uses: number;
  code?: string;
  url?: string;
}

/** GET /api/auth/me */
export interface ApiMe {
  authenticated: boolean;
  userId?: string;
  username?: string;
  avatarUrl?: string | null;
  hasBotConfig?: boolean;
  hasWebhookVault?: boolean;
  hasVault?: boolean;
  hasServers?: boolean;
  uploadLimitBytes?: number | null;
}
