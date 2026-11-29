// Config audit trail + configuration snapshot hash (Fase 1, lapisan-130)
//
// Pattern follows OmniRoute's config_audit_log: every mutation of a
// configuration table that flows through the repo layer writes one row
// here. The trail NEVER contains credential material: changed_columns
// holds field NAMES only, and row_hash is a sha256 over a redacted
// representation of the row (credential strings replaced by a truncated
// hash of their stored form — see encryption.js redactSecretsInObject).
//
// This module takes the adapter as an argument instead of importing
// driver.js, so repos and migrate.js can use it without import cycles.

import { parseJson, stringifyJson } from "./helpers/jsonCol.js";
import { redactSecretsInObject, hashRedactedValue } from "./encryption.js";

export const CONFIG_TABLES = ["providerConnections", "combos", "settings", "apiKeys", "promptInjections"];

// Build the redacted, hashable representation of one stored row.
function redactedRowRepresentation(table, row) {
  if (!row) return null;
  if (table === "providerConnections") {
    const { data, ...cols } = row;
    return { ...cols, data: redactSecretsInObject(parseJson(data, {})) };
  }
  if (table === "settings") {
    const { data, ...cols } = row;
    return { ...cols, data: redactSecretsInObject(parseJson(data, {})) };
  }
  if (table === "apiKeys") {
    // The router's own API keys stay plaintext at rest (auth is an
    // exact-match lookup on this column), but the audit trail still only
    // ever sees a fingerprint of the key, never the key itself.
    const { key, ...cols } = row;
    return { ...cols, key: key ? `sha256:${hashRedactedValue(key).slice(0, 16)}` : key };
  }
  if (table === "promptInjections") {
    // Fase 5: the prompt book records that a rule changed — never the
    // prompt text itself. Content is represented by a truncated sha256
    // fingerprint plus its length.
    const { content, ...cols } = row;
    return {
      ...cols,
      content:
        typeof content === "string"
          ? `sha256:${hashRedactedValue(content).slice(0, 16)}:len${content.length}`
          : content,
    };
  }
  // combos (and anything else): no credential columns.
  return row;
}

function fetchRow(db, table, rowId) {
  if (rowId == null) return null;
  try {
    return db.get(`SELECT * FROM ${table} WHERE id = ?`, [rowId]) || null;
  } catch {
    return null;
  }
}

// sha256 over the redacted representation of one row (null when absent,
// e.g. after a delete — the absence itself is the recorded state).
export function configRowHash(db, table, rowId) {
  const row = fetchRow(db, table, rowId);
  if (!row) return null;
  return hashRedactedValue(redactedRowRepresentation(table, row));
}

// sha256 over the redacted representations of ALL configuration rows.
// Any config change — via API, import, or direct DB edit — moves this
// hash, which is what the hourly hash alarm (plan item 2b) compares.
export function computeConfigSnapshotHash(db) {
  const parts = [];
  for (const table of CONFIG_TABLES) {
    let rows = [];
    try {
      rows = db.all(`SELECT * FROM ${table} ORDER BY 1`);
    } catch {
      rows = [];
    }
    parts.push(`${table}:${JSON.stringify(rows.map((r) => redactedRowRepresentation(table, r)))}`);
  }
  return hashRedactedValue(parts.join("|"));
}

// Write one audit row. Failures are logged loudly but never break the
// mutation that triggered them — a broken audit table must not take
// provider management down with it.
export function recordConfigAudit(db, { table, rowId = null, action, changedColumns = [], actor = "app" }) {
  try {
    db.run(
      `INSERT INTO config_audit_log(ts, actor, table_name, row_id, action, changed_columns, row_hash)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
      [
        new Date().toISOString(),
        actor,
        table,
        rowId != null ? String(rowId) : null,
        action,
        stringifyJson(changedColumns || []),
        action === "delete" ? null : configRowHash(db, table, rowId),
      ]
    );
  } catch (e) {
    console.error(`[configAudit] failed to record ${action} on ${table}: ${e.message}`);
  }
}

// Record a full-config snapshot as an audit row (taken at boot after the
// encryption sweep, and callable on demand). Returns the hash.
export function recordConfigSnapshot(db, actor = "system") {
  try {
    const hash = computeConfigSnapshotHash(db);
    db.run(
      `INSERT INTO config_audit_log(ts, actor, table_name, row_id, action, changed_columns, row_hash)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
      [new Date().toISOString(), actor, "*", null, "snapshot", stringifyJson([]), hash]
    );
    return hash;
  } catch (e) {
    console.error(`[configAudit] snapshot failed: ${e.message}`);
    return null;
  }
}
