// History capacity adapter (Fase 7, lapisan-130, plan item 21).
//
// Trims conversation history to a token budget WITHOUT ever orphaning a
// tool output: an assistant message carrying tool calls and the tool
// result messages answering those calls are ONE unit — kept together or
// dropped together. A final repair pass guarantees the payload that
// leaves this adapter is pairing-clean (no tool message without its
// call, no mid-history call without its result), because a malformed
// history is worse than a shorter one: strict upstreams reject the
// whole request.
//
// Safety-only by design: when the estimate fits the budget the input is
// returned untouched (same array reference), so behavior without
// trimming is byte-identical to before this layer existed. System
// messages and the final turn are never dropped.
//
// Estimator: ceil(chars/4) over the message JSON — the same declared
// estimator as Fase 6 compression, consistent across layers, NOT a
// real tokenizer count.
//
// Supported shapes (the ones chatCore's translated body carries):
//   - OpenAI messages: assistant.tool_calls + role:"tool" messages
//   - Claude messages: tool_use blocks in assistant content,
//     tool_result blocks inside a following user message
//   - OpenAI Responses input items: function_call / function_call_output

export function estimateTextTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

export function estimateEntryTokens(entry) {
  try {
    return estimateTextTokens(JSON.stringify(entry) || "");
  } catch {
    return 0;
  }
}

export function estimateHistoryTokens(entries) {
  if (!Array.isArray(entries)) return 0;
  return entries.reduce((sum, e) => sum + estimateEntryTokens(e), 0);
}

// ---------------------------------------------------------------------
// Unit building. A unit is the atomic keep/drop group. Each unit:
//   { entries: [...], tokens, protected: bool, orphan: bool }
// Protected units (system entries, the final unit) are never dropped.
// ---------------------------------------------------------------------

function openAiCallIds(msg) {
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.tool_calls)) return [];
  return msg.tool_calls.map((c) => c?.id).filter((id) => typeof id === "string" && id);
}

function claudeToolUseIds(msg) {
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
  return msg.content.filter((b) => b?.type === "tool_use" && typeof b.id === "string").map((b) => b.id);
}

function claudeToolResultIds(msg) {
  if (!msg || !Array.isArray(msg.content)) return [];
  return msg.content.filter((b) => b?.type === "tool_result" && typeof b.tool_use_id === "string").map((b) => b.tool_use_id);
}

function isSystemEntry(e) {
  return e?.role === "system" || e?.role === "developer";
}

export function buildUnits(entries) {
  const units = [];
  let i = 0;
  const push = (list, flags = {}) => {
    units.push({
      entries: list,
      tokens: list.reduce((s, e) => s + estimateEntryTokens(e), 0),
      protected: !!flags.protected,
      orphan: !!flags.orphan,
    });
  };
  while (i < entries.length) {
    const e = entries[i];
    // Responses-format function_call item + its outputs
    if (e?.type === "function_call" && typeof e.call_id === "string") {
      const group = [e];
      let j = i + 1;
      while (j < entries.length && entries[j]?.type === "function_call_output" && entries[j].call_id === e.call_id) {
        group.push(entries[j]);
        j++;
      }
      push(group);
      i = j;
      continue;
    }
    if (e?.type === "function_call_output") {
      // output with no preceding call in this walk → orphan unit
      push([e], { orphan: true });
      i++;
      continue;
    }
    const callIds = [...openAiCallIds(e), ...claudeToolUseIds(e)];
    if (callIds.length) {
      const group = [e];
      let j = i + 1;
      // Following tool messages (OpenAI) answering any of the calls
      while (j < entries.length && entries[j]?.role === "tool" && callIds.includes(entries[j].tool_call_id)) {
        group.push(entries[j]);
        j++;
      }
      // Following user message carrying Claude tool_result blocks
      while (j < entries.length) {
        const ids = claudeToolResultIds(entries[j]);
        if (ids.length && ids.some((id) => callIds.includes(id))) {
          group.push(entries[j]);
          j++;
        } else break;
      }
      push(group);
      i = j;
      continue;
    }
    if (e?.role === "tool") {
      // tool message whose call was not the immediately preceding
      // assistant message → orphan
      push([e], { orphan: true });
      i++;
      continue;
    }
    push([e], { protected: isSystemEntry(e) });
    i++;
  }
  if (units.length) units[units.length - 1].protected = true; // final turn
  return units;
}

// ---------------------------------------------------------------------
// Pairing analysis + repair. Returns the list of violations found in a
// flat entry list (used by tests and by the repair pass).
// ---------------------------------------------------------------------

