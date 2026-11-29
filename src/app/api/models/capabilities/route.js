import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import {
  MODEL_CAPS_SETTINGS_SLOT,
  normalizeModelCapsConfig,
  refreshModelCapsFromSettings,
  applyCapsOverride,
} from "@/lib/modelCaps.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";

export const dynamic = "force-dynamic";

// Fase 7 (lapisan-130, item 23): per-model capability editor.
// Overrides live in settings.modelCaps130, keyed "provider/model";
// every mutation flows through updateSettings, so it lands in the
// Fase 1 config_audit_log. An override replaces only the fields it
// names (contextWindow, maxOutput, vision, pdf, audioInput, videoInput,
// tools, reasoning, search) and is published by GET /v1/models and used
// by the combo context-window computation. DEFAULT: no overrides at
// all = upstream capability tables, unchanged.

// GET /api/models/capabilities - current overrides + effective caps
export async function GET() {
  try {
    const settings = await getSettings();
    refreshModelCapsFromSettings(settings);
    const config = normalizeModelCapsConfig(settings[MODEL_CAPS_SETTINGS_SLOT]);
    const effective = {};
    for (const [key, override] of Object.entries(config.models)) {
      const idx = key.indexOf("/");
      const provider = idx > 0 ? key.slice(0, idx) : null;
      const model = idx > 0 ? key.slice(idx + 1) : key;
      let base = null;
      try {
        base = getCapabilitiesForModel(provider, model);
      } catch { /* unknown model — override still reported */ }
      effective[key] = { override, effective: applyCapsOverride(base, provider, model) };
    }
    return NextResponse.json({ config, effective });
  } catch (error) {
    console.log("Error reading model capability overrides:", error);
    return NextResponse.json({ error: "Failed to read model capability overrides" }, { status: 500 });
  }
}

// PUT /api/models/capabilities - replace the override map (validated;
// unusable entries are dropped, an empty map clears all overrides).
export async function PUT(request) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "JSON body required" }, { status: 400 });
    }
    const next = normalizeModelCapsConfig(body);
    await updateSettings({ [MODEL_CAPS_SETTINGS_SLOT]: next });
    refreshModelCapsFromSettings(await getSettings());
    return NextResponse.json({ config: next });
  } catch (error) {
    console.log("Error updating model capability overrides:", error);
    return NextResponse.json({ error: "Failed to update model capability overrides" }, { status: 500 });
  }
}
