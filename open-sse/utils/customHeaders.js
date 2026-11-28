// Per-connection custom headers (Fase 2, lapisan-130) — pure helpers.
//
// A connection may carry a `customHeaders` object ({ name: value }) that
// is merged into every upstream request made with that connection's
// credentials. This module is dependency-free on purpose: the DB layer
// uses it to validate at write time, and the executor layer uses it to
// sanitize again at request time (defense in depth — a value written
// before validation existed, or restored by a raw DB import, must never
// reach the wire unchecked).

// Header names a custom header may never set: auth and framing headers
// are owned by the executor. Letting a stored value override them would
// silently break (or redirect) authentication — the exact class of quiet
// trap Fase 2 exists to remove.
export const BLOCKED_CUSTOM_HEADER_NAMES = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "apikey",
  "content-type",
  "content-length",
  "host",
  "accept",
  "connection",
  "cookie",
  "proxy-authorization",
  "transfer-encoding",
  "upgrade",
]);

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_HEADERS = 32;
const MAX_NAME_LENGTH = 128;
const MAX_VALUE_LENGTH = 1024;

export function isValidCustomHeaderName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= MAX_NAME_LENGTH &&
    HEADER_NAME_RE.test(name)
  );
}

export function isValidCustomHeaderValue(value) {
  if (typeof value !== "string" || value.length > MAX_VALUE_LENGTH) return false;
  // No control characters (incl. CR/LF) — a stored value must never be
  // able to smuggle extra headers into an upstream request.
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function isBlockedCustomHeaderName(name) {
  return typeof name === "string" && BLOCKED_CUSTOM_HEADER_NAMES.has(name.toLowerCase());
}

function typedError(message) {
  const err = new Error(message);
  err.code = "CUSTOM_HEADERS_INVALID";
  return err;
}

// Validate a user-supplied customHeaders value for storage. Returns a
// normalized plain object (trimmed names/values) or throws a typed
// CUSTOM_HEADERS_INVALID error naming the offending entry.
export function validateCustomHeaders(input) {
  if (input === null || input === undefined) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw typedError("customHeaders must be an object mapping header names to values");
  }
  const entries = Object.entries(input);
  if (entries.length > MAX_HEADERS) {
    throw typedError(`customHeaders has ${entries.length} entries; the limit is ${MAX_HEADERS}`);
  }
  const out = {};
  const seen = new Set();
  for (const [rawName, rawValue] of entries) {
    const name = typeof rawName === "string" ? rawName.trim() : rawName;
    if (!isValidCustomHeaderName(name)) {
      throw typedError(`Invalid custom header name: ${JSON.stringify(rawName)}`);
    }
    const key = name.toLowerCase();
    if (isBlockedCustomHeaderName(name)) {
      throw typedError(`Custom header "${name}" is reserved and cannot be set per-connection`);
    }
    if (seen.has(key)) {
      throw typedError(`Duplicate custom header name (case-insensitive): "${name}"`);
    }
    seen.add(key);
    if (typeof rawValue !== "string") {
      throw typedError(`Custom header "${name}" must have a string value`);
    }
    const value = rawValue.trim();
    if (!isValidCustomHeaderValue(value)) {
      throw typedError(`Custom header "${name}" has an invalid value (control characters or over ${MAX_VALUE_LENGTH} chars)`);
    }
    out[name] = value;
  }
  return out;
}

// Runtime sanitize: returns a safe { name: value } object to merge into
// an upstream request, silently dropping anything invalid or blocked.
// Returns null when there is nothing usable.
export function sanitizeCustomHeaders(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out = {};
  for (const [name, value] of Object.entries(input)) {
    if (!isValidCustomHeaderName(name)) continue;
    if (isBlockedCustomHeaderName(name)) continue;
    if (!isValidCustomHeaderValue(value)) continue;
    out[name] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}
