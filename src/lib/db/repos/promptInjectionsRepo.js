// Prompt-injection rules (Fase 5, lapisan-130): storage, versioning,
// audit, and the hot-path resolver.
//
// One row per rule in promptInjections. At most ONE active rule per
// (targetType, targetId) — 9pro's "one injection per target" rule — so a
// stack is always global + key + model/combo, never two of a kind.
// `version` starts at 1 and increments on every update; routingDecisions
// records (id, version) per request, which is what makes the A/B lab
// (plan item 16b) readable from the ledger.
//
// Every mutation writes a Fase 1 config-audit row against the
// promptInjections table. The audit representation of a rule replaces
// its content with a sha256 fingerprint + length (see configAudit.js),
// so the full prompt text never lands in the audit trail — the prompt
// book (item 15) proves WHAT changed and WHEN without leaking the text.
//
// Resolution is cached per process (rules change rarely, requests are
// hot): a 30 s TTL snapshot, invalidated immediately on any mutation
// through this repo — the 9pro hot-path snapshot pattern.

import { randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";
import { recordConfigAudit } from "../configAudit.js";
import { composeInjectionStack } from "@/lib/promptInjection.js";

const RULES_CACHE_TTL_MS = 30 * 1000;
if (!global._promptInjectionRulesCache) {
  global._promptInjectionRulesCache = { rules: null, ts: 0 };
}
const rulesCache = global._promptInjectionRulesCache;

function invalidateRulesCache() {
  rulesCache.rules = null;
  rulesCache.ts = 0;
}

function rowToRule(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    targetType: row.targetType,
    targetId: row.targetId ?? null,
    mode: row.mode || "prepend",
    content: row.content,
    version: row.version ?? 1,
    isActive: row.isActive !== 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listPromptInjections({ includeInactive = true } = {}) {
  const db = await getAdapter();
  const rows = includeInactive
    ? db.all(`SELECT * FROM promptInjections ORDER BY createdAt ASC`)
    : db.all(`SELECT * FROM promptInjections WHERE isActive != 0 ORDER BY createdAt ASC`);
  return rows.map(rowToRule);
}

export async function getPromptInjectionById(id) {
  if (!id) return null;
  const db = await getAdapter();
  return rowToRule(db.get(`SELECT * FROM promptInjections WHERE id = ?`, [id]));
}

// The active rule for one target, if any (uniqueness is enforced here).
export async function getActiveInjectionForTarget(targetType, targetId) {
  const db = await getAdapter();
  const row =
    targetType === "global"
      ? db.get(
          `SELECT * FROM promptInjections WHERE targetType = 'global' AND isActive != 0 LIMIT 1`
        )
      : db.get(
          `SELECT * FROM promptInjections WHERE targetType = ? AND targetId = ? AND isActive != 0 LIMIT 1`,
          [targetType, targetId]
        );
  return rowToRule(row);
}

export async function createPromptInjection(input) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  const rule = {
    id: randomUUID(),
    name: input.name,
    targetType: input.targetType,
    targetId: input.targetType === "global" ? null : input.targetId,
    mode: input.mode || "prepend",
    content: input.content,
    version: 1,
    isActive: input.isActive !== false,
    createdAt: now,
    updatedAt: now,
  };
  db.run(
    `INSERT INTO promptInjections(id, name, targetType, targetId, mode, content, version, isActive, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      rule.id, rule.name, rule.targetType, rule.targetId, rule.mode,
      rule.content, rule.version, rule.isActive ? 1 : 0,
      rule.createdAt, rule.updatedAt,
    ]
  );
  recordConfigAudit(db, {
    table: "promptInjections",
    rowId: rule.id,
    action: "create",
    changedColumns: ["name", "targetType", "targetId", "mode", "content", "version", "isActive"],
  });
  invalidateRulesCache();
  return rule;
}

const UPDATABLE_FIELDS = ["name", "targetType", "targetId", "mode", "content", "isActive"];

// Every update bumps the version: the version is the identity the
// routing decisions cite, so a silent in-place edit would make the
// prompt book lie about which text produced an agent's behaviour.
export async function updatePromptInjection(id, patch) {
  const db = await getAdapter();
  const existing = await getPromptInjectionById(id);
  if (!existing) return null;
  const fields = UPDATABLE_FIELDS.filter((f) => f in (patch || {}));
  if (fields.length === 0) return existing;
  const now = new Date().toISOString();
  const next = { ...existing };
  for (const f of fields) next[f] = patch[f];
  if (next.targetType === "global") next.targetId = null;
  db.run(
    `UPDATE promptInjections
     SET name = ?, targetType = ?, targetId = ?, mode = ?, content = ?,
         isActive = ?, version = version + 1, updatedAt = ?
     WHERE id = ?`,
    [
      next.name, next.targetType, next.targetId, next.mode, next.content,
      next.isActive ? 1 : 0, now, id,
    ]
  );
  recordConfigAudit(db, {
    table: "promptInjections",
    rowId: id,
    action: "update",
    changedColumns: [...fields, "version"],
  });
  invalidateRulesCache();
  return getPromptInjectionById(id);
}

export async function deletePromptInjection(id) {
  const db = await getAdapter();
  const existing = await getPromptInjectionById(id);
  if (!existing) return false;
  db.run(`DELETE FROM promptInjections WHERE id = ?`, [id]);
  recordConfigAudit(db, {
    table: "promptInjections",
    rowId: id,
    action: "delete",
    changedColumns: ["name", "targetType", "targetId", "mode", "content", "version", "isActive"],
  });
  invalidateRulesCache();
  return true;
}

// Active rules, cached per process. The cache is the ONLY read path the
// request hot path uses; management reads above always hit the DB.
export async function getCachedInjectionRules() {
  const now = Date.now();
  if (rulesCache.rules && now - rulesCache.ts < RULES_CACHE_TTL_MS) {
    return rulesCache.rules;
  }
  const rules = await listPromptInjections({ includeInactive: false });
  rulesCache.rules = rules;
  rulesCache.ts = now;
  return rules;
}

// Resolve the ordered injection stack for one routed attempt.
// Fail-safe: any failure resolves to an empty stack (no injection),
// never to a broken request.
export async function resolveInjectionStack(ctx = {}) {
  try {
    const rules = await getCachedInjectionRules();
    return composeInjectionStack(rules, ctx);
  } catch (e) {
    console.error("[promptInjection] resolve failed:", e.message);
    return [];
  }
}
