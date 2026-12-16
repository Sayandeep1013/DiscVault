import type { ApiFile, ApiFolder, ApiServer } from "../api";
import type { Drive, DriveFile, DriveFolder } from "../types";

/** Uploads through a server's webhook vault are relayed by the website: 100 MB per file. */
export const WEBHOOK_UPLOAD_LIMIT = 100 * 1024 * 1024;
/** The pseudo-drive for files that are in none of your listed servers. */
export const OTHER_DRIVE = "other";

export function fileFromApi(f: ApiFile): DriveFile {
  const m = f.manifest;
  const out: DriveFile = {
    kind: "file",
    id: m.fileId,
    driveId: f.serverId ?? OTHER_DRIVE,
    name: m.title,
    originalFilename: m.originalFilename,
    size: m.size,
    mimeType: m.mimeType,
    pieces: m.totalChunks,
    sha256: m.fileSha256,
    folderId: f.folderId,
    folderPath: f.folder ?? "",
    addedAt: f.addedAt,
    uploader: f.uploader ? { id: f.uploader.id, name: f.uploader.name } : null,
    starred: f.starred === true,
    canEdit: f.canEdit,
  };
  if (f.trashedAt !== undefined) out.trashedAt = f.trashedAt;
  if (f.trashedBy !== undefined) out.trashedBy = f.trashedBy;
  if (f.trashedWith !== undefined) out.trashedWith = f.trashedWith;
  if (f.openedAt !== undefined) out.openedAt = f.openedAt;
  return out;
}

export function folderFromApi(f: ApiFolder): DriveFolder {
  return {
    kind: "folder",
    id: f.id,
    driveId: f.serverId,
    parentId: f.parentId,
    name: f.name,
    path: f.path,
    createdBy: f.createdBy ? { id: f.createdBy.id, name: f.createdBy.name } : null,
    createdAt: f.createdAt,
    starred: f.starred === true,
    canEdit: f.canEdit,
    trashedAt: f.trashedAt,
    trashedBy: f.trashedBy,
    trashedWith: f.trashedWith,
  };
}

export function driveFromApi(s: ApiServer): Drive {
  return {
    id: s.id,
    name: s.name,
    role: s.role,
    canUpload: s.canUploadFromWeb,
    // A webhook vault of yours there: the website relays the pieces, 100 MB per file. A bot: no cap.
    uploadLimitBytes: s.canUploadFromWeb && s.canUpload ? WEBHOOK_UPLOAD_LIMIT : null,
    memberCount: s.memberCount,
    fileCount: s.fileCount,
    totalBytes: s.totalBytes,
    guildId: s.guildId,
  };
}