export function analyzeToolPairing(entries) {
  const callIds = new Set();
  const resultIds = new Set();
  for (const e of entries || []) {
    for (const id of [...openAiCallIds(e), ...claudeToolUseIds(e)]) callIds.add(id);
    if (e?.type === "function_call" && typeof e.call_id === "string") callIds.add(e.call_id);
    if (e?.role === "tool" && typeof e.tool_call_id === "string") resultIds.add(e.tool_call_id);
    if (e?.type === "function_call_output" && typeof e.call_id === "string") resultIds.add(e.call_id);
    for (const id of claudeToolResultIds(e)) resultIds.add(id);
  }
  const orphanResults = [...resultIds].filter((id) => !callIds.has(id));
  const danglingCalls = [...callIds].filter((id) => !resultIds.has(id));
  return { orphanResults, danglingCalls };
}

// Repair a kept list: drop orphan tool results anywhere except inside
// the final unit, and strip mid-history calls that lost their result
// (an assistant entry that becomes empty is dropped, unless final).
// The final unit is left exactly as the client sent it.
function repairPairing(entries, finalUnitStart) {
  const { orphanResults, danglingCalls } = analyzeToolPairing(entries);
  if (!orphanResults.length && !danglingCalls.length) return { entries, repaired: 0 };
  const orphanSet = new Set(orphanResults);
  const danglingSet = new Set(danglingCalls);
  let repaired = 0;
  const out = [];
  entries.forEach((e, idx) => {
    const inFinal = idx >= finalUnitStart;
    if (!inFinal && e?.role === "tool" && orphanSet.has(e.tool_call_id)) { repaired++; return; }
    if (!inFinal && e?.type === "function_call_output" && orphanSet.has(e.call_id)) { repaired++; return; }
    if (!inFinal && Array.isArray(e?.content)) {
      const kept = e.content.filter((b) => !(b?.type === "tool_result" && orphanSet.has(b.tool_use_id)));
      if (kept.length !== e.content.length) {
        repaired++;
        if (!kept.length && e.role !== "assistant") return;
        out.push(kept.length ? { ...e, content: kept } : e);
        return;
      }
    }
    if (!inFinal && danglingSet.size) {
      let next = e;
      if (Array.isArray(next?.tool_calls)) {
        const kept = next.tool_calls.filter((c) => !danglingSet.has(c?.id));
        if (kept.length !== next.tool_calls.length) {
          repaired++;
          next = { ...next, tool_calls: kept };
          if (!kept.length && !next.content) return;
        }
      }
      if (Array.isArray(next?.content)) {
        const kept = next.content.filter((b) => !(b?.type === "tool_use" && danglingSet.has(b.id)));
        if (kept.length !== next.content.length) {
          repaired++;
          next = { ...next, content: kept };
          if (!kept.length) return;
        }
      }
      out.push(next);
      return;
    }
    out.push(e);
  });
  return { entries: out, repaired };
}

// ---------------------------------------------------------------------
// The adapter. Returns { entries, trimmed, before, after, droppedUnits,
// droppedMessages, repaired } — entries is the ORIGINAL array when no
// trimming was needed.
// ---------------------------------------------------------------------

export function trimHistoryToBudget(entries, budgetTokens) {
  const before = estimateHistoryTokens(entries);
  const base = { entries, trimmed: false, before, after: before, droppedUnits: 0, droppedMessages: 0, repaired: 0 };
  if (!Array.isArray(entries) || !entries.length) return base;
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) return base;
  if (before <= budgetTokens) return base;

  const units = buildUnits(entries);
  const totalTokens = () => units.filter((u) => !u.dropped).reduce((s, u) => s + u.tokens, 0);
  // Drop orphans first (they can never be sent), then oldest droppable.
  const dropOrder = [
    ...units.map((u, idx) => ({ u, idx })).filter(({ u }) => u.orphan && !u.protected),
    ...units.map((u, idx) => ({ u, idx })).filter(({ u }) => !u.orphan && !u.protected),
  ];
  let droppedUnits = 0;
  let droppedMessages = 0;
  for (const { u } of dropOrder) {
    if (totalTokens() <= budgetTokens) break;
    u.dropped = true;
    droppedUnits++;
    droppedMessages += u.entries.length;
  }
  const keptUnits = units.filter((u) => !u.dropped);
  let kept = keptUnits.flatMap((u) => u.entries);
  const finalUnit = keptUnits[keptUnits.length - 1];
  const finalUnitStart = finalUnit ? kept.length - finalUnit.entries.length : kept.length;
  const fix = repairPairing(kept, finalUnitStart);
  kept = fix.entries;
  const after = estimateHistoryTokens(kept);
  return { entries: kept, trimmed: true, before, after, droppedUnits, droppedMessages, repaired: fix.repaired };
}

// Apply to a chat body: prefers `messages`, falls back to Responses
// `input`. Returns a small report; mutates body only when trimmed.
export function trimBodyHistory(body, budgetTokens) {
  if (!body || typeof body !== "object") return { trimmed: false };
  const field = Array.isArray(body.messages) ? "messages" : Array.isArray(body.input) ? "input" : null;
  if (!field) return { trimmed: false };
  const res = trimHistoryToBudget(body[field], budgetTokens);
  if (res.trimmed) body[field] = res.entries;
  return { field, ...res, entries: undefined };
}
