// Compression & cache layer (Fase 6, lapisan-130) — pure transforms.
// No DB, no settings, no I/O: this module decides HOW one final upstream
// body is rewritten, the runtime module (compressionRuntime.js) decides
// WHETHER (per-combo config, default OFF) and records the measurement.
//
// Pipeline order is LOCKED (plan item 20b): rtk → caveman → dedup, and
// the exact-match response cache is keyed on the body AFTER compression
// (cache lookup therefore happens after the transforms — a hit means
// "this exact compressed body was already answered"). The order cannot
// be configured backwards: RTK filters need the tool-output structure
// intact, prose condensation runs second, dedup sees the final text.
//
// Honesty notes (plan Fase 6):
//   - Vendor numbers (RTK 60–90%, Caveman 46%, stacked 89.2%) are NOT
//     used anywhere. Every figure this layer produces is a local
//     measurement with the estimator below.
//   - Token estimator: ceil(chars / 4) over message text — a rough,
//     consistent yardstick. It is used for BOTH sides of every A/B, so
//     percentages are meaningful even though absolute counts are not
//     tokenizer-exact.
//   - "Semantic cache" in the plan is implemented as an EXACT-MATCH
//     hash cache (normalized body + model + injection id@version). No
//     embeddings, no fuzzy matching — a changed prompt is a miss.
//   - Caveman lite is whitespace-only and is the only mode claimed to
//     preserve semantics. standard/aggressive/ultra remove filler and
//     hedges by design (opt-in per combo).

import { createHash } from "node:crypto";

// ---------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------

export function estimateTokens(text) {
  if (typeof text !== "string" || !text.length) return 0;
  return Math.ceil(text.length / 4);
}

// ---------------------------------------------------------------------
// Text slots: a uniform view over the message shapes the translator can
// emit (OpenAI chat, Claude, Gemini, OpenAI Responses). Each slot knows
// its kind so the pipeline can route it: tool → RTK, user/assistant →
// caveman, everything → dedup + token accounting. System slots are
// counted but never rewritten (they carry the Fase 5 injection stack).
// ---------------------------------------------------------------------

export function collectTextSlots(body) {
  const slots = [];
  if (!body || typeof body !== "object") return slots;
  const push = (kind, get, set) => slots.push({ kind, get, set });

  const walkParts = (parts, kindFor) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string" && (part.type === "text" || part.type === "input_text" || part.type === "output_text" || part.type === undefined)) {
        push(kindFor, () => part.text, (v) => { part.text = v; });
      }
    }
  };

  const walkMessage = (msg) => {
    if (!msg || typeof msg !== "object") return;
    // OpenAI Responses function output item
    if (msg.type === "function_call_output") {
      if (typeof msg.output === "string") {
        push("tool", () => msg.output, (v) => { msg.output = v; });
      } else if (Array.isArray(msg.output)) {
        walkParts(msg.output, "tool");
      }
      return;
    }
    const role = msg.role || null;
    const kind = role === "tool" ? "tool"
      : role === "system" || role === "developer" ? "system"
      : role === "assistant" || role === "model" ? "assistant"
      : "user";
    if (typeof msg.content === "string") {
      push(kind, () => msg.content, (v) => { msg.content = v; });
      return;
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_result") {
          if (typeof block.content === "string") {
            push("tool", () => block.content, (v) => { block.content = v; });
          } else if (Array.isArray(block.content)) {
            walkParts(block.content, "tool");
          }
        } else if (typeof block.text === "string" && (block.type === "text" || block.type === "input_text" || block.type === "output_text")) {
          push(kind, () => block.text, (v) => { block.text = v; });
        }
      }
      return;
    }
    // Responses message items carry content parts without role on item
    if (Array.isArray(msg.parts)) walkParts(msg.parts, kind);
  };

  if (Array.isArray(body.messages)) body.messages.forEach(walkMessage);
  if (Array.isArray(body.input)) body.input.forEach(walkMessage);
  if (Array.isArray(body.contents)) {
    for (const msg of body.contents) {
      if (!msg || typeof msg !== "object") continue;
      const kind = msg.role === "model" ? "assistant" : "user";
      if (Array.isArray(msg.parts)) walkParts(msg.parts, kind);
    }
  }
  // System-side fields: counted, never rewritten by the transforms.
  if (typeof body.system === "string") {
    push("system", () => body.system, () => {});
  } else if (Array.isArray(body.system)) {
    walkParts(body.system, "system-readonly");
    for (const s of slots) if (s.kind === "system-readonly") s.kind = "system";
  }
  if (typeof body.instructions === "string") {
    push("system", () => body.instructions, () => {});
  }
  const sysInstr = body.systemInstruction || body.system_instruction;
  if (sysInstr && Array.isArray(sysInstr.parts)) walkParts(sysInstr.parts, "system");
  return slots;
}

