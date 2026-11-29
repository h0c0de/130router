// Adaptive combo ordering (Fase 4, lapisan-130, butir 13c).
//
// A combo's member order is its try order — a rotting leg in front
// costs a failed attempt on every request. This cycle reorders
// OPT-IN combos from measured Fase 3 ledger data (failure rate, then
// p50 latency, over the last 7 days):
//
//   - opt-in per combo: settings.comboStrategies[name].adaptive === true
//   - freezable per combo: settings.comboStrategies[name].adaptiveFrozen
//   - bounded change: adjacent swaps only, each member moves at most
//     ONE position per cycle (no oscillation)
//   - every applied reorder goes through combosRepo.updateCombo, so it
//     lands in the Fase 1 config_audit_log like any other mutation
//   - NO timer by default: the cycle runs when triggered via
//     POST /api/combos/adaptive (operator/cron), never silently
//
// Members with no ledger data keep their relative order (score ties
// break by current position).

import { getSettings, getCombos, updateCombo } from "@/lib/localDb";
import { getLedgerStatsByModel } from "@/lib/db/repos/ledgerRepo.js";

export const ADAPTIVE_WINDOW_DAYS = 7;

export function boundedReorder(current, desiredRank) {
  const result = [...current];
  const swapped = new Set();
  for (let i = 0; i < result.length - 1; i++) {
    const a = result[i];
    const b = result[i + 1];
    if (swapped.has(a) || swapped.has(b)) continue;
    if ((desiredRank.get(b) ?? 0) < (desiredRank.get(a) ?? 0)) {
      result[i] = b;
      result[i + 1] = a;
      swapped.add(a);
      swapped.add(b);
    }
  }
  return result;
}

export async function runAdaptiveCycle({ windowDays = ADAPTIVE_WINDOW_DAYS, nowMs = Date.now() } = {}) {
  const settings = await getSettings();
  const strategies = settings.comboStrategies || {};
  const combos = await getCombos();
  const since = new Date(nowMs - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const stats = await getLedgerStatsByModel(since);
  const results = [];

  for (const combo of combos) {
    const cfg = strategies[combo.name] || {};
    if (!cfg.adaptive) continue;
    if (cfg.adaptiveFrozen) {
      results.push({ combo: combo.name, action: "frozen" });
      continue;
    }
    const scored = combo.models.map((model, index) => {
      const s = stats.get(model) || { requests: 0, failures: 0, failRate: 0, p50: null };
      return { model, index, failRate: s.failRate, p50: s.p50, requests: s.requests };
    });
    const desired = [...scored].sort((a, b) =>
      (a.failRate - b.failRate) ||
      ((a.p50 ?? Infinity) - (b.p50 ?? Infinity)) ||
      (a.index - b.index)
    );
    const desiredRank = new Map(desired.map((x, i) => [x.model, i]));
    const bounded = boundedReorder(combo.models, desiredRank);
    const changed = bounded.join("\n") !== combo.models.join("\n");
    if (changed) {
      await updateCombo(combo.id, { models: bounded });
      results.push({ combo: combo.name, action: "reordered", from: combo.models, to: bounded });
    } else {
      results.push({ combo: combo.name, action: "unchanged" });
    }
  }
  return { windowDays, since, results };
}

export async function adaptiveStatus() {
  const settings = await getSettings();
  const strategies = settings.comboStrategies || {};
  const combos = await getCombos();
  return combos
    .filter((c) => (strategies[c.name] || {}).adaptive)
    .map((c) => ({ combo: c.name, frozen: !!(strategies[c.name] || {}).adaptiveFrozen }));
}
