// Session affinity (Fase 4, lapisan-130).
//
// Rotation (round-robin / LRU spreading) maximises availability but
// cools the upstream prompt cache, which lives per account: every
// account switch is a cache-cold full-price request. So a client
// session is pinned to ONE connection while the session lives, and
// rotation/failover only happens when that connection fails or is
// gated out.
//
// Session marker (the choice, stated): a CLIENT-DECLARED session id —
// the same sources the upstream session manager trusts: headers
// x-session-id / session-id / session_id / x-amp-thread-id /
// x-claude-code-session-id, or body fields session_id /
// conversation_id / prompt_cache_key, or the Claude Code
// metadata.user_id session suffix. Requests without a declared
// session get NO pin (they keep the legacy rotation behaviour).
//
// Store: in-memory Map (process lifetime), TTL 30 min, capped. A pin
// is a preference, never a lock: it is passed as
// preferredConnectionId to credential selection, which still applies
// every gate (probe evidence, breaker, tiers, model locks).

import crypto from "node:crypto";

export const AFFINITY_TTL_MS = 30 * 60 * 1000;
const MAX_PINS = 2000;
const pins = new Map(); // key -> { connectionId, updatedAt }

const SESSION_HEADERS = ["x-session-id", "session-id", "session_id", "x-amp-thread-id", "x-claude-code-session-id"];
const CLAUDE_SESSION_RE = /_session_([a-f0-9-]+)$/;

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name) || null;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && v) return Array.isArray(v) ? v[0] : v;
  }
  return null;
}

export function extractClientSessionId(headers, body) {
  const claudeMeta = typeof body?.metadata?.user_id === "string" ? body.metadata.user_id.match(CLAUDE_SESSION_RE) : null;
  if (claudeMeta) return `claude:${claudeMeta[1]}`;
  for (const h of SESSION_HEADERS) {
    const v = headerValue(headers, h);
    if (v && String(v).trim()) return String(v).trim().slice(0, 256);
  }
  for (const f of ["session_id", "conversation_id", "prompt_cache_key"]) {
    const v = body?.[f];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 256);
  }
  return null;
}

export function affinityKey(apiKeyId, target, sessionId) {
  if (!sessionId) return null;
  return `${apiKeyId || "anon"}|${target || ""}|${sessionId}`;
}

export function sessionHash(sessionId) {
  if (!sessionId) return null;
  return crypto.createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 8);
}

export function getAffinityPin(key, nowMs = Date.now()) {
  if (!key) return null;
  const entry = pins.get(key);
  if (!entry) return null;
  if (nowMs - entry.updatedAt > AFFINITY_TTL_MS) {
    pins.delete(key);
    return null;
  }
  return entry.connectionId;
}

export function setAffinityPin(key, connectionId, nowMs = Date.now()) {
  if (!key || !connectionId) return;
  if (pins.size >= MAX_PINS) {
    const oldest = pins.keys().next().value;
    if (oldest) pins.delete(oldest);
  }
  pins.set(key, { connectionId, updatedAt: nowMs });
}

export function clearAffinityPin(key) {
  if (key) pins.delete(key);
}

export function affinityPinCount() {
  return pins.size;
}
