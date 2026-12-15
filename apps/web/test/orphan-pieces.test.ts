import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// POST /api/v2/webhooks/:webhookId/messages/delete: the desktop app removes
// pieces it posted through one of the user's own webhooks and no longer holds
// the URL of (a cancelled upload; a server left or removed from while it was
// closed). The server keeps every webhook vault's token, active or not.

const SECRET = "WEBHOOK-SECRET_abc.123-xyz";
const OLD_SECRET = "OLD-WEBHOOK-SECRET_x.1";
let session: string | null;
type Answer = () => Response;
let answers: Record<string, Answer[]>; // per message id, in order; default 204
const calls: Array<{ method: string; url: string }> = [];
const logs: string[] = [];
let inFlight = 0;
let maxInFlight = 0;

vi.mock("@/lib/db", () => ({
  getUserBySession: vi.fn(async () => session && { user_id: session, username: session, avatar: null, source: "desktop" }),
  getBotConfig: vi.fn(async () => null),
  // u1's webhook vaults: 555 (active) and 444 (turned off when they left that server)
  getWebhookToken: vi.fn(async (owner: string, id: string) =>
    owner === "u1" && id === "555" ? SECRET : owner === "u1" && id === "444" ? OLD_SECRET : null),
}));

const route = await import("@/app/api/v2/webhooks/[webhookId]/messages/delete/route");

const req = (webhookId: string, body: unknown) =>
  route.POST(
    new NextRequest(`https://discvault.example/api/v2/webhooks/${webhookId}/messages/delete`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ webhookId }) }
  );
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> });
const discord = (status: number, body: Record<string, unknown> = {}) => () => Response.json(body, { status });
const deletedIds = () => calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop());

beforeEach(() => {
  session = "u1";
  answers = {};
  calls.length = 0;
  logs.length = 0;
  inFlight = maxInFlight = 0;
  delete process.env.DISCORD_RELAY_URL;
  delete process.env.DISCORD_RELAY_KEY;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? "GET", url });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    const next = answers[url.split("/").pop()!]?.shift();
    return next ? next() : new Response(null, { status: 204 });
  }));
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function expectNoSecrets(text: string) {
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(OLD_SECRET);
}

describe("removing leftover pieces through your own webhook", () => {
  it("deletes each message through the webhook, one at a time", async () => {
    const res = await json(await req("555", { messageIds: ["101", "102", "103"] }));
    expect(res).toEqual({ status: 200, body: { deleted: ["101", "102", "103"], gone: [], failed: [] } });
    expect(calls.map((c) => [c.method, c.url])).toEqual(
      ["101", "102", "103"].map((id) => ["DELETE", `https://discord.com/api/v10/webhooks/555/${SECRET}/messages/${id}`])
    );
    expect(maxInFlight).toBe(1);
    expectNoSecrets(JSON.stringify(res));
    expectNoSecrets(logs.join("\n"));
  });

  it("an inactive webhook of yours works too (you left or were removed: these are your pieces)", async () => {
    const res = await json(await req("444", { messageIds: ["201"] }));
    expect(res.body).toEqual({ deleted: ["201"], gone: [], failed: [] });
    expect(calls[0]!.url).toContain(`/webhooks/444/${OLD_SECRET}/messages/201`);
  });

  it("10008 Unknown Message counts as gone; other refusals as failed, and the rest still go", async () => {
    answers["102"] = [discord(404, { code: 10008, message: "Unknown Message" })];
    answers["103"] = [discord(403, { code: 50001, message: "Missing Access" })];
    answers["104"] = [discord(500)];
    const res = await json(await req("555", { messageIds: ["101", "102", "103", "104", "105"] }));
    expect(res).toEqual({ status: 200, body: { deleted: ["101", "105"], gone: ["102"], failed: ["103", "104"] } });
    expectNoSecrets(logs.join("\n"));
  });

  it("10015 Unknown Webhook: stops and answers 409", async () => {
    answers["102"] = [discord(404, { code: 10015, message: "Unknown Webhook" })];
    const res = await json(await req("555", { messageIds: ["101", "102", "103"] }));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: "That vault channel was disconnected in Discord, so its pieces can't be removed",
      deleted: ["101"],
    });
    expect(deletedIds()).toEqual(["101", "102"]); // 103 was never tried
  });

  it("a short 429 is waited out; a long one stops, and what's left counts as failed", async () => {
    answers["101"] = [discord(429, { retry_after: 0.01 })];
    answers["102"] = [discord(429, { retry_after: 120 })];
    const res = await json(await req("555", { messageIds: ["101", "102", "103"] }));
    expect(res).toEqual({ status: 200, body: { deleted: ["101"], gone: [], failed: ["102", "103"] } });
    expect(deletedIds()).toEqual(["101", "101", "102"]);
  });

  it("goes through the Discord relay when one is set", async () => {
    process.env.DISCORD_RELAY_URL = "https://relay.example/";
    process.env.DISCORD_RELAY_KEY = "relay-key";
    await req("555", { messageIds: ["101"] });
    expect(calls[0]!.url).toBe(`https://relay.example/api/v10/webhooks/555/${SECRET}/messages/101`);
  });

  it("someone else's webhook, an unknown or malformed one: 404 Webhook not found, nothing sent", async () => {
    for (const id of ["999", "abc", "555x"]) {
      expect(await json(await req(id, { messageIds: ["101"] })), id).toEqual({ status: 404, body: { error: "Webhook not found" } });
    }
    session = "u2";
    expect((await req("555", { messageIds: ["101"] })).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("refuses bad message ids: 400, nothing sent", async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => String(1000 + i));
    for (const body of [
      {}, { messageIds: [] }, { messageIds: "101" }, { messageIds: [101] }, { messageIds: ["101", "abc"] },
      { messageIds: ["1".repeat(26)] }, { messageIds: [...fifty, "2000"] }, "not json",
    ]) {
      expect((await req("555", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toHaveLength(0);
    expect((await req("555", { messageIds: fifty })).status).toBe(200); // 50 is the most
  });

  it("needs a session", async () => {
    session = null;
    expect((await req("555", { messageIds: ["101"] })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
