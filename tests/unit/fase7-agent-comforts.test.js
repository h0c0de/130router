import { describe, it, expect } from "vitest";
import {
  estimateHistoryTokens,
  trimHistoryToBudget,
  analyzeToolPairing,
} from "../../src/lib/historyCapacity.js";
import {
  normalizeCapsOverride,
  normalizeModelCapsConfig,
  setModelCapsSnapshot,
  applyCapsOverride,
  capsOverrideContextWindow,
} from "../../src/lib/modelCaps.js";
import { bodyHasImages, stripImagesToText } from "../../src/lib/visionRouting.js";

const filler = "x".repeat(400);

function pairedHistory(pairs) {
  const msgs = [{ role: "system", content: "SYS" }];
  for (let i = 0; i < pairs; i++) {
    msgs.push({ role: "user", content: `q${i} ${filler}` });
    msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "run", arguments: "{}" } }] });
    msgs.push({ role: "tool", tool_call_id: `call_${i}`, content: `result ${i} ${filler}` });
  }
  msgs.push({ role: "user", content: "FINAL" });
  return msgs;
}

describe("history capacity adapter (Fase 7, item 21)", () => {
  it("trims whole tool-call units and never orphans a tool output", () => {
    const msgs = pairedHistory(6);
    const res = trimHistoryToBudget(msgs, Math.floor(estimateHistoryTokens(msgs) / 2));
    expect(res.trimmed).toBe(true);
    expect(res.after).toBeLessThanOrEqual(Math.floor(estimateHistoryTokens(msgs) / 2));
    const pairing = analyzeToolPairing(res.entries);
    expect(pairing.orphanResults).toEqual([]);
    expect(pairing.danglingCalls).toEqual([]);
    expect(res.entries[0].content).toBe("SYS");
    expect(res.entries[res.entries.length - 1].content).toBe("FINAL");
  });

  it("leaves an under-budget history untouched (same reference)", () => {
    const msgs = pairedHistory(1);
    expect(trimHistoryToBudget(msgs, 100000).entries).toBe(msgs);
  });
});

describe("capability overrides (Fase 7, item 23)", () => {
  it("normalizes and applies field-by-field", () => {
    expect(normalizeCapsOverride({ contextWindow: -1 })).toBeNull();
    setModelCapsSnapshot({ models: { "prov/model-x": { contextWindow: 4242, vision: true } } });
    expect(capsOverrideContextWindow("prov", "model-x")).toBe(4242);
    const merged = applyCapsOverride({ contextWindow: 100, vision: false, tools: true }, "prov", "model-x");
    expect(merged).toEqual({ contextWindow: 4242, vision: true, tools: true });
    setModelCapsSnapshot({ models: {} });
  });

  it("drops unusable config entries", () => {
    expect(normalizeModelCapsConfig({ models: { "a/b": { nope: 1 } } }).models).toEqual({});
  });
});

describe("vision routing helpers (Fase 7, item 22)", () => {
  it("detects and strips image parts to text markers", () => {
    const body = { messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] }] };
    expect(bodyHasImages(body)).toBe(true);
    const { body: stripped, replaced } = stripImagesToText(body);
    expect(replaced).toBe(1);
    expect(JSON.stringify(stripped)).toContain("image omitted");
    expect(JSON.stringify(body)).toContain("image_url"); // original untouched
  });
});
