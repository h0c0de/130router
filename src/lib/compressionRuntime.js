// Compression & cache runtime (Fase 6, lapisan-130).
//
// Owns the parts that must touch the live request: per-combo config
// resolution (settings.compression130, DEFAULT EVERYTHING OFF), the
// pipeline application on the final translated body inside chatCore,
// the in-memory exact-match response cache, and the measurement note
// written onto the Fase 3 routing context (persisted into
// routingDecisions.reason.compression by ledgerRepo).
//
// Fail-open by construction: any error in this layer leaves the body
// exactly as the previous layers produced it.

import {
  collectTextSlots,
  estimateBodyTokens,
  rtkFilterText,
  condenseProse,
  dedupSlotTexts,
  compressionCacheKey,
  CAVEMAN_MODES,
} from "./compression130.js";
import { noteRoutingRequest } from "./routingContext.js";

export const COMPRESSION_SETTINGS_SLOT = "compression130";
export const GATE_DEFAULTS = { minSamples: 10, maxLatencyP50IncreasePct: 15, minTokenSavingPct: 20, windowDays: 7 };

// Normalize one combo's config. Anything unrecognized collapses to OFF —
// a malformed config must never silently enable a transform.
export function normalizeComboCompression(raw) {
  const cfg = { rtk: false, caveman: "off", dedup: false, cache: false, cacheTtlSec: 300 };
  if (!raw || typeof raw !== "object") return cfg;
  cfg.rtk = raw.rtk === true;
  cfg.dedup = raw.dedup === true;
  cfg.cache = raw.cache === true;
  if (CAVEMAN_MODES.includes(raw.caveman)) cfg.caveman = raw.caveman;
  if (Number.isFinite(raw.cacheTtlSec) && raw.cacheTtlSec > 0) cfg.cacheTtlSec = Math.min(86400, Math.floor(raw.cacheTtlSec));
  return cfg;
}

export function anyEngineOn(cfg) {
  return !!cfg && (cfg.rtk || cfg.dedup || cfg.cache || cfg.caveman !== "off");
}

// Resolve the config for one routed attempt. Compression is configured
// PER COMBO (plan item 20); a direct (non-combo) request has no config
// and is never transformed.
export function resolveCompressionConfig(settings, comboName) {
  if (!comboName) return null;
  const all = settings?.[COMPRESSION_SETTINGS_SLOT];
  const raw = all?.combos?.[comboName];
  if (!raw) return null;
  const cfg = normalizeComboCompression(raw);
  if (!anyEngineOn(cfg)) return null;
  return { comboName, ...cfg };
}

export function gateConfig(settings) {
  const raw = settings?.[COMPRESSION_SETTINGS_SLOT]?.gate || {};
  return {
    minSamples: Number.isFinite(raw.minSamples) && raw.minSamples >= 1 ? Math.floor(raw.minSamples) : GATE_DEFAULTS.minSamples,
    maxLatencyP50IncreasePct: Number.isFinite(raw.maxLatencyP50IncreasePct) ? raw.maxLatencyP50IncreasePct : GATE_DEFAULTS.maxLatencyP50IncreasePct,
    minTokenSavingPct: Number.isFinite(raw.minTokenSavingPct) ? raw.minTokenSavingPct : GATE_DEFAULTS.minTokenSavingPct,
    windowDays: Number.isFinite(raw.windowDays) && raw.windowDays > 0 ? raw.windowDays : GATE_DEFAULTS.windowDays,
  };
}

// ---------------------------------------------------------------------
// Exact-match response cache (in-memory, per process — same lifetime
// choice as the Fase 4 breaker/tier/affinity state). Entries hold the
// raw non-streaming JSON response text; replay fabricates an identical
// response in chatCore. TTL is per combo config; a stale entry is a
// miss and is dropped on sight.
// ---------------------------------------------------------------------

const CACHE_MAX_ENTRIES = 500;
const responseCache = new Map(); // key -> { bodyText, contentType, storedAt }

