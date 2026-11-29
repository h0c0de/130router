// Validation for prompt-injection rules (Fase 5, lapisan-130).
//
// A rule attaches one system-prompt text to one target:
//   targetType "global" — every request (targetId must be empty)
//   targetType "apiKey" — targetId is the apiKeys row id
//   targetType "model"  — targetId is the routed model ("provider/model",
//                         the bare model name, or the requested string)
//   targetType "combo"  — targetId is the combo name
// mode is "prepend" (default) or "append" relative to the client's own
// system prompt. Content is the owner's own text only — the router ships
// no third-party persona templates and never auto-attaches a rule
// (plan item 16); a rule exists only because the owner created it.

import { INJECTION_TARGET_TYPES, INJECTION_MODES } from "@/lib/promptInjection.js";

export const PROMPT_INJECTION_MAX_CONTENT = 32000;
export const PROMPT_INJECTION_MAX_NAME = 120;

function fail(error) {
  return { ok: false, error };
}

// Validate create (partial=false) or update (partial=true) input.
// Returns { ok: true, value } with only the recognised, normalised
// fields, or { ok: false, error }.
export function validatePromptInjectionInput(input, { partial = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return fail("Body must be a JSON object");
  }
  const value = {};
  const has = (f) => Object.prototype.hasOwnProperty.call(input, f);

  if (!partial || has("name")) {
    if (typeof input.name !== "string" || !input.name.trim()) {
      return fail("name is required");
    }
    if (input.name.trim().length > PROMPT_INJECTION_MAX_NAME) {
      return fail(`name must be at most ${PROMPT_INJECTION_MAX_NAME} characters`);
    }
    value.name = input.name.trim();
  }

  if (!partial || has("targetType")) {
    if (!INJECTION_TARGET_TYPES.includes(input.targetType)) {
      return fail(`targetType must be one of: ${INJECTION_TARGET_TYPES.join(", ")}`);
    }
    value.targetType = input.targetType;
  }

  if (!partial || has("targetId") || has("targetType")) {
    const type = value.targetType || input.targetType;
    if (type === "global") {
      value.targetId = null;
    } else {
      if (typeof input.targetId !== "string" || !input.targetId.trim()) {
        return fail("targetId is required for non-global targets");
      }
      value.targetId = input.targetId.trim();
    }
  }

  if (has("mode")) {
    if (!INJECTION_MODES.includes(input.mode)) {
      return fail(`mode must be one of: ${INJECTION_MODES.join(", ")}`);
    }
    value.mode = input.mode;
  } else if (!partial) {
    value.mode = "prepend";
  }

  if (!partial || has("content")) {
    if (typeof input.content !== "string" || !input.content.trim()) {
      return fail("content is required and must not be empty");
    }
    if (input.content.length > PROMPT_INJECTION_MAX_CONTENT) {
      return fail(`content must be at most ${PROMPT_INJECTION_MAX_CONTENT} characters`);
    }
    value.content = input.content;
  }

  if (has("isActive")) {
    if (typeof input.isActive !== "boolean") {
      return fail("isActive must be a boolean");
    }
    value.isActive = input.isActive;
  } else if (!partial) {
    value.isActive = true;
  }

  return { ok: true, value };
}
