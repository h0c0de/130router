#!/usr/bin/env node
// verify-no-undef (Fase 7, lapisan-130, plan item 24) — the fork's CI gate.
//
// One command from the clone root:  node scripts/verify-no-undef.mjs
//
// What it actually checks (stated honestly — this is a layered smoke
// gate, not a full type checker):
//   1. SYNTAX: every lapisan-130 source file parses as an ES module
//      (copied to a temp .mjs and run through `node --check`, because
//      the repo package has no "type":"module").
//   2. IMPORTS: every relative / "@/..." / "open-sse/..." import
//      specifier in those files resolves to a real file on disk — the
//      classic "undefined reference" failure of a renamed/moved module.
//   3. SMOKE: the pure lapisan-130 modules are imported for real and a
//      handful of behavioral assertions run (classifier, compression,
//      prompt stack composition, history pairing invariant, capability
//      overrides). A module that throws on import, or whose exports
//      drifted, fails the gate.
//
// DATA_DIR ISOLATION: the gate points DATA_DIR at a fresh temp dir
// before importing anything and never imports the DB layer, so a test
// run cannot touch the playground or live database (the golden-rag
// pytest landmine is the lesson this encodes). The temp dir is removed
// on exit.

import { mkdtempSync, copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TMP = mkdtempSync(join(tmpdir(), "130router-verify-"));
process.env.DATA_DIR = join(TMP, "data");

const LAYER_FILES = [
  "src/lib/failureClass.js",
  "src/lib/circuitBreaker.js",
  "src/lib/healthTier.js",
  "src/lib/sessionAffinity.js",
  "src/lib/comboContext.js",
  "src/lib/promptInjection.js",
  "src/lib/compression130.js",
  "src/lib/compressionRuntime.js",
  "src/lib/compressionGate.js",
  "src/lib/historyCapacity.js",
  "src/lib/modelCaps.js",
  "src/lib/visionRouting.js",
  "src/lib/routingContext.js",
  "src/lib/db/repos/promptInjectionsRepo.js",
  "src/lib/db/repos/ledgerRepo.js",
  "src/lib/db/repos/keyLimitsRepo.js",
  "src/app/api/compression/route.js",
  "src/app/api/compression/evaluate/route.js",
  "src/app/api/prompts/route.js",
  "src/app/api/models/capabilities/route.js",
  "open-sse/handlers/chatCore.js",
  "src/sse/handlers/chat.js",
];

let failures = 0;
const fail = (msg) => { failures++; console.error(`FAIL ${msg}`); };
const ok = (msg) => console.log(`PASS ${msg}`);

try {
  if (!process.env.DATA_DIR.startsWith(tmpdir())) {
    fail(`DATA_DIR isolation broken: ${process.env.DATA_DIR}`);
  } else {
    ok(`DATA_DIR isolated at ${process.env.DATA_DIR}`);
  }

  // 1. Syntax
  for (const rel of LAYER_FILES) {
    const src = join(ROOT, rel);
    if (!existsSync(src)) { fail(`missing layer file ${rel}`); continue; }
    const tmpCopy = join(TMP, rel.replaceAll("/", "__") + ".mjs");
    copyFileSync(src, tmpCopy);
    const res = spawnSync(process.execPath, ["--check", tmpCopy], { encoding: "utf8" });
    if (res.status !== 0) fail(`syntax: ${rel}: ${(res.stderr || "").split("\n")[0]}`);
  }
  ok(`syntax: ${LAYER_FILES.length} layer files parse`);

  // 2. Import resolution
  const specRe = /(?:import|export)[^"']*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/g;
  let checked = 0;
  for (const rel of LAYER_FILES) {
    const src = join(ROOT, rel);
    if (!existsSync(src)) continue;
    const text = readFileSync(src, "utf8");
    for (const m of text.matchAll(specRe)) {
      const spec = m[1] || m[2] || m[3];
      if (!spec) continue;
      let base = null;
      if (spec.startsWith("./") || spec.startsWith("../")) base = resolve(dirname(src), spec);
      else if (spec.startsWith("@/")) base = join(ROOT, "src", spec.slice(2));
      else if (spec.startsWith("open-sse/")) base = join(ROOT, spec);
      else continue; // bare package / node: specifiers are out of scope
      checked++;
      const candidates = [base, `${base}.js`, `${base}.mjs`, join(base, "index.js")];
      if (!candidates.some((c) => existsSync(c))) fail(`unresolved import "${spec}" in ${rel}`);
    }
  }
  ok(`imports: ${checked} local specifiers resolve`);

  // 3. Smoke imports + behavioral assertions (pure modules only — their
  // import graphs must stay free of the DB layer for this to be safe).
  const imp = (rel) => import(pathToFileURL(join(ROOT, rel)).href);
  const assert = (cond, name) => { if (!cond) fail(`smoke: ${name}`); };

  const fc = await imp("src/lib/failureClass.js");
  assert(fc.classifyFailure({ status: 402 }).class === "quota", "failureClass 402->quota");
  assert(fc.classifyFailure({ status: 401 }).class === "auth", "failureClass 401->auth");

  const c130 = await imp("src/lib/compression130.js");
  assert(c130.estimateTokens("abcd") === 1, "compression estimator");
  assert(c130.rtkFilterText(Array.from({ length: 30 }, (_, i) => `✓ t${i}`).join("\n") + "\n" + "x".repeat(500)) !== null, "rtk filter runs");

  const pi = await imp("src/lib/promptInjection.js");
  const stack = pi.composeInjectionStack([
    { id: "g", targetType: "global", mode: "prepend", content: "G", version: 1, isActive: true },
    { id: "k", targetType: "apiKey", targetId: "k1", mode: "prepend", content: "K", version: 1, isActive: true },
  ], { apiKeyId: "k1" });
  assert(Array.isArray(stack) && stack.length === 2, "prompt stack composes");

  const hc = await imp("src/lib/historyCapacity.js");
  const filler = "x".repeat(400);
  const msgs = [{ role: "system", content: "S" }];
  for (let i = 0; i < 4; i++) {
    msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "f", arguments: "{}" } }] });
    msgs.push({ role: "tool", tool_call_id: `c${i}`, content: `r${i} ${filler}` });
  }
  msgs.push({ role: "user", content: "LAST" });
  const trimmed = hc.trimHistoryToBudget(msgs, 120);
  const pairing = hc.analyzeToolPairing(trimmed.entries);
  assert(trimmed.trimmed && pairing.orphanResults.length === 0 && pairing.danglingCalls.length === 0, "history pairing invariant");

  const mc = await imp("src/lib/modelCaps.js");
  mc.setModelCapsSnapshot({ models: { "p/m": { contextWindow: 111 } } });
  assert(mc.capsOverrideContextWindow("p", "m") === 111, "caps override applies");
  mc.setModelCapsSnapshot({ models: {} });

  const vr = await imp("src/lib/visionRouting.js");
  assert(vr.bodyHasImages({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }] }) === true, "vision detect");

  const cb = await imp("src/lib/circuitBreaker.js");
  assert(typeof cb.breakerStateOf === "function" && cb.BREAKER_DEFAULTS.threshold === 3, "breaker exports");
  const ht = await imp("src/lib/healthTier.js");
  assert(typeof ht.effectiveTier === "function", "tier exports");
  const sa = await imp("src/lib/sessionAffinity.js");
  assert(typeof sa.affinityKey === "function", "affinity exports");

  ok("smoke: pure modules import and behave");
} catch (err) {
  fail(`gate crashed: ${err?.message || err}`);
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

if (failures) {
  console.error(`\nverify-no-undef: ${failures} FAILURE(S)`);
  process.exit(1);
}
console.log("\nverify-no-undef: ALL CHECKS PASSED");
