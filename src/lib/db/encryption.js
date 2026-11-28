// Field-Level Encryption — AES-256-GCM (Fase 1, lapisan-130)
//
// Encrypts credential fields (API keys, OAuth tokens, provider secrets)
// before they are written to SQLite, following the OmniRoute pattern
// (src/lib/db/encryption.ts): AES-256-GCM with a scrypt-derived key and
// the wire format `enc:v1:<iv_hex>:<ciphertext_hex>:<authTag_hex>`.
//
// DELIBERATE DIFFERENCE from OmniRoute: there is NO passthrough mode.
// OmniRoute silently stores plaintext when STORAGE_ENCRYPTION_KEY is
// unset; here a missing/invalid key is a hard startup failure
// (assertStorageEncryptionKey is called during DB init and from
// custom-server.js), because a silent plaintext fallback is exactly the
// kind of quiet trap this layer exists to remove.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync, createHash } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 16;
const KEY_LENGTH = 32;
// Pin the full 16-byte GCM tag on decrypt so truncated tags are rejected.
const AUTH_TAG_LENGTH = 16;
const PREFIX = "enc:v1:";
const STATIC_SALT = "130router-field-encryption-v1";
const MIN_SECRET_LENGTH = 32;

let _derivedKey = null;

export function isEncryptedValue(value) {
  return typeof value === "string" && value.startsWith(PREFIX);
}

export function assertStorageEncryptionKey() {
  const secret = process.env.STORAGE_ENCRYPTION_KEY;
  if (!secret || typeof secret !== "string" || secret.trim().length < MIN_SECRET_LENGTH) {
    throw new Error(
      "[encryption] STORAGE_ENCRYPTION_KEY is missing or too short " +
      `(need >= ${MIN_SECRET_LENGTH} chars). 130router refuses to start without a ` +
      "storage encryption key — there is no plaintext passthrough mode. " +
      "Generate one with: openssl rand -hex 32"
    );
  }
  return secret;
}

function getDerivedKey() {
  if (_derivedKey) return _derivedKey;
  const secret = assertStorageEncryptionKey();
  _derivedKey = scryptSync(secret, STATIC_SALT, KEY_LENGTH);
  return _derivedKey;
}

export function encryptField(value) {
  if (typeof value !== "string" || value.length === 0) return value;
  if (isEncryptedValue(value)) return value; // idempotent — never double-encrypt
  const key = getDerivedKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("hex")}:${ciphertext.toString("hex")}:${authTag.toString("hex")}`;
}

export function decryptField(value) {
  if (!isEncryptedValue(value)) return value;
  const parts = value.split(":");
  // enc:v1:<iv>:<ciphertext>:<tag> → ["enc", "v1", iv, ciphertext, tag]
  if (parts.length !== 5) {
    throw new Error("[encryption] malformed enc:v1 value (wrong segment count)");
  }
  const [, , ivHex, ciphertextHex, tagHex] = parts;
  const key = getDerivedKey();
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, "hex"), { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  try {
    return Buffer.concat([decipher.update(Buffer.from(ciphertextHex, "hex")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      "[encryption] failed to decrypt an enc:v1 value — STORAGE_ENCRYPTION_KEY " +
      "does not match the key used to store it, or the value is corrupt."
    );
  }
}

// Field names whose string values are credentials, matched at any depth
// (covers accessToken/refreshToken/apiKey/idToken at the top level of a
// connection's data blob and providerSpecificData secrets such as
// zaiBusinessToken / zcodeJwtToken / clientSecret / awsSecretAccessKey).
const SECRET_FIELD_EXACT = new Set(["apikey", "accesstoken", "refreshtoken", "idtoken"]);
const SECRET_FIELD_PATTERN = /(token|secret|api[-_]?key|access[-_]?key|private[-_]?key|password|passwd|credential)/i;

export function isSecretFieldName(name) {
  if (typeof name !== "string") return false;
  return SECRET_FIELD_EXACT.has(name.toLowerCase()) || SECRET_FIELD_PATTERN.test(name);
}

function walkSecrets(value, fieldName, fn) {
  if (typeof value === "string") {
    return fieldName !== null && isSecretFieldName(fieldName) ? fn(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => walkSecrets(item, fieldName, fn));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = walkSecrets(v, k, fn);
    return out;
  }
  return value;
}

// Deep-transform a parsed JSON blob: encrypt every credential string.
// Returns a new object; non-secret values are passed through untouched.
export function encryptSecretsInObject(obj) {
  if (!obj || typeof obj !== "object") return obj;
  return walkSecrets(obj, null, encryptField);
}

// Inverse of encryptSecretsInObject. Decryption is prefix-driven (any
// enc:v1: string is decrypted regardless of its field name), so values
// stay readable even if field naming changes later.
function walkDecrypt(value) {
  if (typeof value === "string") return isEncryptedValue(value) ? decryptField(value) : value;
  if (Array.isArray(value)) return value.map(walkDecrypt);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = walkDecrypt(v);
    return out;
  }
  return value;
}

export function decryptSecretsInObject(obj) {
  if (!obj || typeof obj !== "object") return obj;
  return walkDecrypt(obj);
}

// Redacted representation for audit logs / config snapshots: credential
// strings are replaced by a truncated sha256 of the *stored* value, so
// rotations still change the fingerprint while no credential material
// (plain or cipher) is ever written to the audit trail.
export function redactSecretsInObject(obj) {
  if (!obj || typeof obj !== "object") return obj;
  return walkSecrets(obj, null, (v) =>
    v.length === 0 ? v : `sha256:${createHash("sha256").update(v).digest("hex").slice(0, 16)}`
  );
}

export function hashRedactedValue(value) {
  return createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
}
