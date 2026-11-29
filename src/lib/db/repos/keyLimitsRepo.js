// Storage for per-API-key quota & rate limits (Fase 3, lapisan-130).
// One row per key in apiKeyLimits; absence of a row means unlimited.
// Every mutation is written to the Fase 1 config audit trail against the
// apiKeys table (limits are an attribute of the key), with changed column
// names prefixed "limits." — values themselves are plain ceilings, never
// credential material.

import { getAdapter } from "../driver.js";
import { recordConfigAudit } from "../configAudit.js";
import { KEY_LIMIT_FIELDS, keyLimitsFromRow } from "@/shared/utils/keyLimits.js";

export async function getKeyLimits(apiKeyId) {
  if (!apiKeyId) return keyLimitsFromRow(null);
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeyLimits WHERE apiKeyId = ?`, [apiKeyId]);
  return keyLimitsFromRow(row);
}

export async function updateKeyLimits(apiKeyId, patch) {
  const db = await getAdapter();
  const fields = KEY_LIMIT_FIELDS.filter((f) => f in (patch || {}));
  if (!apiKeyId || fields.length === 0) return getKeyLimits(apiKeyId);
  const now = new Date().toISOString();
  db.transaction(() => {
    const existing = db.get(`SELECT * FROM apiKeyLimits WHERE apiKeyId = ?`, [apiKeyId]);
    if (!existing) {
      const cols = ["apiKeyId", ...KEY_LIMIT_FIELDS, "budgetResetAt", "updatedAt"];
      const values = [apiKeyId, ...KEY_LIMIT_FIELDS.map((f) => patch[f] ?? null), null, now];
      db.run(`INSERT INTO apiKeyLimits(${cols.join(", ")}) VALUES(${cols.map(() => "?").join(", ")})`, values);
    } else {
      const sets = fields.map((f) => `${f} = ?`);
      db.run(
        `UPDATE apiKeyLimits SET ${sets.join(", ")}, updatedAt = ? WHERE apiKeyId = ?`,
        [...fields.map((f) => patch[f] ?? null), now, apiKeyId]
      );
    }
  });
  recordConfigAudit(db, {
    table: "apiKeys",
    rowId: apiKeyId,
    action: "update",
    changedColumns: fields.map((f) => `limits.${f}`),
  });
  return getKeyLimits(apiKeyId);
}

// Manual budget reset: every budget window now starts at this moment.
export async function resetKeyBudget(apiKeyId) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  db.transaction(() => {
    const existing = db.get(`SELECT * FROM apiKeyLimits WHERE apiKeyId = ?`, [apiKeyId]);
    if (!existing) {
      db.run(`INSERT INTO apiKeyLimits(apiKeyId, budgetResetAt, updatedAt) VALUES(?, ?, ?)`, [apiKeyId, now, now]);
    } else {
      db.run(`UPDATE apiKeyLimits SET budgetResetAt = ?, updatedAt = ? WHERE apiKeyId = ?`, [now, now, apiKeyId]);
    }
  });
  recordConfigAudit(db, {
    table: "apiKeys",
    rowId: apiKeyId,
    action: "update",
    changedColumns: ["limits.budgetResetAt"],
  });
  return getKeyLimits(apiKeyId);
}
