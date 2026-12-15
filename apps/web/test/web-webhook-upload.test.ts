import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// W2: website uploads into a webhook vault go through the server (the token
// never leaves it), 100 MB per file at most. Also: telling "message already
// gone" from "webhook gone" when deleting or fetching pieces.

const SECRET = "WEBHOOK-SECRET_abc.123-xyz";
const VAULT = { id: "wh_555", userId: "u1", guildId: "g1", channelId: "c1", webhookId: "555", active: true, createdAt: "2026-12-01T10:00:00.000Z" };
const MiB = 1024 * 1024;

let session: { user_id: string } | null;
let vault: typeof VAULT | null;
let botConfig: Record<string, unknown> | null;
let saveResult: "saved" | "conflict";
let botSaveResult: "saved" | "conflict";
let existing: Record<string, unknown> | null;
let membership: { spaceId: string; role: "owner" | "member" | null; status: "active" | "removed" | "left" | null } | null;
const botSaves: Array<{ manifest: Record<string, unknown>; meta: Record<string, unknown> }> = [];
const saves: Array<{ manifest: Record<string, unknown>; meta: Record<string, unknown> }> = [];
const botUploads: string[] = [];
let botUploadFail: unknown = null; // what the bot's uploadChunk throws, when set
type Call = { method: string; url: string; init?: RequestInit };
let calls: Call[];
let answers: Array<() => Response>;
const logs: string[] = [];

vi.mock("@/lib/db", () => ({
  getUserBySession: vi.fn(async () => session && { ...session, username: "tester", avatar: null, source: "web" }),
  getBotConfig: vi.fn(async () => botConfig),
  getAllBotConfigs: vi.fn(async () => (botConfig ? [botConfig] : [])),
  botConfigToDiscVaultConfig: vi.fn(async () => ({ botToken: "BOT-TOKEN", guildId: "g9", vaultChannelIds: ["b1"], manifestChannelId: "bm" })),
  getActiveWebhookVault: vi.fn(async () => vault),
  memberSpaceIds: vi.fn(async () => []), // /api/auth/me asks (shared servers)
  getWebhookToken: vi.fn(async (owner: string, id: string) => (owner === "u1" && id === "555" ? SECRET : null)),
  saveVaultFile: vi.fn(async (manifest: Record<string, unknown>, meta: Record<string, unknown>) => {
    saves.push({ manifest, meta });
    return saveResult;
  }),
  saveFile: vi.fn(async (manifest: Record<string, unknown>, meta: Record<string, unknown>) => {
    botSaves.push({ manifest, meta });
    return botSaveResult;
  }),
  getFileRow: vi.fn(async () => existing),
  getGuildMembership: vi.fn(async () => membership),
}));
vi.mock("@discvault/discord-adapter", () => ({
  createDiscordClient: () => ({}),
  uploadChunk: vi.fn(async (_rest: unknown, channelId: string, name: string) => {
    botUploads.push(`${channelId} ${name}`);
    if (botUploadFail) throw botUploadFail;
    return { messageId: "bm1", channelId, attachmentId: "ba1", attachmentUrl: "x" };
  }),
}));

const chunkRoute = await import("@/app/api/upload/chunk/route");
const finalizeRoute = await import("@/app/api/upload/finalize/route");
const meRoute = await import("@/app/api/auth/me/route");
const { uploadSizeError, shouldRetryStatus, WEBHOOK_UPLOAD_LIMIT, TOO_BIG_MESSAGE, PIECE_SIZE } = await import("@/lib/upload-limits");
const { deletePieces, pieceLinks, WebhookGoneError } = await import("@/lib/file-pieces");
const { VAULT_GONE_MESSAGE } = await import("@/lib/messages");

const BASE = "https://discvault.example";
const FILE_ID = "vv_AbCdEfG";
const posted = (size: number, id = "m1") => () => Response.json({ id, attachments: [{ id: `a-${id}`, size }] });