export function compressionCacheGet(key, ttlSec) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > ttlSec * 1000) {
    responseCache.delete(key);
    return null;
  }
  // refresh LRU position
  responseCache.delete(key);
  responseCache.set(key, entry);
  return entry;
}

export function compressionCacheSet(key, entry) {
  if (responseCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = responseCache.keys().next().value;
    if (oldest !== undefined) responseCache.delete(oldest);
  }
  responseCache.set(key, { ...entry, storedAt: Date.now() });
}

export function compressionCacheStats() {
  return { entries: responseCache.size, maxEntries: CACHE_MAX_ENTRIES };
}

// ---------------------------------------------------------------------
// The pipeline. Runs on the FINAL translated body (after translation
// and after the Fase 5 injection stack), in the locked order:
//   rtk → caveman → dedup → cache key/lookup
// Returns { cacheKey, cacheHit } — cacheHit is the stored entry or null.
// The measurement note is written to the routing context here so every
// downstream decision row carries it, hit or miss.
// ---------------------------------------------------------------------

export function applyCompressionPipeline(body, cfg, { provider, model, injections, isStreaming }) {
  const started = performance.now();
  const tokensBefore = estimateBodyTokens(body);
  const engines = [];
  const detail = {};
  try {
    const slots = collectTextSlots(body);

    if (cfg.rtk) {
      let hits = 0;
      const used = new Set();
      for (const slot of slots) {
        if (slot.kind !== "tool") continue;
        const res = rtkFilterText(slot.get());
        if (res) { slot.set(res.text); hits++; res.filters.forEach((f) => used.add(f)); }
      }
      if (hits > 0) { engines.push("rtk"); detail.rtk = { slots: hits, filters: [...used] }; }
    }

    if (cfg.caveman !== "off") {
      let hits = 0;
      for (const slot of slots) {
        if (slot.kind !== "user" && slot.kind !== "assistant") continue;
        const res = condenseProse(slot.get(), cfg.caveman);
        if (res) { slot.set(res.text); hits++; }
      }
      if (hits > 0) { engines.push("caveman"); detail.caveman = { mode: cfg.caveman, slots: hits }; }
    }

    if (cfg.dedup) {
      const replaced = dedupSlotTexts(slots);
      if (replaced > 0) { engines.push("dedup"); detail.dedup = { replaced }; }
    }
  } catch {
    // fail-open: a broken transform leaves the body untouched; the
    // measurement below still records that the pipeline ran.
  }

  const tokensAfter = estimateBodyTokens(body);
  let cacheKey = null;
  let cacheHit = null;
  if (cfg.cache) {
    cacheKey = compressionCacheKey({ comboName: cfg.comboName, provider, model, body, injections });
    // Streaming responses are never replayed (a stored JSON body cannot
    // stand in for an SSE stream) — lookup is non-streaming only.
    if (!isStreaming) cacheHit = compressionCacheGet(cacheKey, cfg.cacheTtlSec);
    if (cacheHit) engines.push("cache");
  }

  const processMs = Math.round((performance.now() - started) * 10) / 10;
  try {
    noteRoutingRequest({
      compression: {
        combo: cfg.comboName,
        // Engines the combo's config switched ON for this request —
        // the gate judges these, including runs where a transform
        // changed nothing (an engine that costs time and saves zero
        // is exactly the harmful case the gate exists to catch).
        configured: { rtk: cfg.rtk, caveman: cfg.caveman, dedup: cfg.dedup, cache: cfg.cache },
        engines,
        detail,
        tokensBefore,
        tokensAfter,
        tokensSaved: tokensBefore - tokensAfter,
        processMs,
        cacheHit: !!cacheHit,
        cacheKey: cacheKey ? cacheKey.slice(0, 16) : null,
      },
    });
  } catch { /* annotation only */ }
  return { cacheKey, cacheHit };
}
