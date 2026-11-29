// Per-API-key quota & rate-limit gate (Fase 3, lapisan-130).
//
// Enforcement lives at the chat request gate: after the key is
// authenticated and its access list checked, before any routing or
// credential lookup — a rejected request never touches a provider
// account. All usage numbers come from the Fase 3 request ledger
// (getKeyUsageSince); there is no parallel counter that could drift.
//
// Dimensions (all optional per key; unset = unlimited):
//   token budgets  — rolling 24h / 7d / 30d / all-time token sums,
//                    each window starting no earlier than budgetResetAt
//   rate limits    — requests & tokens per rolling minute, requests
//                    per rolling hour and day
//   concurrency    — in-flight requests for the key, tracked in memory:
//                    acquired at the gate, released when the request's
//                    ledger row is written (true completion), when a
//                    non-streaming response is returned, or by a stale
//                    sweep after 15 minutes (dropped streams).

import { getKeyLimits } from "@/lib/db/repos/keyLimitsRepo.js";
import { getKeyUsageSince } from "@/lib/db/repos/ledgerRepo.js";
import { LIMIT_WINDOWS_MS, hasAnyLimit, computeRetryAfterSec } from "@/shared/utils/keyLimits.js";
import * as log from "../utils/logger.js";

const CONCURRENCY_STALE_MS = 15 * 60 * 1000;
if (!global._keyConcurrency) global._keyConcurrency = new Map(); // keyId -> Map(requestId -> ts)
const inflight = global._keyConcurrency;

function purgeStale(keyId, now) {
  const map = inflight.get(keyId);
  if (!map) return 0;
  for (const [rid, ts] of map) {
    if (now - ts > CONCURRENCY_STALE_MS) map.delete(rid);
  }
  if (map.size === 0) inflight.delete(keyId);
  return map.size;
}

export function acquireConcurrency(keyId, requestId, limit) {
  if (!keyId || !requestId) return true;
  const now = Date.now();
  const current = purgeStale(keyId, now);
  if (typeof limit === "number" && current >= limit) return false;
  if (!inflight.has(keyId)) inflight.set(keyId, new Map());
  inflight.get(keyId).set(requestId, now);
  return true;
}

export function releaseConcurrencyByRequest(requestId) {
  if (!requestId) return;
  for (const [keyId, map] of inflight) {
    if (map.delete(requestId) && map.size === 0) inflight.delete(keyId);
  }
}

export function currentConcurrency(keyId) {
  return purgeStale(keyId, Date.now());
}

const iso = (ms) => new Date(ms).toISOString();

// Check every configured limit for a key record ({ id, name }).
// Returns { allowed: true, limits } or
// { allowed: false, limit, used, cap, reason, retryAfterSec, limits }.
export async function checkKeyQuota(keyRecord) {
  const limits = await getKeyLimits(keyRecord?.id);
  if (!keyRecord?.id || !hasAnyLimit(limits)) {
    return { allowed: true, limits };
  }
  const now = Date.now();
  const keyId = keyRecord.id;
  const deny = (limit, used, cap, retryAfterSec) => ({
    allowed: false,
    limits,
    limit,
    used,
    cap,
    retryAfterSec: Math.max(1, retryAfterSec || 5),
    reason: `API key "${keyRecord.name || keyId}" exceeded ${limit} (${used}/${cap})`,
  });

  // Rolling rate windows (minute / hour / day share one pass each).
  if (limits.limitRpm != null || limits.limitTpm != null) {
    const u = await getKeyUsageSince(keyId, iso(now - LIMIT_WINDOWS_MS.minute));
    const oldest = u.oldestTs ? Date.parse(u.oldestTs) : null;
    if (limits.limitRpm != null && u.requests >= limits.limitRpm) {
      return deny("limitRpm", u.requests, limits.limitRpm, computeRetryAfterSec(oldest, LIMIT_WINDOWS_MS.minute, now));
    }
    if (limits.limitTpm != null && u.tokens >= limits.limitTpm) {
      return deny("limitTpm", u.tokens, limits.limitTpm, computeRetryAfterSec(oldest, LIMIT_WINDOWS_MS.minute, now));
    }
  }
  if (limits.limitRph != null) {
    const u = await getKeyUsageSince(keyId, iso(now - LIMIT_WINDOWS_MS.hour));
    if (u.requests >= limits.limitRph) {
      return deny("limitRph", u.requests, limits.limitRph, computeRetryAfterSec(u.oldestTs ? Date.parse(u.oldestTs) : null, LIMIT_WINDOWS_MS.hour, now, 60));
    }
  }
  if (limits.limitRpd != null) {
    const u = await getKeyUsageSince(keyId, iso(now - LIMIT_WINDOWS_MS.day));
    if (u.requests >= limits.limitRpd) {
      return deny("limitRpd", u.requests, limits.limitRpd, computeRetryAfterSec(u.oldestTs ? Date.parse(u.oldestTs) : null, LIMIT_WINDOWS_MS.day, now, 300));
    }
  }

  // Token budgets. Each window starts at the later of (now - window)
  // and the manual budgetResetAt; all-time starts at budgetResetAt.
  const resetMs = limits.budgetResetAt ? Date.parse(limits.budgetResetAt) : 0;
  const budgets = [
    ["tokenBudget24h", LIMIT_WINDOWS_MS.day],
    ["tokenBudget7d", LIMIT_WINDOWS_MS.week],
    ["tokenBudget30d", LIMIT_WINDOWS_MS.month],
    ["tokenBudgetAllTime", null],
  ];
  for (const [field, windowMs] of budgets) {
    const cap = limits[field];
    if (cap == null) continue;
    const startMs = windowMs ? Math.max(now - windowMs, resetMs) : resetMs;
    const u = await getKeyUsageSince(keyId, iso(startMs));
    if (u.tokens >= cap) {
      const retry = windowMs
        ? computeRetryAfterSec(u.oldestTs ? Date.parse(u.oldestTs) : null, windowMs, now, 3600)
        : 3600; // all-time: only a manual reset reopens it; 1h is a recheck hint
      return deny(field, u.tokens, cap, retry);
    }
  }

  // Concurrency is acquired by the caller (it needs the requestId);
  // surface the current count for the caller's acquire decision.
  return { allowed: true, limits, concurrency: currentConcurrency(keyId) };
}

export function quotaDeniedResponse(verdict) {
  log.warn("QUOTA", verdict.reason);
  return new Response(
    JSON.stringify({
      error: {
        message: `${verdict.reason}. Retry after ${verdict.retryAfterSec}s.`,
        type: "rate_limit_error",
        code: "key_quota_exceeded",
      },
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Retry-After": String(verdict.retryAfterSec),
      },
    }
  );
}
