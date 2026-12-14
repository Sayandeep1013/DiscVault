import { describe, expect, it, beforeAll } from "vitest";
import { encryptToken, decryptToken } from "@/lib/crypto";
import { encodeInvite, decodeInvite } from "@/lib/invite";

beforeAll(() => {
  process.env.ENCRYPTION_KEY = "11".repeat(32); // 32-byte test key, hex
});

describe("token encryption", () => {
  it("round-trips and never contains the plaintext", () => {
    const secret = "webhook-token-example-123";
    const enc = encryptToken(secret);
    expect(enc).not.toContain(secret);
    expect(decryptToken(enc)).toBe(secret);
  });

  it("uses a fresh IV each time", () => {
    expect(encryptToken("same")).not.toBe(encryptToken("same"));
  });
});

describe("invite codes", () => {
  it("round-trips the server config without any token", () => {
    const code = encodeInvite({ guildId: "1", vaultChannelIds: ["2", "3"], manifestChannelId: "4" });
    expect(code.startsWith("DISCVAULT:")).toBe(true);
    expect(decodeInvite(code)).toEqual({ guildId: "1", vaultChannelIds: ["2", "3"], manifestChannelId: "4" });
  });

  it("rejects codes without the prefix", () => {
    expect(() => decodeInvite("nope")).toThrow();
  });
});
