// Per-model capability overrides (Fase 7, lapisan-130, plan item 23).
//
// The upstream capability tables (open-sse/providers/capabilities.js)
// are code: changing a model's context window used to mean a redeploy.
// This module is the operator's override layer on top of them — stored
// in settings.modelCaps130 (mutations flow through updateSettings, so
// every change lands in the Fase 1 config_audit_log), held in a
// per-process snapshot for the synchronous consumers (combo context
// windows, /v1/models, the chat hot path), and applied field-by-field:
// an override only replaces the fields it names.
//
// Keys are "provider/model" strings (provider id, not UI alias — the
// same keying combo seats resolve to). A key without a slash matches a
// bare model id for any provider.
//
// Pure module: no DB imports. The runtime half is only the snapshot
// setter/getter below; refreshModelCapsFromSettings() is called by the
// layers that already loaded settings (chat handler, /v1/models, the
// capabilities API route).

export const MODEL_CAPS_SETTINGS_SLOT = "modelCaps130";

const BOOL_FIELDS = ["vision", "pdf", "audioInput", "videoInput", "tools", "reasoning", "search"];
const INT_FIELDS = ["contextWindow", "maxOutput"];

// Validate one override object; returns null when nothing usable is in
// it (an empty override must not shadow the upstream table).
export function normalizeCapsOverride(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  for (const f of INT_FIELDS) {
    const v = raw[f];
    if (Number.isFinite(v) && v > 0) out[f] = Math.floor(v);
  }
  for (const f of BOOL_FIELDS) {
    if (typeof raw[f] === "boolean") out[f] = raw[f];
  }
  return Object.keys(out).length ? out : null;
}

export function normalizeModelCapsConfig(raw) {
  const models = {};
  const src = raw?.models && typeof raw.models === "object" ? raw.models : {};
  for (const [key, val] of Object.entries(src)) {
    if (typeof key !== "string" || !key.trim()) continue;
    const ov = normalizeCapsOverride(val);
    if (ov) models[key.trim()] = ov;
  }
  return { models };
}

// ---------------------------------------------------------------------
// Per-process snapshot (same lifetime choice as Fase 4/6 state).
// ---------------------------------------------------------------------

let snapshot = { models: {} };

export function setModelCapsSnapshot(config) {
  snapshot = normalizeModelCapsConfig(config);
  return snapshot;
}

export function getModelCapsSnapshot() {
  return snapshot;
}

export function refreshModelCapsFromSettings(settings) {
  return setModelCapsSnapshot(settings?.[MODEL_CAPS_SETTINGS_SLOT]);
}

export function capsKey(provider, model) {
  if (!model) return null;
  return provider ? `${provider}/${model}` : model;
}

export function getCapsOverride(provider, model) {
  const key = capsKey(provider, model);
  if (key && snapshot.models[key]) return snapshot.models[key];
  // Bare-model key matches any provider.
  if (provider && model && snapshot.models[model]) return snapshot.models[model];
  return null;
}

// Merge an override over a resolved capabilities object. Returns the
// original object untouched when no override applies.
export function applyCapsOverride(caps, provider, model) {
  const ov = getCapsOverride(provider, model);
  if (!ov) return caps;
  return { ...(caps || {}), ...ov };
}

export function capsOverrideContextWindow(provider, model) {
  const ov = getCapsOverride(provider, model);
  return Number.isFinite(ov?.contextWindow) ? ov.contextWindow : null;
}
