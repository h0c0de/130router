import { describe, it, expect } from "vitest";
import {
  validateKeyLimitsInput,
  keyLimitsFromRow,
  hasAnyLimit,
  computeRetryAfterSec,
  KEY_LIMITS_UNLIMITED,
} from "../../src/shared/utils/keyLimits.js";
import { buildRoutingReason } from "../../src/lib/routingContext.js";

describe("key limits validation (Fase 3)", () => {
  it("accepts nulls and non-negative integers, keeps only known fields", () => {
    const checked = validateKeyLimitsInput({ limitRpm: 60, tokenBudget24h: null, bogus: 1 });
    expect(checked.ok).toBe(true);
    expect(checked.value).toEqual({ limitRpm: 60, tokenBudget24h: null });
  });

  it("rejects negatives, fractions, strings and non-objects", () => {
    expect(validateKeyLimitsInput({ limitRpm: -1 }).ok).toBe(false);
    expect(validateKeyLimitsInput({ limitTpm: 1.5 }).ok).toBe(false);
    expect(validateKeyLimitsInput({ limitRph: "10" }).ok).toBe(false);
    expect(validateKeyLimitsInput(null).ok).toBe(false);
    expect(validateKeyLimitsInput([1]).ok).toBe(false);
  });

  it("treats missing row as unlimited (inherited behaviour)", () => {
    const limits = keyLimitsFromRow(null);
    expect(limits).toEqual({ ...KEY_LIMITS_UNLIMITED, budgetResetAt: null });
    expect(hasAnyLimit(limits)).toBe(false);
    expect(hasAnyLimit(keyLimitsFromRow({ limitRpm: 5 }))).toBe(true);
  });

  it("computes Retry-After from the oldest entry of a rolling window", () => {
    const now = 1_700_000_000_000;
    // oldest entry 10s into a 60s window -> 50s until it leaves
    expect(computeRetryAfterSec(now - 10_000, 60_000, now)).toBe(50);
    // empty window -> fallback
    expect(computeRetryAfterSec(null, 60_000, now, 7)).toBe(7);
    // never below 1
    expect(computeRetryAfterSec(now - 120_000, 60_000, now)).toBe(1);
  });
});

describe("routing reason builder (Fase 3)", () => {
  const base = {
    attempts: [], skipped: [], comboName: null, strategy: null, affinityModel: null,
  };

  it("labels a clean combo pick with its strategy", () => {
    const r = buildRoutingReason({ ...base, comboName: "grok-best", strategy: "round-robin" }, "ok");
    expect(r.type).toBe("combo-round-robin");
  });

  it("labels failover when an attempt failed before the outcome", () => {
    const r = buildRoutingReason({
      ...base,
      comboName: "agent-default", strategy: "fallback",
      attempts: [{ target: "a/b", outcome: "error", status: 429 }, { target: "c/d", outcome: "success" }],
    }, "ok");
    expect(r.type).toBe("failover");
    expect(r.attempts).toHaveLength(2);
  });

  it("labels affinity when a sticky model was kept without failures", () => {
    const r = buildRoutingReason({ ...base, comboName: "x", strategy: "smart", affinityModel: "p/m" }, "ok");
    expect(r.type).toBe("affinity");
    expect(r.affinityModel).toBe("p/m");
  });

  it("handles a missing context (non-chat handlers)", () => {
    expect(buildRoutingReason(null, "ok").type).toBe("direct");
  });
});
