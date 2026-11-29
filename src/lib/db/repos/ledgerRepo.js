// Per-caller request ledger + routing decisions (Fase 3, lapisan-130).
//
// requestLedger is the accounting source of truth for callers: one row
// per completed request, written by usageRepo.saveRequestUsage in the
// same breath as the usageHistory row (and only when that row is really
// inserted, so the two can be reconciled 1:1). It stores the caller's
// key ID and NAME — never the key value — plus requested vs actual
// model, the selected connection, token counts, latency, and cost.
// Cost follows the app's own pricing (pricingRepo / model catalog);
// when no pricing is known for a provider+model the row stores
// cost = NULL with costKnown = 0 instead of inventing a price.
//
// routingDecisions explains the route of the same request: candidates
// considered (in try order), the selected target, and a structured
// reason built from the per-request routing context
// (src/lib/routingContext.js). Both rows share one requestId.
//
// Pattern follows OmniRoute's request_cost_ledger / routing_decisions,
// adapted to this codebase's tables and naming.

import { randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getApiKeyByKey } from "./apiKeysRepo.js";
import { getRoutingContext, buildRoutingReason } from "@/lib/routingContext.js";

const KEY_IDENTITY_TTL_MS = 60 * 1000;
if (!global._ledgerKeyIdentityCache) global._ledgerKeyIdentityCache = new Map();
const identityCache = global._ledgerKeyIdentityCache;

// Resolve a presented key VALUE to { id, name } for ledger attribution.
// The value itself is only ever held in memory (and in usageHistory,
// where upstream already stores it) — never copied into the ledger.
export async function resolveKeyIdentity(apiKeyValue) {
  if (!apiKeyValue || typeof apiKeyValue !== "string") return { id: null, name: null };
  const cached = identityCache.get(apiKeyValue);
  if (cached && Date.now() - cached.ts < KEY_IDENTITY_TTL_MS) return cached.identity;
  let identity = { id: null, name: null };
  try {
    const record = await getApiKeyByKey(apiKeyValue);
    if (record) identity = { id: record.id, name: record.name || null };
  } catch {
    /* attribution is best-effort; the ledger row is still written */
  }
  identityCache.set(apiKeyValue, { identity, ts: Date.now() });
  return identity;
}

function cacheHitFrom(cachedTokens) {
  if (cachedTokens === null || cachedTokens === undefined) return null;
  return cachedTokens > 0 ? 1 : 0;
}

// Write the ledger + decision rows for one completed request. Called by
// usageRepo AFTER its own insert succeeded. Fully fail-safe: a ledger
// failure is logged and swallowed — accounting must never fail a request
// that already succeeded upstream.
export async function recordRequestLedgerAndDecision(rec) {
  try {
    const db = await getAdapter();
    const ctx = getRoutingContext();
    const requestId = ctx?.requestId || randomUUID();
    const ts = rec.ts || new Date().toISOString();
    const identity = await resolveKeyIdentity(rec.apiKeyValue);
    const apiKeyId = ctx?.apiKeyId || identity.id;
    const apiKeyName = ctx?.apiKeyName || identity.name;
    const totalTokens = (rec.promptTokens || 0) + (rec.completionTokens || 0);

    db.run(
      `INSERT INTO requestLedger(requestId, ts, apiKeyId, apiKeyName, endpoint, requestedModel,
         provider, model, connectionId, promptTokens, completionTokens, totalTokens,
         cachedTokens, cost, costKnown, latencyMs, status)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        requestId, ts, apiKeyId, apiKeyName, rec.endpoint || null,
        ctx?.requestedModel || rec.requestedModel || rec.model || null,
        rec.provider || null, rec.model || null, rec.connectionId || null,
        rec.promptTokens || 0, rec.completionTokens || 0, totalTokens,
        rec.cachedTokens ?? null,
        rec.costKnown ? (rec.cost ?? 0) : null,
        rec.costKnown ? 1 : 0,
        rec.latencyMs ?? null,
        rec.status || "ok",
      ]
    );

    const attempts = ctx?.attempts || [];
    const fallbacks = attempts.filter((a) => a.outcome !== "success").length;
    const outcome = rec.status || "ok";
    db.run(
      `INSERT INTO routingDecisions(requestId, ts, apiKeyId, apiKeyName, requestedModel,
         comboName, strategy, candidates, selectedProvider, selectedModel,
         selectedConnectionId, reason, fallbacksTriggered, outcome, cacheHit, latencyMs, injections)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        requestId, ts, apiKeyId, apiKeyName,
        ctx?.requestedModel || rec.requestedModel || rec.model || null,
        ctx?.comboName || null,
        ctx?.strategy || null,
        stringifyJson(ctx?.candidates?.length ? ctx.candidates : [`${rec.provider || "?"}/${rec.model || "?"}`]),
        ctx?.selectedProvider || rec.provider || null,
        ctx?.selectedModel || rec.model || null,
        ctx?.selectedConnectionId || rec.connectionId || null,
        stringifyJson(buildRoutingReason(ctx, outcome)),
        fallbacks,
        outcome,
        cacheHitFrom(rec.cachedTokens),
        rec.latencyMs ?? null,
        stringifyJson(ctx?.injections || []),
      ]
    );
    return requestId;
  } catch (e) {
    console.error("[ledger] failed to record request:", e.message);
    return null;
  }
}

