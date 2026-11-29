// Health tiers per connection/account (Fase 4, lapisan-130) — pure
// helpers. Complements the circuit breaker: the breaker is a hard gate
// per connection; tiers are a soft preference order inside selection.
//
//   clean     no recent counted failure (default)
//   suspect   one counted failure recently; still selectable, but only
//             after clean candidates; heals back to clean automatically
//             after ±1h without further failure
//   cooldown  failed again while suspect; excluded from selection
//             until healthTierUntil passes (fail-open valve in the
//             selector if EVERY candidate is in cooldown)
//
// State in the connection blob: healthTier, healthTierAt (ISO),
// healthTierUntil (ISO, cooldown only). Effective tier is derived at
// read time, so healing needs no writer.

export const TIER_DEFAULTS = {
  suspectHealMs: 60 * 60 * 1000, // ±1h, per the 9pro pattern in the plan
  cooldownMs: 10 * 60 * 1000,
};

export function getTierConfig(settings) {
  const raw = (settings && settings.healthTiers) || {};
  return {
    suspectHealMs: Number.isFinite(raw.suspectHealMs) && raw.suspectHealMs >= 60 * 1000 ? raw.suspectHealMs : TIER_DEFAULTS.suspectHealMs,
    cooldownMs: Number.isFinite(raw.cooldownMs) && raw.cooldownMs >= 10 * 1000 ? raw.cooldownMs : TIER_DEFAULTS.cooldownMs,
  };
}

export function effectiveTier(conn, nowMs = Date.now(), cfg = TIER_DEFAULTS) {
  const tier = conn?.healthTier || "clean";
  const atMs = conn?.healthTierAt ? new Date(conn.healthTierAt).getTime() : null;
  if (tier === "cooldown") {
    const untilMs = conn?.healthTierUntil ? new Date(conn.healthTierUntil).getTime() : null;
    if (untilMs !== null && Number.isFinite(untilMs) && nowMs >= untilMs) return "suspect";
    return "cooldown";
  }
  if (tier === "suspect") {
    if (atMs !== null && Number.isFinite(atMs) && nowMs - atMs >= cfg.suspectHealMs) return "clean";
    return "suspect";
  }
  return "clean";
}

export const TIER_RANK = { clean: 0, suspect: 1, cooldown: 2 };

export function tierFailurePatch(conn, nowMs = Date.now(), cfg = TIER_DEFAULTS) {
  const current = effectiveTier(conn, nowMs, cfg);
  const nowIso = new Date(nowMs).toISOString();
  if (current === "clean") {
    return { healthTier: "suspect", healthTierAt: nowIso, healthTierUntil: null };
  }
  // suspect (or an expired cooldown acting as suspect) fails again
  return {
    healthTier: "cooldown",
    healthTierAt: nowIso,
    healthTierUntil: new Date(nowMs + cfg.cooldownMs).toISOString(),
  };
}

export function tierSuccessPatch() {
  return { healthTier: "clean", healthTierAt: null, healthTierUntil: null };
}
