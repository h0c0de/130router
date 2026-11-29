import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import {
  COMPRESSION_SETTINGS_SLOT,
  normalizeComboCompression,
  gateConfig,
  compressionCacheStats,
} from "@/lib/compressionRuntime.js";
import { computeCompressionStats } from "@/lib/compressionGate.js";

export const dynamic = "force-dynamic";

// Fase 6 (lapisan-130): per-combo compression & cache configuration.
// Stored under settings.compression130 — every mutation flows through
// updateSettings, so it lands in the Fase 1 config_audit_log.
// Shape: { combos: { <comboName>: { rtk, caveman, dedup, cache,
// cacheTtlSec } }, gate: { minSamples, maxLatencyP50IncreasePct,
// minTokenSavingPct, windowDays }, gateDisabled: [ ... ] }
// DEFAULT: no settings at all = every engine OFF for every combo.

// GET /api/compression - current config + measured stats + cache size
export async function GET() {
  try {
    const settings = await getSettings();
    const config = settings[COMPRESSION_SETTINGS_SLOT] || { combos: {}, gateDisabled: [] };
    const stats = await computeCompressionStats({ windowDays: gateConfig(settings).windowDays });
    return NextResponse.json({ config, gate: gateConfig(settings), stats, cache: compressionCacheStats() });
  } catch (error) {
    console.log("Error reading compression config:", error);
    return NextResponse.json({ error: "Failed to read compression config" }, { status: 500 });
  }
}

// PUT /api/compression - replace the compression config (validated;
// unknown fields and malformed combo entries collapse to OFF).
export async function PUT(request) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "JSON body required" }, { status: 400 });
    }
    const combos = {};
    if (body.combos && typeof body.combos === "object") {
      for (const [name, raw] of Object.entries(body.combos)) {
        combos[name] = normalizeComboCompression(raw);
      }
    }
    const current = (await getSettings())[COMPRESSION_SETTINGS_SLOT] || {};
    const next = {
      combos,
      gate: body.gate && typeof body.gate === "object" ? body.gate : (current.gate || {}),
      gateDisabled: Array.isArray(current.gateDisabled) ? current.gateDisabled : [],
    };
    await updateSettings({ [COMPRESSION_SETTINGS_SLOT]: next });
    return NextResponse.json({ config: next });
  } catch (error) {
    console.log("Error updating compression config:", error);
    return NextResponse.json({ error: "Failed to update compression config" }, { status: 500 });
  }
}
