// Prompt injection layer (Fase 5, lapisan-130) — pure composition and
// application logic. No DB access lives here: the repo layer
// (db/repos/promptInjectionsRepo.js) loads the rules, this module decides
// which of them stack onto one routed attempt and rewrites the final
// upstream body.
//
// Semantics (plan item 14, adapted from 9router-pro's prompt layer):
//   - One active rule per target. Targets, in priority order:
//       global → apiKey → model → combo
//   - At most MAX_INJECTION_LAYERS (3) rules are applied. When four
//     targets match one attempt, the first three in priority order win
//     and the rest are skipped for that attempt (the combo rule — the
//     least specific to the actual upstream call — is the one dropped).
//   - Each rule is prepend or append relative to the existing system
//     prompt. The composed system text reads: prepend rules (priority
//     order), then the client's own system text, then append rules
//     (priority order).
//   - Idempotent: a rule whose text is already present as its own
//     segment/block in the system prompt is never added twice, so a
//     failover/retry can never double an injection. (Attempts also
//     re-translate from the pristine client body, so this is a second
//     line of defence, not the only one.)
//   - Fail-open: empty/invalid rules are skipped during composition and
//     every application path is guarded — a broken rule can never break
//     the chat it was meant to decorate.
//
// The chat-script mode of the 9pro design is deliberately NOT part of
// this layer (plan Fase 5: excluded from v1 — fabricated history would
// poison the routingDecisions audit trail).

export const INJECTION_TARGET_TYPES = ["global", "apiKey", "model", "combo"];
export const INJECTION_MODES = ["prepend", "append"];
export const MAX_INJECTION_LAYERS = 3;

const TARGET_PRIORITY = { global: 0, apiKey: 1, model: 2, combo: 3 };
const SEP = "\n\n";

// A rule only enters a stack when it is active and carries real text.
// Anything else is skipped silently (fail-open by construction).
export function isUsableRule(rule) {
  if (!rule || typeof rule !== "object") return false;
  if (rule.isActive === false || rule.isActive === 0) return false;
  if (!INJECTION_TARGET_TYPES.includes(rule.targetType)) return false;
  if (!INJECTION_MODES.includes(rule.mode)) return false;
  if (typeof rule.content !== "string" || !rule.content.trim()) return false;
  return true;
}

function ruleMatches(rule, ctx) {
  switch (rule.targetType) {
    case "global":
      return true;
    case "apiKey":
      return !!ctx.apiKeyId && rule.targetId === ctx.apiKeyId;
    case "model":
      return [ctx.modelStr, ctx.providerModel, ctx.model].some(
        (candidate) => !!candidate && rule.targetId === candidate
      );
    case "combo":
      return !!ctx.comboName && rule.targetId === ctx.comboName;
    default:
      return false;
  }
}

// Compose the ordered stack for one routed attempt.
// ctx: { apiKeyId, comboName, modelStr, provider, model }
// Returns at most MAX_INJECTION_LAYERS entries, priority order, each a
// plain { id, name, version, targetType, targetId, mode, content }.
export function composeInjectionStack(rules, ctx = {}) {
  if (!Array.isArray(rules)) return [];
  const matchCtx = {
    apiKeyId: ctx.apiKeyId || null,
    comboName: ctx.comboName || null,
    modelStr: ctx.modelStr || null,
    providerModel:
      ctx.provider && ctx.model ? `${ctx.provider}/${ctx.model}` : null,
    model: ctx.model || null,
  };
  const matched = rules
    .filter(isUsableRule)
    .filter((rule) => ruleMatches(rule, matchCtx))
    .sort(
      (a, b) =>
        TARGET_PRIORITY[a.targetType] - TARGET_PRIORITY[b.targetType]
    );
  return matched.slice(0, MAX_INJECTION_LAYERS).map((rule) => ({
    id: rule.id,
    name: rule.name || null,
    version: rule.version ?? 1,
    targetType: rule.targetType,
    targetId: rule.targetId ?? null,
    mode: rule.mode,
    content: rule.content,
  }));
}

// The identity of a stack as recorded on routingDecisions (Fase 3): rule
// id + version (+ name/target for human readers). Never the content.
export function injectionIdentities(stack) {
  if (!Array.isArray(stack)) return [];
  return stack.map((rule) => ({
    id: rule.id,
    name: rule.name || null,
    version: rule.version ?? 1,
    targetType: rule.targetType,
  }));
}

// Split a stack into its prepend and append texts, priority order kept.
export function splitStackTexts(stack) {
  const prepend = [];
  const append = [];
  for (const rule of stack || []) {
    if (!rule || typeof rule.content !== "string" || !rule.content.trim()) {
      continue;
    }
    (rule.mode === "append" ? append : prepend).push(rule.content);
  }
  return { prepend, append };
}

// ---- string system prompts (chat string content, Claude string,
// ---- Responses instructions) -------------------------------------------

function composeStringSystem(current, prepend, append) {
  const segs = current ? current.split(SEP) : [];
  const preNew = prepend.filter((t) => !segs.includes(t));
  const postNew = append.filter((t) => !segs.includes(t));
  if (!preNew.length && !postNew.length) {
    return { text: current || "", applied: 0 };
  }
  return {
    text: [...preNew, ...segs, ...postNew].join(SEP),
    applied: preNew.length + postNew.length,
  };
}

// ---- block-shaped systems (chat content parts, Claude system blocks,
// ---- Gemini parts, Responses input items) ------------------------------

function composeBlocks(existingTexts, prepend, append) {
  const preNew = prepend.filter((t) => !existingTexts.includes(t));
  const postNew = append.filter((t) => !existingTexts.includes(t));
  return { preNew, postNew, applied: preNew.length + postNew.length };
}

