import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { checkVaultManifest } from "@/lib/manifest-check";

const fixture = () =>
  JSON.parse(readFileSync(fileURLToPath(new URL("../../../packages/core/fixtures/manifests/with-attachment-ids.json", import.meta.url)), "utf-8"));
const VAULT = { guildId: "1506970008591532052", channelId: "1582013701974794354" };

describe("checkVaultManifest", () => {
  it("accepts a manifest whose pieces are all in the vault channel", () => {
    const r = checkVaultManifest(fixture(), VAULT);
    expect(r.ok).toBe(true);
  });

  it("drops fields it doesn't know", () => {
    const m = fixture();
    m.evil = "x";
    m.chunks[0].extra = "y";
    const r = checkVaultManifest(m, VAULT);
    expect(r.ok && JSON.stringify(r.manifest)).not.toMatch(/evil|extra/);
  });

  it.each([
    ["another server", (m: any) => { m.chunks[1].discordGuildId = "999"; }, /not in your vault channel/],
    ["another channel", (m: any) => { m.chunks[0].discordChannelId = "999"; }, /not in your vault channel/],
    ["a missing piece", (m: any) => { m.chunks.pop(); }, /Expected 2 pieces/],
    ["pieces out of order", (m: any) => { m.chunks.reverse(); }, /out of order/],
    ["a wrong piece name", (m: any) => { m.chunks[0].attachmentName = "x.bin"; }, /wrong name/],
    ["a bad hash", (m: any) => { m.chunks[0].chunkSha256 = "zz"; }, /invalid hash/],
    ["a bad message id", (m: any) => { m.chunks[0].discordMessageId = "../1"; }, /invalid message id/],
    ["a bad file id", (m: any) => { m.fileId = "../../etc"; }, /Invalid fileId/],
    ["oversized pieces", (m: any) => { m.chunkSize = 50 * 1024 * 1024; }, /Invalid chunkSize/],
  ])("refuses %s", (_name, mutate, error) => {
    const m = fixture();
    mutate(m);
    const r = checkVaultManifest(m, VAULT);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(error);
  });

  it("accepts an empty file with no pieces", () => {
    const m = { ...fixture(), size: 0, totalChunks: 0, chunks: [] };
    expect(checkVaultManifest(m, VAULT).ok).toBe(true);
  });
});

// ── Routes ────────────────────────────────────────────────────────────────────

let session: { user_id: string; username: string; avatar: null; source: string } | null = null;
let vault: Record<string, unknown> | null = null;
let saveResult: "saved" | "conflict" = "saved";
const saves: unknown[] = [];

vi.mock("@/lib/db", () => ({
  getUserBySession: vi.fn(async () => session),
  getBotConfig: vi.fn(async () => null),
  getActiveWebhookVault: vi.fn(async () => vault),
  listActiveWebhookVaults: vi.fn(async () => (vault ? [{ ...vault, serverId: "sp_1" }] : [])),
  getGuildMembership: vi.fn(async () => ({ spaceId: "sp_1", role: "owner", status: "active" })),
  ensureSpaceMember: vi.fn(async () => ({ serverId: "sp_1", status: "active" })),
  getWebhookToken: vi.fn(async () => "WEBHOOK-SECRET"),
  listVaultFiles: vi.fn(async () => [
    { manifest: fixture(), ownerId: "u1", guildId: VAULT.guildId, webhookId: "555", createdAt: "2026-12-14" },
    { manifest: fixture(), ownerId: "u2", guildId: VAULT.guildId, webhookId: null, createdAt: "2026-12-13" },
    { manifest: fixture(), ownerId: "u1", guildId: VAULT.guildId, webhookId: "444", createdAt: "2026-12-12" },
  ]),
  saveVaultFile: vi.fn(async (_m: unknown, meta: unknown) => { saves.push(meta); return saveResult; }),
}));

const vaultRoute = await import("@/app/api/v2/vault/route");
const filesRoute = await import("@/app/api/v2/files/route");

const req = (path: string, init?: { method?: string; body?: string }) =>
  new NextRequest(`https://discvault.example${path}`, { ...init, headers: { authorization: "Bearer t" } });

beforeEach(() => {
  session = { user_id: "u1", username: "tester", avatar: null, source: "desktop" };
  vault = { id: "wh_555", userId: "u1", guildId: VAULT.guildId, channelId: VAULT.channelId, webhookId: "555", active: true, createdAt: "2026-12-14" };
  saveResult = "saved";
  saves.length = 0;
});

describe("GET /api/v2/vault", () => {
  it("gives the webhook link to the desktop app", async () => {
    const body = await (await vaultRoute.GET(req("/api/v2/vault"))).json();
    expect(body.vault.webhookUrl).toBe("https://discord.com/api/webhooks/555/WEBHOOK-SECRET");
  });
  it("never to a web or CLI session", async () => {
    for (const source of ["web", "cli"]) {
      session = { ...session!, source };
      const text = await (await vaultRoute.GET(req("/api/v2/vault"))).text();
      expect(text).not.toContain("WEBHOOK-SECRET");
      expect(JSON.parse(text).vault.webhookId).toBe("555");
    }
  });
  it("needs a session", async () => {
    session = null;
    expect((await vaultRoute.GET(req("/api/v2/vault"))).status).toBe(401);
  });
});

describe("/api/v2/files", () => {
  it("lists who posted each file and who may delete it", async () => {
    const { files } = await (await filesRoute.GET(req("/api/v2/files"))).json();
    expect(files.map((f: any) => [f.postedBy, f.canDelete])).toEqual([
      ["this-vault", true], ["bot", false], ["old-vault", true],
    ]);
  });

  it("saves with server, channel and webhook from the caller's vault", async () => {
    const res = await filesRoute.POST(req("/api/v2/files", { method: "POST", body: JSON.stringify({ manifest: fixture(), manifestMessageId: "1582014100000000000" }) }));
    expect(res.status).toBe(200);
    // folder: the top level when none is named (sharing S5)
    expect(saves[0]).toEqual({ ownerId: "u1", guildId: VAULT.guildId, channelId: VAULT.channelId, webhookId: "555", manifestMessageId: "1582014100000000000", folder: "" });
  });

  it("someone else's file id is a 409", async () => {
    saveResult = "conflict";
    const res = await filesRoute.POST(req("/api/v2/files", { method: "POST", body: JSON.stringify({ manifest: fixture() }) }));
    expect(res.status).toBe(409);
  });

  it("pieces outside the vault are a 400 and nothing is saved", async () => {
    const m = fixture();
    m.chunks[0].discordGuildId = "999";
    const res = await filesRoute.POST(req("/api/v2/files", { method: "POST", body: JSON.stringify({ manifest: m }) }));
    expect(res.status).toBe(400);
    expect(saves).toHaveLength(0);
  });

  it("no vault channel connected is a 409", async () => {
    vault = null;
    const res = await filesRoute.POST(req("/api/v2/files", { method: "POST", body: JSON.stringify({ manifest: fixture() }) }));
    expect(res.status).toBe(409);
  });
});
