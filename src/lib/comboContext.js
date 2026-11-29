// Combo context window (Fase 4, lapisan-130).
//
// A combo's usable context window is a property of its members, and
// clients used to have to guess it. Each combo now DECLARES a mode:
//   "min"    effective = smallest member window (default, safe: a
//            request that fits the combo fits every member)
//   "max"    effective = largest member window
//   "custom" effective = the operator's explicit number
// The mode + custom value are stored on the combo; the effective value
// is computed against the live capability tables
// (open-sse/providers/capabilities.js — the same source the capacity
// adapter uses) and exposed by the combos API. Members whose context
// is unknown report null and are excluded from min/max (never guessed).

import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { capsOverrideContextWindow } from "./modelCaps.js";

export const CONTEXT_WINDOW_MODES = ["min", "max", "custom"];

export function normalizeContextWindow(data = {}) {
  const mode = CONTEXT_WINDOW_MODES.includes(data.contextWindowMode) ? data.contextWindowMode : "min";
  const customRaw = data.contextWindowCustom;
  const custom = Number.isFinite(customRaw) && customRaw > 0 ? Math.floor(customRaw) : null;
  return { contextWindowMode: mode, contextWindowCustom: mode === "custom" ? custom : custom };
}

export function memberContextLength(member) {
  if (typeof member !== "string" || !member.includes("/")) return null;
  const idx = member.indexOf("/");
  const provider = member.slice(0, idx);
  const model = member.slice(idx + 1);
  // Fase 7 (23): an operator capability override wins over the table.
  const override = capsOverrideContextWindow(provider, model);
  if (Number.isFinite(override)) return override;
  try {
    const caps = getCapabilitiesForModel(provider, model);
    const cw = caps?.contextWindow;
    return Number.isFinite(cw) && cw > 0 ? cw : null;
  } catch {
    return null;
  }
}

export function comboContextWindow(combo) {
  const mode = CONTEXT_WINDOW_MODES.includes(combo?.contextWindowMode) ? combo.contextWindowMode : "min";
  const custom = Number.isFinite(combo?.contextWindowCustom) && combo.contextWindowCustom > 0 ? combo.contextWindowCustom : null;
  const members = (combo?.models || []).map((m) => ({ model: m, contextWindow: memberContextLength(m) }));
  const known = members.map((m) => m.contextWindow).filter((v) => Number.isFinite(v));
  let effective = null;
  if (mode === "custom") effective = custom;
  else if (known.length && mode === "min") effective = Math.min(...known);
  else if (known.length && mode === "max") effective = Math.max(...known);
  return { mode, custom, effective, members };
}
