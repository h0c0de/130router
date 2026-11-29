// Per-API-key quota & rate-limit settings (Fase 3, lapisan-130).
//
// A key's limits are a flat set of optional integer ceilings; null means
// "no limit" for that dimension. Existing keys have NO row (or an all-null
// row) and therefore behave exactly as before this feature existed.
//
//   tokenBudget24h / tokenBudget7d / tokenBudget30d / tokenBudgetAllTime
//     — token budgets over rolling windows (all-time = since budgetResetAt,
//       or since the beginning when no reset was ever recorded).
//   limitRpm  — requests per rolling 60s
//   limitTpm  — total tokens per rolling 60s
//   limitRph  — requests per rolling 3600s
//   limitRpd  — requests per rolling 86400s
//   limitConcurrency — max simultaneous in-flight requests for the key
//
// Usage numbers always come from the Fase 3 request ledger
// (src/lib/db/repos/ledgerRepo.js) — never from a parallel counter — so
// what the dashboard shows and what the gate enforces cannot drift apart.

export const KEY_LIMIT_FIELDS = [
  "tokenBudget24h",
  "tokenBudget7d",
  "tokenBudget30d",
  "tokenBudgetAllTime",
  "limitRpm",
  "limitTpm",
  "limitRph",
  "limitRpd",
  "limitConcurrency",
];

export const KEY_LIMITS_UNLIMITED = Object.freeze(
  Object.fromEntries(KEY_LIMIT_FIELDS.map((f) => [f, null]))
);

// Rolling windows (ms) for the rate limits and token budgets.
export const LIMIT_WINDOWS_MS = {
  minute: 60 * 1000,
  hour: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30 * 24 * 60 * 60 * 1000,
};

function checkField(value) {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return { ok: false };
  }
  return { ok: true, value };
}

// Validate a (partial) limits object from an API payload. Unknown fields
// are ignored; known fields must be null or a non-negative integer.
// Returns { ok: true, value } with ONLY the provided fields, or
// { ok: false, error }.
export function validateKeyLimitsInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "limits must be an object" };
  }
  const value = {};
  for (const field of KEY_LIMIT_FIELDS) {
    if (!(field in input)) continue;
    const checked = checkField(input[field]);
    if (!checked.ok) {
      return { ok: false, error: `limits.${field} must be a non-negative integer or null` };
    }
    value[field] = checked.value;
  }
  return { ok: true, value };
}

// Merge a stored row (or null) into the full limits shape with nulls.
export function keyLimitsFromRow(row) {
  const out = { ...KEY_LIMITS_UNLIMITED, budgetResetAt: null };
  if (!row) return out;
  for (const field of KEY_LIMIT_FIELDS) {
    const v = row[field];
    out[field] = typeof v === "number" && Number.isFinite(v) ? v : null;
  }
  out.budgetResetAt = row.budgetResetAt || null;
  return out;
}

export function hasAnyLimit(limits) {
  if (!limits) return false;
  return KEY_LIMIT_FIELDS.some((f) => typeof limits[f] === "number");
}

// Seconds until the oldest entry of a rolling window leaves it — the
// honest Retry-After for a windowed limit. Falls back when the window is
// empty (e.g. a concurrency rejection, where no ledger row exists yet).
export function computeRetryAfterSec(oldestTsMs, windowMs, nowMs, fallbackSec = 5) {
  if (!oldestTsMs || !Number.isFinite(oldestTsMs)) return fallbackSec;
  const until = Math.ceil((oldestTsMs + windowMs - nowMs) / 1000);
  return Math.max(1, until);
}
