// Per-request routing context (Fase 3, lapisan-130).
//
// One AsyncLocalStorage context per authenticated inference request,
// created in the chat handler and annotated as the request flows through
// the layers that know WHY a route was chosen:
//
//   chat handler     → requested model, combo name, per-model attempts
//   combo service    → candidate list (in try order), strategy, affinity
//   single-model     → selected provider/model/connection, account attempts
//   credential pick  → connections skipped by the Fase 2 probe gate
//
// When the request finishes, the usage-recording point
// (usageRepo.saveRequestUsage) reads the context and persists it as a
// routingDecisions row next to the ledger row, sharing one requestId.
// Every helper here is fail-safe: annotating a decision must never break
// the request it describes, so all note* functions swallow errors.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const als = new AsyncLocalStorage();

export function newRoutingContext(init = {}) {
  return {
    requestId: randomUUID(),
    startedAt: Date.now(),
    requestedModel: null,
    apiKeyId: null,
    apiKeyName: null,
    comboName: null,
    strategy: null,
    candidates: [],
    attempts: [],
    skipped: [],
    affinityModel: null,
    clientSessionId: null,
    affinityConnectionId: null,
    affinitySessionHash: null,
    affinityPinned: false,
    selectedProvider: null,
    selectedModel: null,
    selectedConnectionId: null,
    quotaAcquired: false,
    // Fase 5: injection stack applied to the final attempt
    // ([{id, name, version, targetType}]), set by chatCore.
    injections: null,
    // Fase 6: compression/cache measurement for the final attempt
    // ({engines, tokensBefore, tokensAfter, processMs, cacheHit, ...}),
    // set by chatCore's compression pipeline.
    compression: null,
    // Fase 7: history capacity adapter outcome (item 21) and vision
    // routing action (item 22) for this request.
    capacity: null,
    vision: null,
    ...init,
  };
}

export function runWithRoutingContext(ctx, fn) {
  return als.run(ctx, fn);
}

export function getRoutingContext() {
  return als.getStore() || null;
}

function mutate(fn) {
  try {
    const ctx = als.getStore();
    if (ctx) fn(ctx);
  } catch {
    /* annotation only — never break the request */
  }
}

export function noteRoutingRequest(patch) {
  mutate((ctx) => Object.assign(ctx, patch));
}

export function noteRoutingCombo({ comboName, strategy, candidates, affinityModel = null }) {
  mutate((ctx) => {
    if (comboName) ctx.comboName = comboName;
    if (strategy) ctx.strategy = strategy;
    if (Array.isArray(candidates) && candidates.length) ctx.candidates = [...candidates];
    if (affinityModel) ctx.affinityModel = affinityModel;
  });
}

export function noteRoutingAttempt(attempt) {
  mutate((ctx) => {
    ctx.attempts.push({
      target: attempt.target || null,
      provider: attempt.provider || null,
      model: attempt.model || null,
      connectionId: attempt.connectionId || null,
      connectionName: attempt.connectionName || null,
      outcome: attempt.outcome || "error",
      status: attempt.status ?? null,
      errorClass: attempt.errorClass ?? null,
    });
  });
}

export function noteRoutingSkip(skip) {
  mutate((ctx) => {
    ctx.skipped.push({
      reason: skip.reason || "skipped",
      provider: skip.provider || null,
      count: skip.count ?? null,
    });
  });
}

export function noteRoutingSelected({ provider, model, connectionId }) {
  mutate((ctx) => {
    if (provider) ctx.selectedProvider = provider;
    if (model) ctx.selectedModel = model;
    if (connectionId) ctx.selectedConnectionId = connectionId;
  });
}

// Build the structured reason object stored on the routingDecisions row.
// Pure function of the context (+ final outcome), unit-testable.
export function buildRoutingReason(ctx, outcome) {
  if (!ctx) {
    return { type: "direct", note: "no routing context (non-chat handler)" };
  }
  const failedAttempts = (ctx.attempts || []).filter((a) => a.outcome !== "success");
  let type;
  if (ctx.affinityModel && failedAttempts.length === 0) type = "affinity";
  else if (failedAttempts.length > 0) type = "failover";
  else if (ctx.comboName) type = `combo-${ctx.strategy || "fallback"}`;
  else type = "direct";
  return {
    type,
    strategy: ctx.strategy || null,
    comboName: ctx.comboName || null,
    affinityModel: ctx.affinityModel || null,
    // Fase 4: connection-level session affinity (13b) — which connection
    // the session was pinned to, identified by a hash of the session id
    // (the raw session id is never persisted).
    affinity: ctx.affinityConnectionId
      ? { connectionId: ctx.affinityConnectionId, sessionHash: ctx.affinitySessionHash || null, pinned: !!ctx.affinityPinned }
      : null,
    injections: ctx.injections || null,
    compression: ctx.compression || null,
    capacity: ctx.capacity || null,
    vision: ctx.vision || null,
    attempts: ctx.attempts || [],
    skipped: ctx.skipped || [],
    outcome: outcome || null,
  };
}
