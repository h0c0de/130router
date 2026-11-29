// Measurement gate for the Fase 6 compression layer (plan item 20).
//
// The Headroom lesson (15 Nov 2026: 94% of requests paid a ~10s latency
// tax for no savings) becomes a mechanism here, not a hope: an evaluator
// reads the Fase 3 routingDecisions trail and, per (combo, engine),
// compares requests that ran the engine against requests on the same
// combo that ran no compression at all:
//
//   trip when  samples(engine) >= gate.minSamples
//              AND p50 latency(engine rows) exceeds p50 latency(baseline
//                  rows) by more than gate.maxLatencyP50IncreasePct
//              AND mean token saving < gate.minTokenSavingPct
//
// A tripped engine is disabled for that combo in settings (the Fase 1
// audit trail records the settings mutation via updateSettings), a
// gateDisabled record is kept in settings, and a routingDecisions row
// of type "compression-gate" is written (same precedent as the Fase 3
// quota-rejection rows: a decision that consumed no upstream tokens).
//
// Scope, stated honestly: the transforming engines (rtk, caveman,
// dedup) are gated. The exact-match cache is REPORTED but not gated by
// this rule — its failure mode is staleness, governed by TTL and the
// injection-version-bound key, and its hits only ever remove latency.
//
// Like the Fase 4 adaptive cycle, the gate runs when triggered via
// POST /api/compression/evaluate — no silent timer.

import { getSettings, updateSettings } from "@/lib/localDb";
import { getCompressionDecisionRows, recordGateDecision } from "@/lib/db/repos/ledgerRepo.js";
import {
  COMPRESSION_SETTINGS_SLOT,
  gateConfig,
  normalizeComboCompression,
} from "./compressionRuntime.js";

export const GATED_ENGINES = ["rtk", "caveman", "dedup"];

function p50(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

export function aggregateCompressionRows(rows) {
  const perCombo = new Map(); // combo -> { baselineLat: [], engines: Map }
  for (const row of rows || []) {
    const combo = row.comboName || "(direct)";
    let entry = perCombo.get(combo);
    if (!entry) { entry = { baselineLat: [], engines: new Map() }; perCombo.set(combo, entry); }
    const comp = row.reason?.compression || null;
    // Baseline = requests that ran with NO compression config at all.
    // Judged engines = the ones the combo's config switched ON for the
    // request (reason.compression.configured) — including runs where
    // the transform changed nothing and saved zero.
    if (!comp && Number.isFinite(row.latencyMs)) entry.baselineLat.push(row.latencyMs);
    const configured = comp?.configured || null;
    const active = [];
    if (configured?.rtk) active.push("rtk");
    if (configured?.caveman && configured.caveman !== "off") active.push("caveman");
    if (configured?.dedup) active.push("dedup");
    for (const engine of active) {
      let agg = entry.engines.get(engine);
      if (!agg) { agg = { samples: 0, latencies: [], savingsPct: [], cacheHits: 0 }; entry.engines.set(engine, agg); }
      agg.samples++;
      if (Number.isFinite(row.latencyMs)) agg.latencies.push(row.latencyMs);
      if (comp && comp.tokensBefore > 0) agg.savingsPct.push(((comp.tokensBefore - comp.tokensAfter) / comp.tokensBefore) * 100);
      if (comp?.cacheHit) agg.cacheHits++;
    }
  }
  const out = [];
  for (const [combo, entry] of perCombo) {
    const baselineP50 = p50(entry.baselineLat);
    const engines = {};
    for (const [engine, agg] of entry.engines) {
      const engineP50 = p50(agg.latencies);
      engines[engine] = {
        samples: agg.samples,
        p50LatencyMs: engineP50,
        baselineP50LatencyMs: baselineP50,
        baselineSamples: entry.baselineLat.length,
        latencyDeltaPct: engineP50 != null && baselineP50 != null && baselineP50 > 0
          ? Math.round(((engineP50 - baselineP50) / baselineP50) * 1000) / 10
          : null,
        meanSavingPct: agg.savingsPct.length
          ? Math.round((agg.savingsPct.reduce((a, b) => a + b, 0) / agg.savingsPct.length) * 10) / 10
          : null,
      };
    }
    out.push({ combo, baselineSamples: entry.baselineLat.length, baselineP50LatencyMs: baselineP50, engines });
  }
  return out;
}

export async function computeCompressionStats({ windowDays = 7 } = {}) {
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const rows = await getCompressionDecisionRows(since, 5000);
  return { windowDays, since, combos: aggregateCompressionRows(rows) };
}

export function evaluateGate(stats, gate) {
  const verdicts = [];
  for (const comboStats of stats.combos) {
    for (const engine of GATED_ENGINES) {
      const e = comboStats.engines[engine];
      if (!e) continue;
      const reasons = [];
      if (e.samples < gate.minSamples) reasons.push(`samples ${e.samples} < minSamples ${gate.minSamples}`);
      if (e.latencyDeltaPct == null) reasons.push("no baseline to compare latency");
      if (!reasons.length) {
        if (e.latencyDeltaPct > gate.maxLatencyP50IncreasePct && (e.meanSavingPct ?? 0) < gate.minTokenSavingPct) {
          verdicts.push({ combo: comboStats.combo, engine, action: "disable", stats: e });
          continue;
        }
        reasons.push(`latencyDelta ${e.latencyDeltaPct}% / saving ${e.meanSavingPct}% within gate`);
      }
      verdicts.push({ combo: comboStats.combo, engine, action: "keep", stats: e, reasons });
    }
  }
  return verdicts;
}

export async function runCompressionGate() {
  const settings = await getSettings();
  const gate = gateConfig(settings);
  const stats = await computeCompressionStats({ windowDays: gate.windowDays });
  const verdicts = evaluateGate(stats, gate);
  const disabled = [];

  const toDisable = verdicts.filter((v) => v.action === "disable");
  if (toDisable.length) {
    const current = (await getSettings())?.[COMPRESSION_SETTINGS_SLOT] || {};
    const next = { ...current, combos: { ...(current.combos || {}) }, gateDisabled: [...(current.gateDisabled || [])] };
    for (const v of toDisable) {
      const comboCfg = normalizeComboCompression(next.combos[v.combo]);
      if (v.engine === "rtk") comboCfg.rtk = false;
      if (v.engine === "dedup") comboCfg.dedup = false;
      if (v.engine === "caveman") comboCfg.caveman = "off";
      next.combos[v.combo] = comboCfg;
      const record = {
        combo: v.combo,
        engine: v.engine,
        ts: new Date().toISOString(),
        samples: v.stats.samples,
        latencyDeltaPct: v.stats.latencyDeltaPct,
        meanSavingPct: v.stats.meanSavingPct,
        thresholds: { maxLatencyP50IncreasePct: gate.maxLatencyP50IncreasePct, minTokenSavingPct: gate.minTokenSavingPct },
      };
      next.gateDisabled.push(record);
      disabled.push(record);
    }
    // One settings mutation for the whole run: updateSettings writes the
    // Fase 1 config_audit_log row (table=settings, changed=[compression130]).
    await updateSettings({ [COMPRESSION_SETTINGS_SLOT]: next });
    for (const record of disabled) {
      await recordGateDecision(record);
    }
  }
  return { gate, evaluatedAt: new Date().toISOString(), verdicts, disabled };
}
