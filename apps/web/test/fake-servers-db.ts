// An in-memory stand-in for the parts of @/lib/db the server, invite and file
// routes use, following the rules the SQL in db.ts implements. The SQL itself
// is checked separately (test/servers.test.ts, "SQL as sent").
// Sessions: the Bearer token is "<userId>" (web) or "<userId>:desktop".

import type { Manifest } from "@discvault/core";

type Status = "active" | "removed" | "left";
export interface FakeState {
  users: Map<string, { username: string; avatar: string | null }>;
  spaces: Array<{ id: string; guildId: string; name: string; ownerId: string; createdAt: string }>;
  members: Array<{ spaceId: string; userId: string; role: "owner" | "member"; status: Status; joinedAt: string }>;
  invites: Array<{
    codeHash: string; hint: string; spaceId: string; createdBy: string; createdAt: string;
    expiresAt: string | null; maxUses: number | null; uses: number; revokedAt: string | null;
  }>;
  vaults: Array<{ id: string; userId: string; guildId: string; channelId: string; webhookId: string; active: boolean; createdAt: string; token: string }>;
  files: Array<{
    id: string; ownerId: string | null; guildId: string; webhookId: string | null; folder: string; title: string;
    deleted: boolean; createdAt: string; manifest: Manifest; manifestMessageId: string | null;
  }>;
  saved: Array<{ manifest: Manifest; meta: Record<string, unknown> }>;
  /** Bot connections (kind 'bot' rows of bot_configs) */
  bots: Array<{ userId: string; guildId: string; manifestChannelId: string; createdAt: string }>;
  /** How often a route asked for the caller's bots (the download route's Discord scan does) */
  botLookups: number;
}

export const state: FakeState = {
  users: new Map(), spaces: [], members: [], invites: [], vaults: [], files: [], saved: [], bots: [], botLookups: 0,
};

export function reset(): void {
  state.users = new Map();
  for (const k of ["spaces", "members", "invites", "vaults", "files", "saved", "bots"] as const) state[k].length = 0;
  state.botLookups = 0;
}

const nowIso = () => new Date().toISOString();
const member = (spaceId: string, userId: string) => state.members.find((m) => m.spaceId === spaceId && m.userId === userId);
const spaceOfGuild = (guildId: string | null) => state.spaces.find((s) => s.guildId === guildId);
const isActive = (spaceId: string, userId: string) => member(spaceId, userId)?.status === "active";
const live = (i: FakeState["invites"][number]) =>
  i.revokedAt === null && (i.expiresAt === null || i.expiresAt > nowIso()) && (i.maxUses === null || i.uses < i.maxUses);
const barred = (userId: string, guildId: string) => {
  const s = spaceOfGuild(guildId);
  const m = s && member(s.id, userId);
  return !!m && m.status !== "active";
};
const activeVaults = (userId: string) =>
  state.vaults
    .filter((v) => v.userId === userId && v.active && !barred(userId, v.guildId))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

function serverFor(userId: string, s: FakeState["spaces"][number]) {
  const files = state.files.filter((f) => f.guildId === s.guildId && !f.deleted);
  return {
    id: s.id, guildId: s.guildId, name: s.name,
    role: s.ownerId === userId ? ("owner" as const) : ("member" as const),
    canUpload: state.vaults.some((v) => v.userId === userId && v.guildId === s.guildId && v.active),
    canUploadFromWeb:
      state.vaults.some((v) => v.userId === userId && v.guildId === s.guildId && v.active) ||
      state.bots.some((b) => b.userId === userId && b.guildId === s.guildId),
    memberCount: state.members.filter((m) => m.spaceId === s.id && m.status === "active").length,
    fileCount: files.length,
    totalBytes: files.reduce((n, f) => n + f.manifest.size, 0),
  };
}

const botConfig = (b: FakeState["bots"][number]) => ({
  id: `bc_${b.userId}_${b.guildId}`, userId: b.userId, guildId: b.guildId, guildName: "", botUsername: "bot",
  vaultChannelIds: [`c${b.guildId}`], manifestChannelId: b.manifestChannelId, lastSyncedAt: null,
});

