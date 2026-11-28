import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  encryptField,
  decryptField,
  isEncryptedValue,
  encryptSecretsInObject,
  decryptSecretsInObject,
  redactSecretsInObject,
  assertStorageEncryptionKey,
} from "../../src/lib/db/encryption.js";

const ORIGINAL = process.env.STORAGE_ENCRYPTION_KEY;

beforeAll(() => {
  process.env.STORAGE_ENCRYPTION_KEY = "0".repeat(64);
});

afterAll(() => {
  if (ORIGINAL === undefined) delete process.env.STORAGE_ENCRYPTION_KEY;
  else process.env.STORAGE_ENCRYPTION_KEY = ORIGINAL;
});

describe("storage encryption (Fase 1)", () => {
  it("round-trips a field and uses the enc:v1 format with a 16-byte tag", () => {
    const enc = encryptField("sk-test-1234567890");
    expect(isEncryptedValue(enc)).toBe(true);
    const parts = enc.split(":");
    expect(parts).toHaveLength(5);
    expect(parts[0]).toBe("enc");
    expect(parts[1]).toBe("v1");
    expect(Buffer.from(parts[4], "hex")).toHaveLength(16);
    expect(decryptField(enc)).toBe("sk-test-1234567890");
  });

  it("is idempotent — never double-encrypts", () => {
    const enc = encryptField("token-value");
    expect(encryptField(enc)).toBe(enc);
  });

  it("leaves plaintext untouched on decrypt (legacy read tolerance)", () => {
    expect(decryptField("plain-legacy-value")).toBe("plain-legacy-value");
  });

  it("encrypts only credential-named fields inside nested objects", () => {
    const input = {
      apiKey: "key-1",
      name: "conn",
      providerSpecificData: { zaiBusinessToken: "tok-2", baseUrl: "https://x", prefix: "p" },
      expiresAt: "2030-01-01",
    };
    const enc = encryptSecretsInObject(input);
    expect(isEncryptedValue(enc.apiKey)).toBe(true);
    expect(isEncryptedValue(enc.providerSpecificData.zaiBusinessToken)).toBe(true);
    expect(enc.providerSpecificData.baseUrl).toBe("https://x");
    expect(enc.name).toBe("conn");
    expect(decryptSecretsInObject(enc)).toEqual(input);
  });

  it("redaction replaces credentials with a fingerprint, never the value", () => {
    const red = redactSecretsInObject({ apiKey: "super-secret", name: "n" });
    expect(red.apiKey.startsWith("sha256:")).toBe(true);
    expect(red.apiKey).not.toContain("super-secret");
    expect(red.name).toBe("n");
  });

  it("refuses to operate without a key (no passthrough)", () => {
    delete process.env.STORAGE_ENCRYPTION_KEY;
    expect(() => assertStorageEncryptionKey()).toThrow(/STORAGE_ENCRYPTION_KEY/);
    process.env.STORAGE_ENCRYPTION_KEY = "0".repeat(64);
  });
});
