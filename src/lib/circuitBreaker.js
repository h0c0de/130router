// Circuit breaker per connection (Fase 4, lapisan-130) — pure state
// helpers + a small in-memory half-open claim set.
//
// State lives in the connection blob (survives restarts, encrypted at
// rest by the Fase 1 gate like every other connection field):
//   breakerFailures   consecutive counted failures
//   breakerState      "closed" | "open" (half-open is DERIVED: open +
//                     cooldown elapsed — no stored half-open state to
//                     get stuck in)
//   breakerOpenedAt   ISO time the breaker last opened
//   breakerOpenCount  total opens (quarantine signal)
//   breakerLastOpenedAt ISO time of the most recent open
//
// Defaults (settings.circuitBreaker may override): threshold 3
// consecutive counted failures, cooldown 60s. A connection is
// "quarantined" (exposed read-only in the providers API) after 3 opens
// within 24h — quarantine is a label for the operator, never a delete.

export const BREAKER_DEFAULTS = { threshold: 3, cooldownMs: 60 * 1000 };
export const QUARANTINE_OPENS = 3;
export const QUARANTINE_WINDOW_MS = 24 * 60 * 60 * 1000;

const halfOpenInFlight = new Set();

export function getBreakerConfig(settings) {
  const raw = (settings && settings.circuitBreaker) || {};
  return {
    threshold: Number.isFinite(raw.threshold) && raw.threshold >= 1 ? Math.floor(raw.threshold) : BREAKER_DEFAULTS.threshold,
    cooldownMs: Number.isFinite(raw.cooldownMs) && raw.cooldownMs >= 1000 ? raw.cooldownMs : BREAKER_DEFAULTS.cooldownMs,
  };
}

export function breakerStateOf(conn, nowMs = Date.now(), cfg = BREAKER_DEFAULTS) {
  const failures = conn?.breakerFailures || 0;
  const openedAtMs = conn?.breakerOpenedAt ? new Date(conn.breakerOpenedAt).getTime() : null;
  const isOpen = conn?.breakerState === "open" && openedAtMs !== null && Number.isFinite(openedAtMs);
  let state = "closed";
  if (isOpen) state = nowMs - openedAtMs >= cfg.cooldownMs ? "half-open" : "open";
  const lastOpenedMs = conn?.breakerLastOpenedAt ? new Date(conn.breakerLastOpenedAt).getTime() : null;
  const quarantined =
    (conn?.breakerOpenCount || 0) >= QUARANTINE_OPENS &&
    lastOpenedMs !== null && Number.isFinite(lastOpenedMs) &&
    nowMs - lastOpenedMs <= QUARANTINE_WINDOW_MS;
  return {
    state,
    failures,
    openedAt: conn?.breakerOpenedAt || null,
    openCount: conn?.breakerOpenCount || 0,
    quarantined,
  };
}

// Gate verdict for selection: "allow" (closed or claimed half-open),
// "half-open" (cooldown elapsed, caller should claim), "skip".
export function breakerGate(conn, nowMs = Date.now(), cfg = BREAKER_DEFAULTS) {
  const s = breakerStateOf(conn, nowMs, cfg);
  if (s.state === "closed") return "allow";
  if (s.state === "open") return "skip";
  return halfOpenInFlight.has(conn.id) ? "skip" : "half-open";
}

export function claimHalfOpen(connectionId) {
  if (!connectionId) return;
  halfOpenInFlight.add(connectionId);
}

export function releaseHalfOpen(connectionId) {
  if (!connectionId) return;
  halfOpenInFlight.delete(connectionId);
}

export function breakerFailurePatch(conn, nowMs = Date.now(), cfg = BREAKER_DEFAULTS) {
  const failures = (conn?.breakerFailures || 0) + 1;
  const wasOpen = conn?.breakerState === "open";
  if (failures >= cfg.threshold || wasOpen) {
    const nowIso = new Date(nowMs).toISOString();
    return {
      breakerFailures: failures,
      breakerState: "open",
      breakerOpenedAt: nowIso,
      breakerOpenCount: (conn?.breakerOpenCount || 0) + 1,
      breakerLastOpenedAt: nowIso,
    };
  }
  return { breakerFailures: failures };
}

export function breakerSuccessPatch() {
  return { breakerFailures: 0, breakerState: "closed", breakerOpenedAt: null };
}