function fileRow(f: FakeState["files"][number]) {
  return {
    id: f.id, ownerId: f.ownerId, guildId: f.guildId, webhookId: f.webhookId, manifestChannelId: "c1",
    manifestMessageId: f.manifestMessageId, deleted: f.deleted, manifest: { ...f.manifest, title: f.title },
    spaceOwnerId: spaceOfGuild(f.guildId)?.ownerId ?? null, folder: f.folder,
  };
}

export const fakeDb = {
  // The drive's own tables (stars, recents) aren't modelled here: their SQL runs in test/integration
  dbQuery: async () => [],
  getUserBySession: async (token: string) => {
    const [userId, source] = token.split(":");
    const u = state.users.get(userId!);
    return u ? { user_id: userId!, username: u.username, avatar: u.avatar, source: source ?? "web" } : null;
  },
  getBotConfig: async () => null,
  getAllBotConfigs: async (userId: string) => {
    state.botLookups++;
    return state.bots.filter((b) => b.userId === userId).map(botConfig);
  },
  botConfigForGuild: async (guildId: string, uploaderId: string | null) => {
    const s = spaceOfGuild(guildId);
    const ok = state.bots
      .filter((b) => b.guildId === guildId && (b.userId === uploaderId || (!!s && isActive(s.id, b.userId))))
      .sort((a, b) => (a.userId === uploaderId ? -1 : b.userId === uploaderId ? 1 : a.createdAt < b.createdAt ? -1 : 1));
    return ok[0] ? botConfig(ok[0]) : null;
  },
  botConfigToDiscVaultConfig: async (c: { userId: string }) => ({ botToken: `BOT-${c.userId}` }),

  memberSpaceIds: async (userId: string) =>
    state.members.filter((m) => m.userId === userId && m.status === "active").map((m) => m.spaceId),
  userHasGuild: async (userId: string, guildId: string) => {
    const s = spaceOfGuild(guildId);
    return !!s && isActive(s.id, userId);
  },
  listServers: async (userId: string) =>
    state.members
      .filter((m) => m.userId === userId && m.status === "active")
      .map((m) => serverFor(userId, state.spaces.find((s) => s.id === m.spaceId)!)),
  getServer: async (userId: string, spaceId: string) => {
    const s = state.spaces.find((x) => x.id === spaceId);
    return s && isActive(spaceId, userId) ? serverFor(userId, s) : null;
  },
  getSpace: async (spaceId: string) => state.spaces.find((s) => s.id === spaceId) ?? null,
  getMembership: async (spaceId: string, userId: string) => {
    const m = member(spaceId, userId);
    return m ? { role: m.role, status: m.status } : null;
  },
  getGuildMembership: async (userId: string, guildId: string) => {
    const s = spaceOfGuild(guildId);
    if (!s) return null;
    const m = member(s.id, userId);
    return m ? { spaceId: s.id, role: m.role, status: m.status } : { spaceId: s.id, role: null, status: null };
  },
  ensureSpaceMember: async (userId: string, guildId: string) => {
    let s = spaceOfGuild(guildId);
    if (!s) {
      s = { id: `sp_${guildId}`, guildId, name: `${state.users.get(userId)?.username}'s server`, ownerId: userId, createdAt: nowIso() };
      state.spaces.push(s);
    }
    const m = member(s.id, userId);
    if (!m) state.members.push({ spaceId: s.id, userId, role: s.ownerId === userId ? "owner" : "member", status: "active", joinedAt: nowIso() });
    else if (m.status === "left") m.status = "active";
    return { serverId: s.id, status: member(s.id, userId)!.status };
  },
  renameSpace: async (spaceId: string, name: string) => {
    state.spaces.find((s) => s.id === spaceId)!.name = name;
  },
  listMembers: async (spaceId: string) => {
    const s = state.spaces.find((x) => x.id === spaceId)!;
    return state.members
      .filter((m) => m.spaceId === spaceId && m.status === "active")
      .map((m) => ({
        userId: m.userId, name: state.users.get(m.userId)?.username ?? "", avatar: state.users.get(m.userId)?.avatar ?? null,
        role: m.role, joinedAt: m.joinedAt,
        canUpload: state.vaults.some((v) => v.userId === m.userId && v.guildId === s.guildId && v.active),
      }));
  },
  endMembership: async (spaceId: string, userId: string, status: "removed" | "left") => {
    const m = member(spaceId, userId);
    if (!m || m.status !== "active" || m.role === "owner") return false;
    m.status = status;
    if (status === "left") {
      const g = state.spaces.find((s) => s.id === spaceId)!.guildId;
      for (const v of state.vaults) if (v.userId === userId && v.guildId === g) v.active = false;
    }
    return true;
  },
  createInvite: async (inv: { codeHash: string; hint: string; spaceId: string; createdBy: string; expiresAt: string | null; maxUses: number | null }) => {
    const row = { ...inv, createdAt: nowIso(), uses: 0, revokedAt: null };
    state.invites.push(row);
    return { hint: row.hint, createdAt: row.createdAt, expiresAt: row.expiresAt, maxUses: row.maxUses, uses: 0 };
  },
  listLiveInvites: async (spaceId: string) =>
    state.invites
      .filter((i) => i.spaceId === spaceId && live(i))
      .map((i) => ({ hint: i.hint, createdAt: i.createdAt, expiresAt: i.expiresAt, maxUses: i.maxUses, uses: i.uses })),
  revokeInvites: async (spaceId: string, hint: string) => {
    const hit = state.invites.filter((i) => i.spaceId === spaceId && i.hint === hint && live(i));
    for (const i of hit) i.revokedAt = nowIso();
    return hit.length;
  },
  getInvitePreview: async (codeHash: string) => {
    const i = state.invites.find((x) => x.codeHash === codeHash && live(x));
    if (!i) return null;
    const s = state.spaces.find((x) => x.id === i.spaceId)!;
    return {
      spaceId: s.id, name: s.name, ownerName: state.users.get(s.ownerId)?.username ?? "",
      memberCount: state.members.filter((m) => m.spaceId === s.id && m.status === "active").length,
      fileCount: state.files.filter((f) => f.guildId === s.guildId && !f.deleted).length,
    };
  },
  // One statement in db.ts: join, and count a use only when the membership changed
  acceptInvite: async (codeHash: string, userId: string) => {
    const i = state.invites.find((x) => x.codeHash === codeHash && live(x));
    if (!i) return null;
    const m = member(i.spaceId, userId);
    let joined = false;
    if (!m) {
      state.members.push({ spaceId: i.spaceId, userId, role: "member", status: "active", joinedAt: nowIso() });
      joined = true;
    } else if (m.status === "left") {
      m.status = "active";
      joined = true;
    }
    if (joined) i.uses++;
    return { spaceId: i.spaceId, joined };
  },

  getActiveWebhookVault: async (userId: string) => activeVaults(userId)[0] ?? null,
  listActiveWebhookVaults: async (userId: string) => {
    const seen = new Set<string>();
    return activeVaults(userId)
      .filter((v) => (seen.has(v.guildId) ? false : (seen.add(v.guildId), true)))
      .map((v) => ({ ...v, serverId: spaceOfGuild(v.guildId)?.id ?? null }));
  },
  getWebhookToken: async (userId: string, webhookId: string) =>
    state.vaults.find((v) => v.userId === userId && v.webhookId === webhookId)?.token ?? null,

  listVaultFiles: async (userId: string) =>
    state.files
      .filter((f) => !f.deleted && (f.ownerId === userId || (spaceOfGuild(f.guildId) && isActive(spaceOfGuild(f.guildId)!.id, userId))))
      .map((f) => ({
        manifest: { ...f.manifest, title: f.title }, ownerId: f.ownerId, guildId: f.guildId, webhookId: f.webhookId,
        createdAt: f.createdAt, folder: f.folder, serverId: spaceOfGuild(f.guildId)?.id ?? null,
        spaceOwnerId: spaceOfGuild(f.guildId)?.ownerId ?? null,
        uploaderName: f.ownerId ? (state.users.get(f.ownerId)?.username ?? null) : null,
      })),
  // The website's library (FileEntry): the same access rule as listVaultFiles
  listFilesForUser: async (userId: string) =>
    state.files
      .filter((f) => !f.deleted && (f.ownerId === userId || (spaceOfGuild(f.guildId) && isActive(spaceOfGuild(f.guildId)!.id, userId))))
      .map((f) => {
        const s = spaceOfGuild(f.guildId);
        const canEdit = f.ownerId === userId || s?.ownerId === userId;
        return {
          ...f.manifest, title: f.title, _serverName: s?.name ?? f.guildId, _guildId: f.guildId, _canDelete: canEdit,
          _serverId: s?.id ?? null, _folder: f.folder, _canEdit: canEdit,
          _uploader: f.ownerId ? { id: f.ownerId, name: state.users.get(f.ownerId)?.username ?? "Unknown" } : null,
        };
      }),
  userHasAnyVault: async (userId: string) =>
    state.vaults.some((v) => v.userId === userId) || state.bots.some((b) => b.userId === userId),
  saveVaultFile: async (manifest: Manifest, meta: Record<string, unknown>) => {
    state.saved.push({ manifest, meta });
    return "saved" as const;
  },
  getFileRow: async (fileId: string) => {
    const f = state.files.find((x) => x.id === fileId);
    return f ? fileRow(f) : null;
  },
  updateFile: async (fileId: string, patch: { title?: string; folder?: string }) => {
    const f = state.files.find((x) => x.id === fileId && !x.deleted);
    if (!f) return false;
    if (patch.title !== undefined) f.title = patch.title;
    if (patch.folder !== undefined) f.folder = patch.folder;
    return true;
  },
  markFileDeleted: async (fileId: string) => {
    state.files.find((x) => x.id === fileId)!.deleted = true;
  },
};