// A routingDecisions row for a request the quota gate turned away before
// any routing happened (no ledger row — nothing was consumed).
export async function recordRejectedDecision({ apiKeyId, apiKeyName, requestedModel, verdict }) {
  try {
    const db = await getAdapter();
    db.run(
      `INSERT INTO routingDecisions(requestId, ts, apiKeyId, apiKeyName, requestedModel,
         comboName, strategy, candidates, selectedProvider, selectedModel,
         selectedConnectionId, reason, fallbacksTriggered, outcome, cacheHit, latencyMs, injections)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(), new Date().toISOString(), apiKeyId || null, apiKeyName || null,
        requestedModel || null, null, null, stringifyJson([]),
        null, null, null,
        stringifyJson({ type: "quota", limit: verdict?.limit || null, used: verdict?.used ?? null, reason: verdict?.reason || "quota exceeded" }),
        0, "rejected-quota", null, null, null,
      ]
    );
  } catch (e) {
    console.error("[ledger] failed to record rejected decision:", e.message);
  }
}

const GROUP_EXPRS = {
  key: { id: "apiKeyId", name: "apiKeyName" },
  model: { id: "model", name: "model" },
  provider: { id: "provider", name: "provider" },
  connection: { id: "connectionId", name: "connectionId" },
};

// Aggregate summary over the ledger. windowMs null = all time.
// Cost totals only ever sum rows whose price was known.
export async function getLedgerSummary({ windowMs = null, groupBy = "key" } = {}) {
  const db = await getAdapter();
  const expr = GROUP_EXPRS[groupBy] || GROUP_EXPRS.key;
  const since = windowMs ? new Date(Date.now() - windowMs).toISOString() : null;
  const where = since ? `WHERE ts >= ?` : "";
  const params = since ? [since] : [];
  const rows = db.all(
    `SELECT ${expr.id} AS groupId, ${expr.name} AS groupName,
       COUNT(*) AS requests,
       COALESCE(SUM(promptTokens), 0) AS promptTokens,
       COALESCE(SUM(completionTokens), 0) AS completionTokens,
       COALESCE(SUM(totalTokens), 0) AS totalTokens,
       COALESCE(SUM(CASE WHEN costKnown = 1 THEN cost ELSE 0 END), 0) AS costTotal,
       SUM(CASE WHEN costKnown = 1 THEN 1 ELSE 0 END) AS costKnownRequests,
       COALESCE(AVG(latencyMs), 0) AS avgLatencyMs
     FROM requestLedger ${where}
     GROUP BY ${expr.id}, ${expr.name}
     ORDER BY totalTokens DESC`,
    params
  );
  const totals = db.get(
    `SELECT COUNT(*) AS requests,
       COALESCE(SUM(promptTokens), 0) AS promptTokens,
       COALESCE(SUM(completionTokens), 0) AS completionTokens,
       COALESCE(SUM(totalTokens), 0) AS totalTokens,
       COALESCE(SUM(CASE WHEN costKnown = 1 THEN cost ELSE 0 END), 0) AS costTotal,
       SUM(CASE WHEN costKnown = 1 THEN 1 ELSE 0 END) AS costKnownRequests
     FROM requestLedger ${where}`,
    params
  );
  return { groupBy, since, groups: rows, totals };
}

// Fase 4 (13c): per-model aggregates over a window, for adaptive combo
// reordering. Two Fase 3 sources, because they see different things:
//   - routingDecisions attempts: EVERY try of a combo member, success
//     or failure — this is where a rotting member's failures live.
//   - requestLedger: completed requests only (a failed member that a
//     combo fell back from never completes, so it has no ledger row),
//     but it is the only source with real latencies for p50.
// Failure rate therefore comes from attempts when a model has any,
// else from ledger statuses; p50 always comes from the ledger.
export async function getLedgerStatsByModel(sinceIso) {
  const db = await getAdapter();
  const ledgerRows = db.all(
    `SELECT model, status, latencyMs FROM requestLedger WHERE ts >= ?`,
    [sinceIso]
  );
  const decisionRows = db.all(
    `SELECT reason FROM routingDecisions WHERE ts >= ?`,
    [sinceIso]
  );
  const byModel = new Map();
  const agg = (model) => {
    let a = byModel.get(model);
    if (!a) { a = { requests: 0, failures: 0, attempts: 0, attemptFailures: 0, latencies: [] }; byModel.set(model, a); }
    return a;
  };
  for (const r of ledgerRows) {
    if (!r.model) continue;
    const a = agg(r.model);
    a.requests += 1;
    if (r.status && r.status !== "ok") a.failures += 1;
    if (Number.isFinite(r.latencyMs)) a.latencies.push(r.latencyMs);
  }
  for (const r of decisionRows) {
    let reason = null;
    try { reason = parseJson(r.reason, null); } catch { reason = null; }
    for (const att of reason?.attempts || []) {
      const model = att.model || att.target;
      if (!model) continue;
      const a = agg(model);
      a.attempts += 1;
      if (att.outcome !== "success") a.attemptFailures += 1;
    }
  }
  for (const a of byModel.values()) {
    if (a.attempts > 0) {
      a.requests = a.attempts;
      a.failures = a.attemptFailures;
    }
    a.failRate = a.requests ? a.failures / a.requests : 0;
    a.latencies.sort((x, y) => x - y);
    a.p50 = a.latencies.length ? a.latencies[Math.floor((a.latencies.length - 1) / 2)] : null;
    delete a.latencies;
    delete a.attempts;
    delete a.attemptFailures;
  }
  return byModel;
}

export async function getRoutingDecisions({ limit = 50, apiKeyId = null } = {}) {
  const db = await getAdapter();
  const rows = apiKeyId
    ? db.all(`SELECT * FROM routingDecisions WHERE apiKeyId = ? ORDER BY id DESC LIMIT ?`, [apiKeyId, limit])
    : db.all(`SELECT * FROM routingDecisions ORDER BY id DESC LIMIT ?`, [limit]);
  return rows.map((r) => ({
    ...r,
    candidates: parseJson(r.candidates, []),
    reason: parseJson(r.reason, null),
    injections: parseJson(r.injections, []),
  }));
}

// Usage of one key since a point in time — the quota gate's only source.
export async function getKeyUsageSince(apiKeyId, sinceIso) {
  const db = await getAdapter();
  const row = db.get(
    `SELECT COUNT(*) AS requests, COALESCE(SUM(totalTokens), 0) AS tokens, MIN(ts) AS oldestTs
     FROM requestLedger WHERE apiKeyId = ? AND ts >= ?`,
    [apiKeyId, sinceIso]
  );
  return {
    requests: row?.requests || 0,
    tokens: row?.tokens || 0,
    oldestTs: row?.oldestTs || null,
  };
}

// ---------------------------------------------------------------------
// Fase 6: data for the compression measurement gate. Decision rows with
// their parsed reason (reason.compression carries the per-request
// measurement), plus the gate's own decision rows.
// ---------------------------------------------------------------------

export async function getCompressionDecisionRows(sinceIso, limit = 5000) {
  const db = await getAdapter();
  const rows = db.all(
    `SELECT comboName, latencyMs, reason FROM routingDecisions WHERE ts >= ? ORDER BY id DESC LIMIT ?`,
    [sinceIso, limit]
  );
  return rows.map((r) => {
    let reason = null;
    try { reason = parseJson(r.reason, null); } catch { reason = null; }
    return { comboName: r.comboName || null, latencyMs: r.latencyMs ?? null, reason };
  });
}

// A routingDecisions row for a compression-gate action (an engine was
// auto-disabled for a combo). Same precedent as recordRejectedDecision:
// a decision that consumed no upstream tokens gets a row of its own so
// the trail explains why later requests behave differently.
export async function recordGateDecision({ combo, engine, ts, samples, latencyDeltaPct, meanSavingPct, thresholds }) {
  try {
    const db = await getAdapter();
    db.run(
      `INSERT INTO routingDecisions(requestId, ts, apiKeyId, apiKeyName, requestedModel,
         comboName, strategy, candidates, selectedProvider, selectedModel,
         selectedConnectionId, reason, fallbacksTriggered, outcome, cacheHit, latencyMs, injections)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(), ts || new Date().toISOString(), null, null, null,
        combo || null, null, stringifyJson([]),
        null, null, null,
        stringifyJson({ type: "compression-gate", engine, samples, latencyDeltaPct, meanSavingPct, thresholds }),
        0, "gate-disabled", null, null, null,
      ]
    );
  } catch (e) {
    console.error("[ledger] failed to record gate decision:", e.message);
  }
}
