import { describe, it, expect } from "vitest";
import {
  composeInjectionStack,
  applyPromptStack,
  injectionIdentities,
  MAX_INJECTION_LAYERS,
} from "../../src/lib/promptInjection.js";
import { validatePromptInjectionInput } from "../../src/shared/utils/promptInjections.js";

const rule = (over = {}) => ({
  id: "r1",
  name: "rule",
  targetType: "global",
  targetId: null,
  mode: "prepend",
  content: "TEXT",
  version: 1,
  isActive: true,
  ...over,
});

describe("injection stack composition (Fase 5)", () => {
  it("orders global → apiKey → model → combo and caps at 3 layers", () => {
    const rules = [
      rule({ id: "c", targetType: "combo", targetId: "cb", content: "C" }),
      rule({ id: "m", targetType: "model", targetId: "p/m", content: "M" }),
      rule({ id: "k", targetType: "apiKey", targetId: "key1", content: "K" }),
      rule({ id: "g", targetType: "global", content: "G" }),
    ];
    const stack = composeInjectionStack(rules, {
      apiKeyId: "key1",
      comboName: "cb",
      modelStr: "p/m",
      provider: "p",
      model: "m",
    });
    expect(stack).toHaveLength(MAX_INJECTION_LAYERS);
    expect(stack.map((r) => r.id)).toEqual(["g", "k", "m"]);
  });

  it("matches model rules by provider/model and by bare model name", () => {
    const byFull = composeInjectionStack(
      [rule({ targetType: "model", targetId: "prov/model-x" })],
      { provider: "prov", model: "model-x", modelStr: "alias" }
    );
    expect(byFull).toHaveLength(1);
    const byBare = composeInjectionStack(
      [rule({ targetType: "model", targetId: "model-x" })],
      { provider: "prov", model: "model-x", modelStr: "alias" }
    );
    expect(byBare).toHaveLength(1);
    const noMatch = composeInjectionStack(
      [rule({ targetType: "model", targetId: "other/model" })],
      { provider: "prov", model: "model-x", modelStr: "alias" }
    );
    expect(noMatch).toHaveLength(0);
  });

  it("skips inactive, empty, and malformed rules (fail-open)", () => {
    const rules = [
      rule({ id: "off", isActive: false }),
      rule({ id: "blank", content: "   " }),
      rule({ id: "badmode", mode: "sideways" }),
      rule({ id: "ok", content: "FINE" }),
    ];
    const stack = composeInjectionStack(rules, {});
    expect(stack.map((r) => r.id)).toEqual(["ok"]);
  });

  it("identities carry id + version, never content", () => {
    const ids = injectionIdentities([
      rule({ id: "x", version: 7, content: "SECRET-TEXT" }),
    ]);
    expect(ids).toEqual([{ id: "x", name: "rule", version: 7, targetType: "global" }]);
    expect(JSON.stringify(ids)).not.toContain("SECRET-TEXT");
  });
});

describe("injection application (format-aware)", () => {
  const stack = [
    rule({ id: "g", content: "G-TEXT" }),
    rule({ id: "k", targetType: "apiKey", content: "K-TEXT" }),
    rule({ id: "m", targetType: "model", mode: "append", content: "M-TEXT" }),
  ];

  it("openai chat: prepend stack before, append stack after the client system", () => {
    const body = {
      messages: [
        { role: "system", content: "ORIG" },
        { role: "user", content: "hi" },
      ],
    };
    expect(applyPromptStack(body, "openai", stack)).toBe(3);
    expect(body.messages[0].content).toBe("G-TEXT\n\nK-TEXT\n\nORIG\n\nM-TEXT");
  });

  it("is idempotent: a second application changes nothing", () => {
    const body = { messages: [{ role: "system", content: "ORIG" }] };
    applyPromptStack(body, "openai", stack);
    const once = body.messages[0].content;
    expect(applyPromptStack(body, "openai", stack)).toBe(0);
    expect(body.messages[0].content).toBe(once);
    expect(once.split("G-TEXT")).toHaveLength(2); // exactly one occurrence
  });

  it("creates a system message when the chat has none", () => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    expect(applyPromptStack(body, "openai", stack)).toBe(3);
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toBe("G-TEXT\n\nK-TEXT\n\nM-TEXT");
  });

  it("claude: string system and block system", () => {
    const s = { system: "ORIG", messages: [] };
    applyPromptStack(s, "claude", stack);
    expect(s.system).toBe("G-TEXT\n\nK-TEXT\n\nORIG\n\nM-TEXT");
    const b = { system: [{ type: "text", text: "ORIG" }], messages: [] };
    applyPromptStack(b, "claude", stack);
    expect(b.system.map((x) => x.text)).toEqual(["G-TEXT", "K-TEXT", "ORIG", "M-TEXT"]);
  });

  it("gemini: systemInstruction parts", () => {
    const body = { systemInstruction: { parts: [{ text: "ORIG" }] }, contents: [] };
    applyPromptStack(body, "gemini", stack);
    expect(body.systemInstruction.parts.map((p) => p.text)).toEqual([
      "G-TEXT",
      "K-TEXT",
      "ORIG",
      "M-TEXT",
    ]);
  });

  it("responses: instructions string wins; input items otherwise", () => {
    const withInstr = { instructions: "ORIG", input: [] };
    applyPromptStack(withInstr, "openai-responses", stack);
    expect(withInstr.instructions).toBe("G-TEXT\n\nK-TEXT\n\nORIG\n\nM-TEXT");
    const withInput = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] };
    applyPromptStack(withInput, "openai-responses", stack);
    expect(withInput.input[0].role).toBe("system");
  });

  it("fail-open on garbage bodies and stacks", () => {
    expect(applyPromptStack(null, "openai", stack)).toBe(0);
    expect(applyPromptStack({}, "openai", stack)).toBe(0);
    expect(applyPromptStack({ messages: [] }, "openai", [null, { content: 42 }])).toBe(0);
    expect(applyPromptStack({ conversationState: {} }, "kiro", stack)).toBe(0);
  });
});

describe("input validation", () => {
  it("requires name, target, and non-empty content on create", () => {
    expect(validatePromptInjectionInput({}).ok).toBe(false);
    expect(
      validatePromptInjectionInput({ name: "n", targetType: "apiKey", content: "x" }).error
    ).toMatch(/targetId/);
    expect(
      validatePromptInjectionInput({ name: "n", targetType: "global", content: "  " }).ok
    ).toBe(false);
    const ok = validatePromptInjectionInput({
      name: "n",
      targetType: "global",
      targetId: "ignored",
      content: "x",
    });
    expect(ok.ok).toBe(true);
    expect(ok.value.targetId).toBeNull();
    expect(ok.value.mode).toBe("prepend");
  });

  it("partial updates validate only the fields present", () => {
    const ok = validatePromptInjectionInput({ content: "new text" }, { partial: true });
    expect(ok.ok).toBe(true);
    expect(ok.value).toEqual({ content: "new text" });
    expect(validatePromptInjectionInput({ mode: "up" }, { partial: true }).ok).toBe(false);
  });
});