// ── Builders ──────────────────────────────────────────────────────────────────

export function user(id: string, username = id): void {
  state.users.set(id, { username, avatar: null });
}

/** A server for guild `g`, owned by `owner`, with these other active members. */
export function server(id: string, guildId: string, owner: string, members: string[] = []): void {
  state.spaces.push({ id, guildId, name: `${owner}'s server`, ownerId: owner, createdAt: "2026-12-01T00:00:00.000Z" });
  state.members.push({ spaceId: id, userId: owner, role: "owner", status: "active", joinedAt: "2026-12-01T00:00:00.000Z" });
  for (const m of members) {
    state.members.push({ spaceId: id, userId: m, role: "member", status: "active", joinedAt: "2026-12-02T00:00:00.000Z" });
  }
}

export function vault(userId: string, guildId: string, webhookId: string, createdAt = "2026-12-03T00:00:00.000Z"): void {
  state.vaults.push({
    id: `wh_${webhookId}`, userId, guildId, channelId: `c${guildId}`, webhookId, active: true, createdAt,
    token: `SECRET-${webhookId}`,
  });
}

/** A bot connected by `userId` in guild `guildId` */
export function bot(userId: string, guildId: string, createdAt = "2026-12-01T00:00:00.000Z"): void {
  state.bots.push({ userId, guildId, manifestChannelId: `m${guildId}`, createdAt });
}

export function file(id: string, ownerId: string, guildId: string, webhookId: string | null, folder = ""): void {
  const manifest: Manifest = {
    version: 1, fileId: id, title: id, originalFilename: `${id}.bin`, size: 1000, mimeType: "video/mp4", chunkSize: 1000,
    totalChunks: 1, fileSha256: "", createdAt: "2026-12-05T00:00:00.000Z",
    chunks: [{ index: 0, discordGuildId: guildId, discordChannelId: `c${guildId}`, discordMessageId: "100",
      attachmentName: `${id}.part000000.bin`, chunkSha256: "a".repeat(64) }],
  };
  state.files.push({ id, ownerId, guildId, webhookId, folder, title: id, deleted: false, createdAt: "2026-12-05T00:00:00.000Z", manifest, manifestMessageId: "199" });
}