export function estimateBodyTokens(body) {
  let total = 0;
  for (const slot of collectTextSlots(body)) total += estimateTokens(slot.get());
  return total;
}

// ---------------------------------------------------------------------
// RTK: deterministic filters for tool/terminal output. Each filter is
// conservative: it only fires on a recognized shape, keeps every line
// that carries results/errors/changes, and marks every reduction with
// an explicit [rtk130] note so the model can see compression happened.
// Returns { text, filters } or null when nothing worth doing was found.
// ---------------------------------------------------------------------

const RTK_MIN_CHARS = 400;
const PASS_LINE = /^\s*(✓|✔|PASS\b|ok\s+\d+\b|•\s*passing)/;
const FAIL_HINT = /(✗|✘|FAIL|ERROR|Error|error:)/;
const LOG_LINE = /^(\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\]]*\]?|\[\w+\])\s*(.*)$/;
const LOG_LEVEL = /\b(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b/;
const LS_LINE = /^[dl-][rwx-]{9}\s+\d+\s+\S+\s+\S+\s+\d+\s+/;

function collapseDuplicateRuns(lines) {
  const out = [];
  let used = false;
  for (let i = 0; i < lines.length;) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    const run = j - i;
    out.push(lines[i]);
    if (run >= 3 && lines[i].trim().length > 0) {
      out.push(`[rtk130] baris di atas berulang ×${run} (diringkas)`);
      used = true;
    } else {
      for (let k = i + 1; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }
  return { lines: out, used };
}

function collapsePassRuns(lines) {
  const out = [];
  let used = false;
  for (let i = 0; i < lines.length;) {
    if (PASS_LINE.test(lines[i]) && !FAIL_HINT.test(lines[i])) {
      let j = i;
      while (j < lines.length && PASS_LINE.test(lines[j]) && !FAIL_HINT.test(lines[j])) j++;
      const run = j - i;
      if (run >= 4) {
        out.push(`[rtk130] ${run} baris hasil tes lulus diringkas`);
        used = true;
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else {
      out.push(lines[i]);
      i++;
    }
  }
  return { lines: out, used };
}

function collapseLogRuns(lines) {
  const isLowLog = (l) => {
    const m = l.match(LOG_LINE);
    if (!m) return false;
    const lvl = (l.match(LOG_LEVEL) || [])[1];
    return lvl === "INFO" || lvl === "DEBUG" || lvl === "TRACE" || (!lvl && m[2] && !FAIL_HINT.test(l));
  };
  const out = [];
  let used = false;
  for (let i = 0; i < lines.length;) {
    if (isLowLog(lines[i])) {
      let j = i;
      while (j < lines.length && isLowLog(lines[j])) j++;
      const run = j - i;
      if (run >= 5) {
        out.push(lines[i]);
        out.push(`[rtk130] ${run - 1} baris log INFO/DEBUG berikutnya diringkas`);
        used = true;
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else {
      out.push(lines[i]);
      i++;
    }
  }
  return { lines: out, used };
}

function trimDiffContext(lines) {
  if (!lines.some((l) => l.startsWith("@@"))) return { lines, used: false };
  // distance of each line to the nearest +/- line inside its hunk
  const keep = new Array(lines.length).fill(true);
  let used = false;
  let hunkStart = -1;
  const flushHunk = (end) => {
    if (hunkStart < 0) return;
    const changes = [];
    for (let i = hunkStart; i < end; i++) {
      if (/^[+-]/.test(lines[i]) && !/^(---|\+\+\+)/.test(lines[i])) changes.push(i);
    }
    for (let i = hunkStart; i < end; i++) {
      if (/^[+-]/.test(lines[i])) continue;
      if (lines[i].startsWith("@@")) continue;
      const near = changes.some((c) => Math.abs(c - i) <= 2);
      if (!near && lines[i].startsWith(" ")) keep[i] = false;
    }
  };
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("@@")) { flushHunk(i); hunkStart = i; }
  }
  flushHunk(lines.length);
  const out = [];
  let dropped = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) {
      if (dropped > 0) { out.push(` [rtk130: ${dropped} baris konteks diff dihilangkan]`); dropped = 0; }
      out.push(lines[i]);
    } else { dropped++; used = true; }
  }
  if (dropped > 0) out.push(` [rtk130: ${dropped} baris konteks diff dihilangkan]`);
  return { lines: out, used };
}

function truncateListing(lines) {
  const idx = lines.map((l, i) => (LS_LINE.test(l) ? i : -1)).filter((i) => i >= 0);
  if (idx.length < 40) return { lines, used: false };
  const keepSet = new Set([...idx.slice(0, 15), ...idx.slice(-5)]);
  const out = [];
  let omitted = 0;
  for (let i = 0; i < lines.length; i++) {
    if (LS_LINE.test(lines[i]) && !keepSet.has(i)) { omitted++; continue; }
    if (omitted > 0) { out.push(`[rtk130] ${omitted} baris daftar berkas dihilangkan dari tengah daftar`); omitted = 0; }
    out.push(lines[i]);
  }
  if (omitted > 0) out.push(`[rtk130] ${omitted} baris daftar berkas dihilangkan dari tengah daftar`);
  return { lines: out, used: omitted > 0 || out.length !== lines.length };
}

export function rtkFilterText(text) {
  if (typeof text !== "string" || text.length < RTK_MIN_CHARS) return null;
  const filters = [];

  // Whole-text JSON: minifying pretty-printed JSON is lossless.
  const trimmed = text.trim();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.includes("\n")) {
    try {
      const min = JSON.stringify(JSON.parse(trimmed));
      if (min.length < text.length * 0.97) {
        return { text: min, filters: ["json-minify"] };
      }
    } catch { /* not JSON — fall through to line filters */ }
  }

  let lines = text.split("\n").map((l) => l.replace(/[ \t]+$/, ""));
  // collapse 3+ blank lines to 1
  const compact = [];
  let blanks = 0;
  for (const l of lines) {
    if (l === "") { blanks++; if (blanks > 1) continue; }
    else blanks = 0;
    compact.push(l);
  }
  lines = compact;

  let step = trimDiffContext(lines);
  if (step.used) filters.push("git-diff-context");
  lines = step.lines;
  step = collapsePassRuns(lines);
  if (step.used) filters.push("test-pass-collapse");
  lines = step.lines;
  step = collapseLogRuns(lines);
  if (step.used) filters.push("log-collapse");
  lines = step.lines;
  step = truncateListing(lines);
  if (step.used) filters.push("listing-truncate");
  lines = step.lines;
  step = collapseDuplicateRuns(lines);
  if (step.used) filters.push("dup-lines");
  lines = step.lines;

  const out = lines.join("\n");
  if (out.length >= text.length * 0.97) return null;
  return { text: out, filters };
}

// ---------------------------------------------------------------------
// Caveman: deterministic prose condensation, no LLM. lite is
// whitespace-only (the only mode claimed semantics-preserving);
// standard/aggressive/ultra remove fillers and hedges by design.
// ---------------------------------------------------------------------

const PHRASE_RULES_STANDARD = [
  [/\bin order to\b/gi, "to"],
  [/\bdue to the fact that\b/gi, "because"],
  [/\bat this point in time\b/gi, "now"],
  [/\bin the event that\b/gi, "if"],
  [/\bplease note that\b/gi, ""],
  [/\bit is important to note that\b/gi, ""],
  [/\bit should be noted that\b/gi, ""],
  [/\bkindly note that\b/gi, ""],
  [/\bpada dasarnya\b/gi, ""],
  [/\bperlu diketahui bahwa\b/gi, ""],
  [/\bbasically\b/gi, ""],
  [/\bactually\b/gi, ""],
  [/\breally\b/gi, ""],
  [/\bjust\b/gi, ""],
  [/\bvery\b/gi, ""],
];
const PHRASE_RULES_AGGRESSIVE = [
  [/\bI think that\b/gi, ""],
  [/\bI believe that\b/gi, ""],
  [/\bin my opinion\b/gi, ""],
  [/\bsebenarnya\b/gi, ""],
  [/\bsaya rasa\b/gi, ""],
  [/\bmenurut saya\b/gi, ""],
];
const PLEASANTRY_LINE = /^\s*(thank you|thanks|terima kasih|hope this helps|let me know if|jangan ragu untuk|semoga membantu)\b/i;

function liteClean(text) {
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

function applyPhrases(text, rules) {
  let out = text;
  for (const [re, rep] of rules) out = out.replace(re, rep);
  return out;
}

function tidyAfterRemoval(text) {
  return text
    .split("\n")
    .map((l) => l.replace(/[ \t]{2,}/g, " ").replace(/^\s+([,.!?;:])/g, "$1").replace(/\s+([,.!?;:])/g, "$1").trim() === "" ? "" : l.replace(/[ \t]{2,}/g, " ").replace(/ ([,.!?;:])/g, "$1"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const CAVEMAN_MODES = ["lite", "standard", "aggressive", "ultra"];

export function condenseProse(text, mode) {
  if (typeof text !== "string" || !text.trim()) return null;
  if (!CAVEMAN_MODES.includes(mode)) return null;
  let out = liteClean(text);
  if (mode !== "lite") {
    out = applyPhrases(out, PHRASE_RULES_STANDARD);
    out = out.replace(/\b(\w+) \1\b/gi, "$1");
  }
  if (mode === "aggressive" || mode === "ultra") {
    out = applyPhrases(out, PHRASE_RULES_AGGRESSIVE);
    out = out.replace(/\n{2,}/g, "\n");
  }
  if (mode === "ultra") {
    out = applyPhrases(out, [[/\bplease\b/gi, ""], [/\bmohon\b/gi, ""]]);
    out = out.split("\n").filter((l) => !PLEASANTRY_LINE.test(l)).join("\n");
  }
  if (mode !== "lite") out = tidyAfterRemoval(out);
  if (out === text) return null;
  if (out.length >= text.length) return null;
  return { text: out };
}

// ---------------------------------------------------------------------
// Session dedup: within ONE request, a long text block that appears
// verbatim in a later slot is replaced by a short pointer to its first
// occurrence (the model still sees the full text once, earlier in the
// same context). Only slots of kind tool/user/assistant participate;
// system slots are never touched.
// ---------------------------------------------------------------------

export const DEDUP_MIN_CHARS = 240;

export function dedupSlotTexts(slots, minChars = DEDUP_MIN_CHARS) {
  const seen = new Map(); // hash -> first slot index
  let replaced = 0;
  slots.forEach((slot, i) => {
    if (slot.kind === "system") return;
    const text = slot.get();
    if (typeof text !== "string" || text.trim().length < minChars) return;
    const hash = createHash("sha256").update(text.trim()).digest("hex");
    if (seen.has(hash)) {
      slot.set(`[dedup130] Blok identik (${text.length} karakter) sudah muncul di slot teks #${seen.get(hash) + 1} dalam permintaan ini — isi sama persis, tidak diulang.`);
      replaced++;
    } else {
      seen.set(hash, i);
    }
  });
  return replaced;
}

// ---------------------------------------------------------------------
// Exact-match cache key. Material: combo, routed provider/model, the
// Fase 5 injection identities (id@version — a version bump changes the
// key even before the body is considered), and the canonical form of
// the final (post-compression) body.
// ---------------------------------------------------------------------

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = canonicalize(value[k]);
    }
    return out;
  }
  return value;
}

export function compressionCacheKey({ comboName, provider, model, body, injections }) {
  const picked = {};
  for (const field of ["messages", "input", "contents", "system", "instructions", "systemInstruction", "system_instruction", "tools", "temperature", "max_tokens", "max_completion_tokens"]) {
    if (body && body[field] !== undefined) picked[field] = body[field];
  }
  const material = {
    v: 1,
    combo: comboName || null,
    target: provider && model ? `${provider}/${model}` : null,
    inj: (injections || []).map((i) => `${i.id}@${i.version ?? 1}`),
    body: canonicalize(picked),
  };
  return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}
