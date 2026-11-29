import { describe, it, expect } from "vitest";
import {
  estimateTokens,
  estimateBodyTokens,
  collectTextSlots,
  rtkFilterText,
  condenseProse,
  dedupSlotTexts,
  compressionCacheKey,
} from "../../src/lib/compression130.js";
import { aggregateCompressionRows, evaluateGate } from "../../src/lib/compressionGate.js";

const bigToolOutput = [
  "$ npm test",
  ...Array.from({ length: 30 }, (_, i) => `✓ test case number ${i} passes`),
  "✗ test case broken fails",
  "Tests: 1 failed, 30 passed",
].join("\n") + "\n" + "x".repeat(500);

describe("estimator (Fase 6)", () => {
  it("is ceil(chars/4) and consistent", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });
});

describe("rtk filters (Fase 6)", () => {
  it("collapses passing-test runs and keeps failures", () => {
    const res = rtkFilterText(bigToolOutput);
    expect(res).not.toBeNull();
    expect(res.text).toContain("✗ test case broken fails");
    expect(res.text).toContain("[rtk130]");
    expect(res.text.length).toBeLessThan(bigToolOutput.length);
  });

  it("minifies pretty JSON losslessly", () => {
    const pretty = JSON.stringify({ a: [1, 2, 3], b: { c: "x".repeat(300) } }, null, 2) + "\n" + " ".repeat(450);
    const res = rtkFilterText(pretty);
    expect(res).not.toBeNull();
    expect(res.filters).toContain("json-minify");
    expect(JSON.parse(res.text)).toEqual(JSON.parse(pretty));
  });

  it("leaves short text alone", () => {
    expect(rtkFilterText("short output")).toBeNull();
  });
});

describe("caveman (Fase 6)", () => {
  it("lite changes whitespace only — words are identical", () => {
    const src = "Jangan  hapus   baris ini.\n\n\nNomor 0821 tetap sama, tidak berubah!";
    const res = condenseProse(src, "lite");
    expect(res).not.toBeNull();
    expect(res.text.replace(/\s+/g, " ")).toBe(src.replace(/\s+/g, " "));
    expect(res.text).toContain("tidak berubah");
    expect(res.text).toContain("0821");
  });

  it("standard removes filler phrases", () => {
    const res = condenseProse("Please note that in order to win you basically just run very fast.", "standard");
    expect(res).not.toBeNull();
    expect(res.text.toLowerCase()).not.toContain("please note");
    expect(res.text.toLowerCase()).not.toContain("in order to");
  });

  it("rejects unknown modes", () => {
    expect(condenseProse("some prose here", "extreme")).toBeNull();
  });
});

describe("dedup (Fase 6)", () => {
  it("replaces the second verbatim block with a pointer, keeps the first", () => {
    const block = "B".repeat(300);
    const body = { messages: [
      { role: "user", content: block },
      { role: "user", content: block },
      { role: "system", content: block },
    ]};
    const slots = collectTextSlots(body);
    const replaced = dedupSlotTexts(slots);
    expect(replaced).toBe(1);
    expect(body.messages[0].content).toBe(block);
    expect(body.messages[1].content).toContain("[dedup130]");
    expect(body.messages[2].content).toBe(block); // system never touched
  });
});

describe("cache key (Fase 6)", () => {
  const base = { comboName: "cb", provider: "p", model: "m", body: { messages: [{ role: "user", content: "halo" }] }, injections: [{ id: "r1", version: 1 }] };
  it("is stable for identical material", () => {
    expect(compressionCacheKey(base)).toBe(compressionCacheKey(base));
  });
  it("changes when an injection version bumps", () => {
    const bumped = { ...base, injections: [{ id: "r1", version: 2 }] };
    expect(compressionCacheKey(bumped)).not.toBe(compressionCacheKey(base));
  });
  it("changes when the body changes", () => {
    const other = { ...base, body: { messages: [{ role: "user", content: "beda" }] } };
    expect(compressionCacheKey(other)).not.toBe(compressionCacheKey(base));
  });
});

describe("gate aggregation (Fase 6)", () => {
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push({ comboName: "cb", latencyMs: 100, reason: { compression: { configured: { rtk: true, caveman: "off", dedup: false, cache: false }, engines: [], tokensBefore: 1000, tokensAfter: 990 } } });
  for (let i = 0; i < 5; i++) rows.push({ comboName: "cb", latencyMs: 50, reason: {} });
  it("computes p50 delta and mean saving", () => {
    const stats = aggregateCompressionRows(rows);
    const cb = stats.find((s) => s.combo === "cb");
    expect(cb.engines.rtk.samples).toBe(10);
    expect(cb.engines.rtk.latencyDeltaPct).toBe(100);
    expect(cb.engines.rtk.meanSavingPct).toBe(1);
  });
  it("trips only when latency is up AND saving is low AND samples suffice", () => {
    const stats = { combos: aggregateCompressionRows(rows) };
    const gate = { minSamples: 10, maxLatencyP50IncreasePct: 15, minTokenSavingPct: 20 };
    const verdicts = evaluateGate(stats, gate);
    expect(verdicts.find((v) => v.engine === "rtk").action).toBe("disable");
  });
});
