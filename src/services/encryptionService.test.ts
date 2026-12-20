import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  encrypt,
  decrypt,
  assertEncryptionKeyConfigured,
} from "./encryptionService";

/**
 * AES-256-GCM secret storage: round trip, a key that is missing, malformed or
 * different, tampered ciphertext, and the legacy "UNENCRYPTED:" read path.
 */

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const saved = process.env.ENCRYPTION_KEY;

beforeEach(() => {
  process.env.ENCRYPTION_KEY = KEY_A;
});
afterEach(() => {
  if (saved === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = saved;
});

describe("encrypt / decrypt", () => {
  it("round-trips a secret, with a fresh IV each time", () => {
    const a = encrypt("sk-secret");
    const b = encrypt("sk-secret");
    expect(a).not.toBe(b);
    expect(a.split(":")).toHaveLength(3);
    expect(a).not.toContain("sk-secret");
    expect(decrypt(a)).toBe("sk-secret");
    expect(decrypt(b)).toBe("sk-secret");
  });

  it("round-trips unicode and the empty string", () => {
    expect(decrypt(encrypt("clé ✓"))).toBe("clé ✓");
    expect(decrypt(encrypt(""))).toBe("");
  });

  it("reads the legacy plaintext prefix without a key", () => {
    delete process.env.ENCRYPTION_KEY;
    expect(decrypt("UNENCRYPTED:old-key")).toBe("old-key");
  });

  it("fails to decrypt with a different key", () => {
    const stored = encrypt("sk-secret");
    process.env.ENCRYPTION_KEY = KEY_B;
    expect(() => decrypt(stored)).toThrow();
  });

  it("fails to decrypt tampered ciphertext", () => {
    const [iv, tag, data] = encrypt("sk-secret").split(":");
    const flipped = Buffer.from(data, "base64");
    flipped[0] ^= 0xff;
    expect(() =>
      decrypt([iv, tag, flipped.toString("base64")].join(":")),
    ).toThrow();
  });

  it("rejects a value that is not iv:tag:ciphertext", () => {
    expect(() => decrypt("abc:def")).toThrow(/Invalid encrypted format/);
  });
});

describe("key configuration", () => {
  it("accepts a 32-byte hex key", () => {
    expect(() => assertEncryptionKeyConfigured()).not.toThrow();
  });

  it("refuses a missing key", () => {
    delete process.env.ENCRYPTION_KEY;
    expect(() => assertEncryptionKeyConfigured()).toThrow(/is required/);
    expect(() => encrypt("x")).toThrow(/is required/);
  });

  it("refuses a key of the wrong length", () => {
    process.env.ENCRYPTION_KEY = "abcd";
    expect(() => encrypt("x")).toThrow(/got 2 bytes/);
  });
});
