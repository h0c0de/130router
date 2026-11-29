import { describe, it, expect } from "vitest";
import { classifyFailure } from "../../src/lib/failureClass.js";
import { breakerStateOf, breakerGate, breakerFailurePatch, breakerSuccessPatch, BREAKER_DEFAULTS } from "../../src/lib/circuitBreaker.js";
import { effectiveTier, tierFailurePatch, tierSuccessPatch, TIER_DEFAULTS } from "../../src/lib/healthTier.js";
import { extractClientSessionId, affinityKey, getAffinityPin, setAffinityPin, clearAffinityPin } from "../../src/lib/sessionAffinity.js";
import { normalizeContextWindow } from "../../src/lib/comboContext.js";
import { boundedReorder } from "../../src/lib/adaptiveCombos.js";
import { classifyProbeError, routableProofState } from "../../src/lib/probeEvidence.js";

describe("failure classification (Fase 4)", () => {
  it("maps statuses to classes", () => {
    expect(classifyFailure({ status: 401 }).class).toBe("auth");
    expect(classifyFailure({ status: 402 }).class).toBe("quota");
    expect(classifyFailure({ status: 404 }).class).toBe("model-missing");
    expect(classifyFailure({ status: 429 }).class).toBe("rate-limit");
    expect(classifyFailure({ status: 500 }).class).toBe("transient");
    expect(classifyFailure({ status: 400 }).class).toBe("client");
    expect(classifyFailure({ status: null, errorText: "fetch failed" }).class).toBe("network");
  });
  it("distinguishes quota-shaped 429 and geo 403", () => {
    expect(classifyFailure({ status: 429, errorText: "free-models-per-day quota exhausted" }).class).toBe("quota");
    expect(classifyFailure({ status: 403, errorText: "not available in your region" }).class).toBe("ip-block");
    expect(classifyFailure({ status: 403, errorText: "invalid api key" }).class).toBe("auth");
  });
  it("client errors neither fail over nor count; untestable is its own class", () => {
    const c = classifyFailure({ status: 400, errorText: "context length exceeded" });
    expect(c.fallback).toBe(false);
    expect(c.counts).toBe(false);
    expect(classifyFailure({ status: null, errorText: "Provider test not supported" }).class).toBe("untestable");
  });
});

describe("circuit breaker (Fase 4)", () => {
  const cfg = BREAKER_DEFAULTS;
  it("opens at the threshold and half-opens after cooldown", () => {
    let conn = { id: "c1" };
    for (let i = 0; i < cfg.threshold; i++) conn = { ...conn, ...breakerFailurePatch(conn, 1000, cfg) };
    expect(breakerStateOf(conn, 1000, cfg).state).toBe("open");
    expect(breakerGate(conn, 1000, cfg)).toBe("skip");
    expect(breakerGate(conn, 1000 + cfg.cooldownMs, cfg)).toBe("half-open");
  });
  it("success resets; quarantine after 3 opens in 24h", () => {
    const conn = { id: "c2", breakerFailures: 5, breakerState: "open", breakerOpenedAt: new Date(0).toISOString(), breakerOpenCount: 3, breakerLastOpenedAt: new Date(0).toISOString() };
    expect(breakerStateOf(conn, 1000).quarantined).toBe(true);
    const reset = { ...conn, ...breakerSuccessPatch() };
    expect(reset.breakerFailures).toBe(0);
    expect(reset.breakerState).toBe("closed");
  });
});

describe("health tiers (Fase 4)", () => {
  it("clean -> suspect -> cooldown, suspect heals after ±1h", () => {
    let conn = { id: "t1" };
    conn = { ...conn, ...tierFailurePatch(conn, 0, TIER_DEFAULTS) };
    expect(effectiveTier(conn, 0, TIER_DEFAULTS)).toBe("suspect");
    expect(effectiveTier(conn, TIER_DEFAULTS.suspectHealMs + 1, TIER_DEFAULTS)).toBe("clean");
    conn = { ...conn, ...tierFailurePatch(conn, 0, TIER_DEFAULTS) };
    expect(effectiveTier(conn, 0, TIER_DEFAULTS)).toBe("cooldown");
    expect(tierSuccessPatch().healthTier).toBe("clean");
  });
});

describe("session affinity (Fase 4)", () => {
  it("extracts client-declared session ids only", () => {
    expect(extractClientSessionId({ "x-session-id": "s-1" }, {})).toBe("s-1");
    expect(extractClientSessionId({}, { session_id: "s-2" })).toBe("s-2");
    expect(extractClientSessionId({}, {})).toBe(null);
  });
  it("pins, reads and clears", () => {
    const key = affinityKey("k1", "p/m", "sess");
    setAffinityPin(key, "conn-9", 1000);
    expect(getAffinityPin(key, 2000)).toBe("conn-9");
    clearAffinityPin(key);
    expect(getAffinityPin(key, 2000)).toBe(null);
    expect(affinityKey("k1", "p/m", null)).toBe(null);
  });
});

describe("combo context + adaptive reorder (Fase 4)", () => {
  it("normalizes modes; defaults to min", () => {
    expect(normalizeContextWindow({}).contextWindowMode).toBe("min");
    expect(normalizeContextWindow({ contextWindowMode: "custom", contextWindowCustom: 50000 }).contextWindowCustom).toBe(50000);
    expect(normalizeContextWindow({ contextWindowMode: "bogus" }).contextWindowMode).toBe("min");
  });
  it("bounded reorder moves each member at most one position", () => {
    const rank = new Map([["d", 0], ["c", 1], ["b", 2], ["a", 3]]);
    const out = boundedReorder(["a", "b", "c", "d"], rank);
    for (let i = 0; i < out.length; i++) {
      expect(Math.abs(out.indexOf(["a", "b", "c", "d"][i]) - i)).toBeLessThanOrEqual(1);
    }
  });
});

describe("probe evidence: untestable never fails a connection (Fase 4)", () => {
  it("classifies the GLM tester limitation and does not gate on it", () => {
    expect(classifyProbeError(null, "Provider test not supported")).toBe("untestable");
    const conn = { lastProbeAt: new Date().toISOString(), lastProbeOk: false, lastProbeErrorClass: "untestable" };
    expect(routableProofState(conn)).toBe("unknown");
  });
});
