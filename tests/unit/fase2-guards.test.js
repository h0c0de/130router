import { describe, it, expect } from "vitest";
import {
  validateCustomHeaders,
  sanitizeCustomHeaders,
  isBlockedCustomHeaderName,
} from "../../open-sse/utils/customHeaders.js";
import {
  classifyProbeError,
  routableProofState,
  probeEvidenceFromConnection,
} from "../../src/lib/probeEvidence.js";
import {
  normalizeConnectionNameKey,
  validatePrefixOrThrow,
} from "../../src/lib/db/connectionGuards.js";

describe("custom headers (Fase 2)", () => {
  it("accepts and normalizes a valid header set", () => {
    expect(validateCustomHeaders({ " X-130-Probe ": " fase2 " })).toEqual({ "X-130-Probe": "fase2" });
    expect(validateCustomHeaders(null)).toBeNull();
    expect(validateCustomHeaders({})).toEqual({});
  });

  it("rejects blocked auth/framing names", () => {
    expect(() => validateCustomHeaders({ Authorization: "Bearer x" })).toThrowError(/reserved/);
    expect(() => validateCustomHeaders({ "Content-Type": "text/plain" })).toThrowError(/reserved/);
    expect(isBlockedCustomHeaderName("X-Api-Key")).toBe(true);
  });

  it("rejects invalid names, control-char values, duplicates and oversize sets", () => {
    expect(() => validateCustomHeaders({ "bad name": "x" })).toThrowError(/Invalid custom header name/);
    expect(() => validateCustomHeaders({ "X-Test": "a\r\nInjected: 1" })).toThrowError(/invalid value/);
    expect(() => validateCustomHeaders({ "X-A": "1", "x-a": "2" })).toThrowError(/Duplicate/);
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`X-H${i}`, "v"]));
    expect(() => validateCustomHeaders(many)).toThrowError(/limit is 32/);
  });

  it("sanitize drops blocked/invalid entries instead of throwing", () => {
    expect(sanitizeCustomHeaders({ Authorization: "Bearer x", "X-Ok": "1", "bad name": "2" }))
      .toEqual({ "X-Ok": "1" });
    expect(sanitizeCustomHeaders({ Authorization: "Bearer x" })).toBeNull();
    expect(sanitizeCustomHeaders(null)).toBeNull();
  });
});

describe("probe evidence (Fase 2)", () => {
  it("classifies failures into short buckets", () => {
    expect(classifyProbeError(401, null)).toBe("auth");
    expect(classifyProbeError(403, null)).toBe("auth");
    expect(classifyProbeError(429, null)).toBe("quota");
    expect(classifyProbeError(402, null)).toBe("quota");
    expect(classifyProbeError(404, null)).toBe("model");
    expect(classifyProbeError(503, null)).toBe("upstream");
    expect(classifyProbeError(null, "Invalid API key or base URL")).toBe("auth");
    expect(classifyProbeError(null, "API returned 429")).toBe("quota");
    expect(classifyProbeError(null, "fetch failed: ENOTFOUND example")).toBe("network");
    expect(classifyProbeError(null, "something odd")).toBe("unknown");
  });

  it("derives proven/failed/unknown from freshness", () => {
    const now = Date.now();
    const fresh = new Date(now - 60_000).toISOString();
    const stale = new Date(now - 25 * 3600_000).toISOString();
    expect(routableProofState({ lastProbeAt: fresh, lastProbeOk: true }, now)).toBe("proven");
    expect(routableProofState({ lastProbeAt: fresh, lastProbeOk: false }, now)).toBe("failed");
    expect(routableProofState({ lastProbeAt: stale, lastProbeOk: true }, now)).toBe("unknown");
    expect(routableProofState({}, now)).toBe("unknown");
    expect(routableProofState({ testStatus: "active" }, now)).toBe("unknown"); // flag alone is not proof
    expect(probeEvidenceFromConnection({ lastProbeAt: fresh, lastProbeOk: true })?.ok).toBe(true);
    expect(probeEvidenceFromConnection({})).toBeNull();
  });
});

describe("identity guards (Fase 2)", () => {
  it("normalizes connection names for comparison", () => {
    expect(normalizeConnectionNameKey("  Kag   Key ")).toBe("kag key");
    expect(normalizeConnectionNameKey("")).toBeNull();
    expect(normalizeConnectionNameKey(null)).toBeNull();
  });

  it("validates prefix format", () => {
    expect(validatePrefixOrThrow("kagi")).toBe("kagi");
    expect(validatePrefixOrThrow("qw-en")).toBe("qw-en");
    expect(() => validatePrefixOrThrow("bad prefix")).toThrowError(/Invalid provider prefix/);
    expect(() => validatePrefixOrThrow("/lead")).toThrowError(/Invalid provider prefix/);
    expect(() => validatePrefixOrThrow("")).toThrowError(/Invalid provider prefix/);
  });
});