function pieceReq(data: Uint8Array, headers: Record<string, string>) {
  const r = new NextRequest(`${BASE}/api/upload/chunk`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-file-id": FILE_ID, "x-chunk-index": "0", ...headers },
    body: data.buffer as ArrayBuffer, // each test's array is exactly the piece
  });
  r.cookies.set("dv_session", "web-session");
  return r;
}
function finalizeReq(body: unknown) {
  const r = new NextRequest(`${BASE}/api/upload/finalize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  r.cookies.set("dv_session", "web-session");
  return r;
}
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

beforeEach(() => {
  session = { user_id: "u1" };
  vault = { ...VAULT };
  botConfig = null;
  saveResult = "saved";
  botSaveResult = "saved";
  existing = null;
  membership = { spaceId: "sp_1", role: "member", status: "active" };
  calls = [];
  answers = [];
  for (const a of [saves, botSaves, botUploads, logs]) a.length = 0;
  botUploadFail = null;
  delete process.env.DISCORD_RELAY_URL;
  delete process.env.DISCORD_RELAY_KEY;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(input), init });
    const next = answers.shift();
    return next ? next() : new Response("unexpected", { status: 500 });
  }));
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function expectNoSecret(text: string) {
  expect(text).not.toContain(SECRET);
  expect(text).not.toMatch(/\/webhooks\/\d+\/(?!\[redacted\])[A-Za-z0-9_.-]+/);
}

describe("the 100 MB rule", () => {
  it("allows exactly 100 MB, refuses one byte more, and has no limit with a bot", () => {
    expect(WEBHOOK_UPLOAD_LIMIT).toBe(100 * MiB);
    expect(uploadSizeError(100 * MiB, WEBHOOK_UPLOAD_LIMIT)).toBeNull();
    expect(uploadSizeError(100 * MiB + 1, WEBHOOK_UPLOAD_LIMIT)).toBe("Use the desktop app for files over 100 MB");
    expect(uploadSizeError(150 * MiB, null)).toBeNull();
    expect(PIECE_SIZE).toBe(9 * MiB);
  });

  it("auth/me tells the upload window the limit for a webhook vault only", async () => {
    const r = () => { const q = new NextRequest(`${BASE}/api/auth/me`); q.cookies.set("dv_session", "s"); return q; };
    expect(await (await meRoute.GET(r())).json()).toMatchObject({ uploadLimitBytes: WEBHOOK_UPLOAD_LIMIT });
    botConfig = { guildId: "g9" };
    expect(await (await meRoute.GET(r())).json()).toMatchObject({ uploadLimitBytes: null });
  });
});

describe("POST /api/upload/chunk, webhook vault", () => {
  it("posts the piece through the vault's webhook, silently, and returns where it went", async () => {
    const data = new Uint8Array(20).fill(7);
    answers.push(posted(20));
    const res = await chunkRoute.POST(pieceReq(data, { "x-file-size": "20" }));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ messageId: "m1", channelId: "c1", guildId: "g1", attachmentId: "a-m1" });
    expectNoSecret(text);

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url).toMatch(/^https:\/\/discord\.com\/api\/v10\/webhooks\/555\/[^/]+\?wait=true$/);
    const form = call.init!.body as FormData;
    expect(JSON.parse(String(form.get("payload_json")))).toEqual({
      flags: 4096, allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: `${FILE_ID}.part000000.bin` }],
    });
    expect((form.get("files[0]") as Blob).size).toBe(20);
  });

  it("goes through the Discord relay when one is set, like the server's other Discord calls", async () => {
    process.env.DISCORD_RELAY_URL = "https://relay.example/";
    process.env.DISCORD_RELAY_KEY = "relay-key";
    answers.push(posted(5));
    await chunkRoute.POST(pieceReq(new Uint8Array(5), { "x-file-size": "5" }));
    expect(calls[0]!.url).toMatch(/^https:\/\/relay\.example\/api\/v10\/webhooks\/555\//);
    expect(new Headers(calls[0]!.init!.headers).get("x-relay-key")).toBe("relay-key");
  });

  it("refuses a file over 100 MB before calling Discord, in those exact words", async () => {
    const res = await chunkRoute.POST(pieceReq(new Uint8Array(4), { "x-file-size": String(100 * MiB + 1) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Use the desktop app for files over 100 MB" });
    expect(calls).toHaveLength(0);
  });

  it("refuses pieces that don't belong to the file it names", async () => {
    // no size, a piece past the end, the wrong length, a bad file id
    const cases: Array<[Uint8Array, Record<string, string>]> = [
      [new Uint8Array(4), {}],
      [new Uint8Array(4), { "x-file-size": "4", "x-chunk-index": "1" }],
      [new Uint8Array(3), { "x-file-size": "4" }],
      [new Uint8Array(4), { "x-file-size": "4", "x-file-id": "../etc" }],
    ];
    for (const [data, h] of cases) {
      expect((await chunkRoute.POST(pieceReq(data, h))).status, JSON.stringify(h)).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it("waits out the webhook's own short rate limit and tries again", async () => {
    answers.push(() => Response.json({ message: "You are being rate limited.", retry_after: 0.01, global: false }, { status: 429 }));
    answers.push(posted(6));
    const res = await chunkRoute.POST(pieceReq(new Uint8Array(6), { "x-file-size": "6" }));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("a long 429 means Discord is turning the server away: says so plainly", async () => {
    answers.push(() => Response.json({ message: "rate limited", retry_after: 1800, global: true }, { status: 429 }));
    const res = await chunkRoute.POST(pieceReq(new Uint8Array(6), { "x-file-size": "6" }));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/Discord is turning away DiscVault's server.*30 minutes/);
  });

  it("the webhook deleted in Discord: asks to pick the channel again, no token anywhere", async () => {
    answers.push(() => Response.json({ message: `Unknown Webhook /api/webhooks/555/${SECRET}`, code: 10015 }, { status: 404 }));
    const res = await chunkRoute.POST(pieceReq(new Uint8Array(6), { "x-file-size": "6" }));
    const text = await res.text();
    expect(res.status).toBe(409);
    expect(JSON.parse(text)).toEqual({ error: VAULT_GONE_MESSAGE });
    expectNoSecret(text);
    expectNoSecret(logs.join("\n"));
  });

  it("a bot server still takes the bot path, with no size cap", async () => {
    botConfig = { guildId: "g9" };
    const res = await chunkRoute.POST(pieceReq(new Uint8Array(6), { "x-file-size": String(150 * MiB) }));
    expect(res.status).toBe(200);
    expect(botUploads).toEqual([`b1 ${FILE_ID}.part000000.bin`]);
    expect(calls).toHaveLength(0);
  });

  it("the bot told to wait half an hour: 503 that says how long, not an empty failure", async () => {
    botConfig = { guildId: "g9" };
    botUploadFail = Object.assign(new Error(""), { name: "RateLimitError[/channels/:id/messages]", retryAfter: 1_435_050, scope: "user" });
    const res = await chunkRoute.POST(pieceReq(new Uint8Array(6), { "x-file-size": "6" }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain("Try again in about 24 minutes");
  });

  it("no vault at all, or not signed in: 401", async () => {
    vault = null;
    expect((await chunkRoute.POST(pieceReq(new Uint8Array(1), { "x-file-size": "1" }))).status).toBe(401);
    session = null;
    expect((await chunkRoute.POST(pieceReq(new Uint8Array(1), { "x-file-size": "1" }))).status).toBe(401);
  });

  it("a body declared bigger than one piece is refused before it is read, on both paths", async () => {
    const tooBig = { "x-file-size": String(PIECE_SIZE * 2), "content-length": String(PIECE_SIZE + 1) };
    const r = pieceReq(new Uint8Array(4), tooBig);
    const read = vi.spyOn(r, "arrayBuffer");
    const res = await chunkRoute.POST(r);
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toMatch(/at most 9437184 bytes/);
    expect(read).not.toHaveBeenCalled();

    botConfig = { guildId: "g9" };
    expect((await chunkRoute.POST(pieceReq(new Uint8Array(4), tooBig))).status).toBe(413);
    expect(botUploads).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("exactly one piece is still taken", async () => {
    answers.push(posted(PIECE_SIZE));
    const res = await chunkRoute.POST(
      pieceReq(new Uint8Array(PIECE_SIZE), { "x-file-size": String(PIECE_SIZE + 1), "content-length": String(PIECE_SIZE) })
    );
    expect(res.status).toBe(200);
  });
});

describe("upload window retries", () => {
  it("sends a piece again only after 429 or 5xx, never after another 4xx", () => {
    for (const s of [429, 500, 502, 503]) expect(shouldRetryStatus(s), String(s)).toBe(true);
    for (const s of [400, 401, 403, 404, 409, 413]) expect(shouldRetryStatus(s), String(s)).toBe(false);
  });
});

describe("POST /api/upload/finalize, webhook vault", () => {
  const pieces = [new Uint8Array(PIECE_SIZE), new Uint8Array(10).fill(1)];
  const size = PIECE_SIZE + 10;
  const body = (over: Record<string, unknown> = {}) => ({
    fileId: FILE_ID, filename: "notes.txt", title: "notes.txt", size,
    chunks: pieces.map((p, i) => ({ index: i, messageId: `${200 + i}`, channelId: "c1", guildId: "g1", chunkSha256: sha(p), attachmentId: `${300 + i}` })),
    ...over,
  });

  it("posts the manifest silently through the webhook and saves the file with that webhook", async () => {
    // the manifest's size isn't known up front: answer with whatever was sent
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(input), init });
      const file = (init!.body as FormData).get("files[0]") as Blob;
      return Response.json({ id: "299", attachments: [{ id: "a", size: file.size }] });
    }));
    const res = await finalizeRoute.POST(finalizeReq(body()));
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true, fileId: FILE_ID });
    expectNoSecret(text);

    const form = calls[0]!.init!.body as FormData;
    expect(JSON.parse(String(form.get("payload_json")))).toMatchObject({ flags: 4096, attachments: [{ filename: `${FILE_ID}.manifest.json` }] });
    expect(saves).toHaveLength(1);
    expect(saves[0]!.meta).toEqual({ ownerId: "u1", guildId: "g1", channelId: "c1", webhookId: "555", manifestMessageId: "299" });
    expect(saves[0]!.manifest).toMatchObject({ fileId: FILE_ID, size, chunkSize: PIECE_SIZE, totalChunks: 2, mimeType: "text/plain" });
  });

  it("refuses pieces outside the vault channel", async () => {
    const b = body();
    (b.chunks as Array<Record<string, unknown>>)[1]!.channelId = "elsewhere";
    const res = await finalizeRoute.POST(finalizeReq(b));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/not in your vault channel/);
    expect(saves).toHaveLength(0);
  });

  it("refuses a file over 100 MB in those exact words", async () => {
    const res = await finalizeRoute.POST(finalizeReq(body({ size: WEBHOOK_UPLOAD_LIMIT + 1 })));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: TOO_BIG_MESSAGE });
    expect(saves).toHaveLength(0);
  });

  it("a size that doesn't match the pieces is refused", async () => {
    expect((await finalizeRoute.POST(finalizeReq(body({ size: 5 })))).status).toBe(400);
  });

  it("an id taken in a race (the save's own check): 409", async () => {
    saveResult = "conflict";
    answers.push(posted(1));
    expect((await finalizeRoute.POST(finalizeReq(body()))).status).toBe(409);
  });

  it("someone else's file id, or a deleted file's: 409 before anything is posted", async () => {
    for (const row of [
      { ownerId: "u2", deleted: false, webhookId: "777" },
      { ownerId: null, deleted: false, webhookId: null },
      { ownerId: "u1", deleted: true, webhookId: "555" },
    ]) {
      existing = { id: FILE_ID, ...row };
      const res = await finalizeRoute.POST(finalizeReq(body()));
      expect(res.status, JSON.stringify(row)).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(/already in use/);
    }
    expect(calls).toHaveLength(0);
    expect(saves).toHaveLength(0);
  });

  it("the manifest post failing doesn't lose the upload, and its log has no token", async () => {
    answers.push(() => Response.json({ message: `boom /api/webhooks/555/${SECRET}` }, { status: 500 }));
    const res = await finalizeRoute.POST(finalizeReq(body()));
    expect(res.status).toBe(200);
    expect(saves[0]!.meta.manifestMessageId).toBeNull();
    expectNoSecret(logs.join("\n"));
  });
});

describe("POST /api/upload/finalize, bot server: no file id takeover", () => {
  const body = (over: Record<string, unknown> = {}) => ({
    fileId: FILE_ID, filename: "notes.txt", title: "notes.txt", size: 2,
    chunks: [{ index: 0, messageId: "900", channelId: "b1", guildId: "g9", chunkSha256: "a".repeat(64) }],
    ...over,
  });
  beforeEach(() => { botConfig = { guildId: "g9" }; });

  it("a new id is saved with its owner, the manifest posted by the bot", async () => {
    const res = await finalizeRoute.POST(finalizeReq(body()));
    expect(await res.json()).toEqual({ ok: true, fileId: FILE_ID });
    expect(botUploads).toEqual([`bm ${FILE_ID}.manifest.json`]);
    expect(botSaves[0]!.meta).toMatchObject({ ownerId: "u1", guildId: "g9" });
  });

  it("the uploader's own bot file (a retried finalize) is saved again", async () => {
    existing = { id: FILE_ID, ownerId: "u1", deleted: false, webhookId: null };
    expect((await finalizeRoute.POST(finalizeReq(body()))).status).toBe(200);
    expect(botSaves).toHaveLength(1);
  });

  it("refuses someone else's id, a deleted file's, and a webhook file's, before posting or saving", async () => {
    for (const row of [
      { ownerId: "u2", deleted: false, webhookId: null },
      { ownerId: null, deleted: false, webhookId: null },
      { ownerId: "u1", deleted: true, webhookId: null },
      { ownerId: "u1", deleted: false, webhookId: "555" },
      { ownerId: "u2", deleted: false, webhookId: "777" },
    ]) {
      existing = { id: FILE_ID, ...row };
      const res = await finalizeRoute.POST(finalizeReq(body()));
      expect(res.status, JSON.stringify(row)).toBe(409);
    }
    expect(botUploads).toHaveLength(0);
    expect(botSaves).toHaveLength(0);
  });

  it("the save finding the id taken (a race) is a 409 too", async () => {
    botSaveResult = "conflict";
    expect((await finalizeRoute.POST(finalizeReq(body()))).status).toBe(409);
  });

  it("checks the file id's form, as the webhook path does", async () => {
    for (const fileId of ["f1", "../etc", "vv_short", `vv_${"x".repeat(22)}`, 42]) {
      expect((await finalizeRoute.POST(finalizeReq(body({ fileId })))).status, String(fileId)).toBe(400);
    }
    expect(botUploads).toHaveLength(0);
    expect(botSaves).toHaveLength(0);
  });
});

describe("website uploads after being removed from a server, or leaving it (D7)", () => {
  const piece = () => pieceReq(new Uint8Array(20).fill(7), { "x-file-size": "20" });
  const finalize = () => finalizeReq({
    fileId: FILE_ID, filename: "notes.txt", title: "notes.txt", size: 2,
    chunks: [{ index: 0, messageId: "900", channelId: "b1", guildId: "g9", chunkSha256: "a".repeat(64) }],
  });

  it.each<["removed" | "left", string]>([
    ["removed", "You were removed from this server"],
    ["left", "You left this server. Join it again through an invite to upload there."],
  ])("bot path, %s: 403 for pieces and finalize, nothing posted or saved", async (status, message) => {
    botConfig = { guildId: "g9" };
    membership = { spaceId: "sp_9", role: "member", status };
    expect(await (await chunkRoute.POST(piece())).json()).toEqual({ error: message });
    const res = await finalizeRoute.POST(finalize());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: message });
    expect(botUploads).toHaveLength(0);
    expect(botSaves).toHaveLength(0);
    const { getGuildMembership } = await import("@/lib/db");
    expect(vi.mocked(getGuildMembership)).toHaveBeenCalledWith("u1", "g9"); // the bot's guild
  });

  it("webhook path: the same rule", async () => {
    membership = { spaceId: "sp_1", role: "member", status: "removed" };
    const res = await chunkRoute.POST(piece());
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("an active member, or a guild with no server yet, uploads as before", async () => {
    botConfig = { guildId: "g9" };
    for (const m of [{ spaceId: "sp_9", role: "member" as const, status: "active" as const }, null]) {
      membership = m;
      botUploads.length = 0;
      expect((await chunkRoute.POST(piece())).status, JSON.stringify(m)).toBe(200);
      expect(botUploads).toHaveLength(1);
    }
  });
});

describe("message gone vs webhook gone", () => {
  const manifest = {
    version: 1, fileId: "f1", title: "t", originalFilename: "t.bin", size: 2, mimeType: "x", chunkSize: 1, totalChunks: 2,
    fileSha256: "", createdAt: "2026-12-14",
    chunks: [0, 1].map((i) => ({ index: i, discordGuildId: "g1", discordChannelId: "c1", discordMessageId: `${100 + i}`, attachmentName: `f1.part00000${i}.bin`, chunkSha256: "a".repeat(64) })),
  };
  const row = { id: "f1", ownerId: "u1", guildId: "g1", webhookId: "555", manifestChannelId: "c1", manifestMessageId: "199", deleted: false,
    manifest } as unknown as Parameters<typeof deletePieces>[0];
  const answer = (status: number, body?: unknown) => () =>
    body === undefined ? new Response(null, { status }) : Response.json(body, { status });

  it("10008 Unknown Message counts as already removed", async () => {
    answers.push(answer(204), answer(404, { code: 10008, message: "Unknown Message" }), answer(204));
    expect(await deletePieces(row, "u1")).toEqual({ removed: 3, total: 3, webhookGone: false });
    expect(logs.join("\n")).toContain("3/3 Discord messages removed");
  });

  it("10015 Unknown Webhook: nothing counted as removed, and the log says why", async () => {
    for (let i = 0; i < 3; i++) answers.push(answer(404, { code: 10015, message: "Unknown Webhook" }));
    expect(await deletePieces(row, "u1")).toEqual({ removed: 0, total: 3, webhookGone: true });
    const log = logs.join("\n");
    expect(log).toContain("0/3 Discord messages removed");
    expect(log).toContain("webhook 555 is gone in Discord");
    expectNoSecret(log);
  });

  it("a 404 without a code is the webhook gone too, not the message", async () => {
    for (let i = 0; i < 3; i++) answers.push(answer(404));
    expect((await deletePieces(row, "u1")).webhookGone).toBe(true);
  });

  it("some removed before the webhook went: only those are counted", async () => {
    answers.push(answer(204), answer(404, { code: 10015 }), answer(404, { code: 10015 }));
    expect(await deletePieces(row, "u1")).toMatchObject({ removed: 1, webhookGone: true });
  });

  it("fetching links when the webhook is gone: a plain 409, not a generic Discord error", async () => {
    answers.push(answer(404, { code: 10015, message: "Unknown Webhook" }));
    const err = await pieceLinks(row, "u1", 0, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebhookGoneError);
    expect((err as InstanceType<typeof WebhookGoneError>).status).toBe(409);
    expect((err as Error).message).toMatch(/disconnected in Discord/);
  });
});

describe("webhook rate limits when fetching and deleting pieces", () => {
  const manifest = {
    version: 1, fileId: "f1", title: "t", originalFilename: "t.bin", size: 3, mimeType: "x", chunkSize: 1, totalChunks: 3,
    fileSha256: "", createdAt: "2026-12-14",
    chunks: [0, 1, 2].map((i) => ({ index: i, discordGuildId: "g1", discordChannelId: "c1", discordMessageId: `${100 + i}`, attachmentName: `f1.part00000${i}.bin`, chunkSha256: "a".repeat(64) })),
  };
  const row = { id: "f1", ownerId: "u1", guildId: "g1", webhookId: "555", manifestChannelId: "c1", manifestMessageId: null, deleted: false,
    manifest } as unknown as Parameters<typeof deletePieces>[0];
  const limited = (body: Record<string, unknown> | null, headers: Record<string, string> = {}) => () =>
    body ? Response.json(body, { status: 429, headers }) : new Response(null, { status: 429, headers });
  const done = () => new Response(null, { status: 204 });
  const message = (mid: string) => () => Response.json({ attachments: [{ url: `https://cdn.example/${mid}`, filename: "x" }] });

  it("a delete told to wait (retry_after) waits and tries again, instead of failing", async () => {
    answers.push(limited({ message: "You are being rate limited.", retry_after: 0.01, global: false }), done, done, done);
    expect(await deletePieces(row, "u1")).toEqual({ removed: 3, total: 3, webhookGone: false });
    expect(calls.map((c) => `${c.method} ${c.url.split("/messages/")[1]}`)).toEqual(["DELETE 100", "DELETE 100", "DELETE 101", "DELETE 102"]);
  });

  it("the Retry-After header is honoured when the body has no retry_after", async () => {
    answers.push(limited(null, { "retry-after": "0.01" }), done, done, done);
    expect((await deletePieces(row, "u1")).removed).toBe(3);
  });

  it("deletes go one at a time through a webhook", async () => {
    let inFlight = 0;
    let most = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(input), init });
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return new Response(null, { status: 204 });
    }));
    expect((await deletePieces(row, "u1")).removed).toBe(3);
    expect(most).toBe(1);
  });

  it("a fresh link told to wait gets it on the next try", async () => {
    answers.push(limited({ retry_after: 0.01 }), message("100"));
    expect(await pieceLinks(row, "u1", 0, 1)).toEqual([{ index: 0, url: "https://cdn.example/100" }]);
    expect(calls).toHaveLength(2);
  });

  it("a long wait means Discord is turning the server away: a plain 503, no token", async () => {
    answers.push(limited({ message: `rate limited /api/webhooks/555/${SECRET}`, retry_after: 1800, global: true }));
    const err = await pieceLinks(row, "u1", 0, 1).catch((e: unknown) => e);
    expect((err as { status?: number }).status).toBe(503);
    expect((err as Error).message).toMatch(/Discord is turning away DiscVault's server.*30 minutes/);
    expectNoSecret((err as Error).message);
    expect(calls).toHaveLength(1);
  });

  it("gives up after a few short waits; the pieces left are not counted as removed", async () => {
    for (let i = 0; i < 12; i++) answers.push(limited({ retry_after: 0.01 }));
    const result = await deletePieces(row, "u1");
    expect(result).toMatchObject({ removed: 0, total: 3, webhookGone: false });
    expect(calls).toHaveLength(12); // 4 tries for each of the 3 messages
    expectNoSecret(logs.join("\n"));
  });
});