function applyToChatMessages(body, prepend, append) {
  const arr = body.messages;
  if (!Array.isArray(arr)) return 0;
  const idx = arr.findIndex(
    (m) => m && (m.role === "system" || m.role === "developer")
  );
  if (idx < 0) {
    const all = [...prepend, ...append];
    if (!all.length) return 0;
    arr.unshift({ role: "system", content: all.join(SEP) });
    return all.length;
  }
  const msg = arr[idx];
  const c = msg.content;
  if (typeof c === "string") {
    const { text, applied } = composeStringSystem(c, prepend, append);
    if (applied) msg.content = text;
    return applied;
  }
  if (Array.isArray(c)) {
    const texts = c.map((p) => (p && typeof p.text === "string" ? p.text : null)).filter((t) => t !== null);
    const { preNew, postNew, applied } = composeBlocks(texts, prepend, append);
    for (let i = preNew.length - 1; i >= 0; i--) {
      c.unshift({ type: "text", text: preNew[i] });
    }
    for (const t of postNew) c.push({ type: "text", text: t });
    return applied;
  }
  if (c == null) {
    const all = [...prepend, ...append];
    if (!all.length) return 0;
    msg.content = all.join(SEP);
    return all.length;
  }
  return 0;
}

function applyToClaudeSystem(body, prepend, append) {
  const sys = body.system;
  if (typeof sys === "string") {
    const { text, applied } = composeStringSystem(sys, prepend, append);
    if (applied) body.system = text;
    return applied;
  }
  if (Array.isArray(sys)) {
    const texts = sys.map((b) => (b && typeof b.text === "string" ? b.text : null)).filter((t) => t !== null);
    const { preNew, postNew, applied } = composeBlocks(texts, prepend, append);
    for (let i = preNew.length - 1; i >= 0; i--) {
      sys.unshift({ type: "text", text: preNew[i] });
    }
    for (const t of postNew) sys.push({ type: "text", text: t });
    return applied;
  }
  if (sys == null) {
    const all = [...prepend, ...append];
    if (!all.length) return 0;
    body.system = all.join(SEP);
    return all.length;
  }
  return 0;
}

function applyToGeminiSystem(body, prepend, append) {
  let target = body;
  if (body.request && typeof body.request === "object") target = body.request;
  const key = Object.prototype.hasOwnProperty.call(target, "system_instruction")
    ? "system_instruction"
    : "systemInstruction";
  const sys = target[key];
  if (sys && Array.isArray(sys.parts)) {
    const texts = sys.parts.map((p) => (p && typeof p.text === "string" ? p.text : null)).filter((t) => t !== null);
    const { preNew, postNew, applied } = composeBlocks(texts, prepend, append);
    for (let i = preNew.length - 1; i >= 0; i--) {
      sys.parts.unshift({ text: preNew[i] });
    }
    for (const t of postNew) sys.parts.push({ text: t });
    return applied;
  }
  if (sys == null) {
    const all = [...prepend, ...append];
    if (!all.length) return 0;
    target[key] = { parts: all.map((t) => ({ text: t })) };
    return all.length;
  }
  return 0;
}

function applyToResponsesInput(body, prepend, append) {
  const arr = body.input;
  if (!Array.isArray(arr)) return 0;
  const idx = arr.findIndex(
    (m) =>
      m &&
      m.type === "message" &&
      (m.role === "system" || m.role === "developer")
  );
  if (idx < 0) {
    const all = [...prepend, ...append];
    if (!all.length) return 0;
    arr.unshift({
      type: "message",
      role: "system",
      content: [{ type: "input_text", text: all.join(SEP) }],
    });
    return all.length;
  }
  const msg = arr[idx];
  const c = msg.content;
  if (typeof c === "string") {
    const { text, applied } = composeStringSystem(c, prepend, append);
    if (applied) msg.content = text;
    return applied;
  }
  if (Array.isArray(c)) {
    const texts = c.map((p) => (p && typeof p.text === "string" ? p.text : null)).filter((t) => t !== null);
    const { preNew, postNew, applied } = composeBlocks(texts, prepend, append);
    for (let i = preNew.length - 1; i >= 0; i--) {
      c.unshift({ type: "input_text", text: preNew[i] });
    }
    for (const t of postNew) c.push({ type: "input_text", text: t });
    return applied;
  }
  return 0;
}

const GEMINI_FORMATS = new Set(["gemini", "gemini-cli", "vertex", "antigravity"]);

// Apply a composed stack to the final (translated) upstream body.
// Dispatch mirrors open-sse/rtk/systemInject.js: format label first for
// the formats with a dedicated system field (Claude, Gemini family),
// then wire-shape sniffing for the OpenAI family (instructions string →
// Chat messages → Responses input). Kiro's conversationState shape is
// intentionally not written to (fail-open: the stack is skipped).
// Returns the number of rule texts present after application that were
// not there before; 0 means nothing changed. Never throws.
export function applyPromptStack(body, format, stack) {
  try {
    if (!body || typeof body !== "object") return 0;
    const { prepend, append } = splitStackTexts(stack);
    if (!prepend.length && !append.length) return 0;

    if (format === "claude") return applyToClaudeSystem(body, prepend, append);
    if (GEMINI_FORMATS.has(format)) return applyToGeminiSystem(body, prepend, append);
    if (typeof body.instructions === "string") {
      const { text, applied } = composeStringSystem(body.instructions, prepend, append);
      if (applied) body.instructions = text;
      return applied;
    }
    if (Array.isArray(body.messages)) return applyToChatMessages(body, prepend, append);
    if (Array.isArray(body.input)) return applyToResponsesInput(body, prepend, append);
    return 0;
  } catch {
    return 0; // fail-open: a broken injection must never break the chat
  }
}
