import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { recordConfigAudit } from "../configAudit.js";

function rowToCombo(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    models: parseJson(row.models, []),
    contextWindowMode: row.contextWindowMode || "min",
    contextWindowCustom: Number.isFinite(row.contextWindowCustom) ? row.contextWindowCustom : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function getCombos() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM combos ORDER BY createdAt ASC`);
  return rows.map(rowToCombo);
}

export async function getComboById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM combos WHERE id = ?`, [id]);
  return rowToCombo(row);
}

export async function getComboByName(name) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM combos WHERE name = ?`, [name]);
  return rowToCombo(row);
}

export async function createCombo(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  const combo = {
    id: uuidv4(),
    name: data.name,
    kind: data.kind || null,
    models: data.models || [],
    contextWindowMode: ["min", "max", "custom"].includes(data.contextWindowMode) ? data.contextWindowMode : "min",
    contextWindowCustom: Number.isFinite(data.contextWindowCustom) && data.contextWindowCustom > 0 ? Math.floor(data.contextWindowCustom) : null,
    createdAt: now,
    updatedAt: now,
  };
  db.run(
    `INSERT INTO combos(id, name, kind, models, contextWindowMode, contextWindowCustom, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    [combo.id, combo.name, combo.kind, stringifyJson(combo.models), combo.contextWindowMode, combo.contextWindowCustom, combo.createdAt, combo.updatedAt]
  );
  recordConfigAudit(db, {
    table: "combos",
    rowId: combo.id,
    action: "create",
    changedColumns: ["name", "kind", "models", "contextWindowMode", "contextWindowCustom"],
  });
  return combo;
}

export async function updateCombo(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM combos WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToCombo(row), ...data, updatedAt: new Date().toISOString() };
    if (merged.contextWindowMode !== undefined && !["min", "max", "custom"].includes(merged.contextWindowMode)) merged.contextWindowMode = "min";
    if (merged.contextWindowCustom !== undefined && !(Number.isFinite(merged.contextWindowCustom) && merged.contextWindowCustom > 0)) merged.contextWindowCustom = null;
    db.run(
      `UPDATE combos SET name = ?, kind = ?, models = ?, contextWindowMode = ?, contextWindowCustom = ?, updatedAt = ? WHERE id = ?`,
      [merged.name, merged.kind, stringifyJson(merged.models || []), merged.contextWindowMode || "min", merged.contextWindowCustom ?? null, merged.updatedAt, id]
    );
    result = merged;
  });
  if (result) {
    recordConfigAudit(db, {
      table: "combos",
      rowId: id,
      action: "update",
      changedColumns: Object.keys(data || {}),
    });
  }
  return result;
}

export async function deleteCombo(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM combos WHERE id = ?`, [id]);
  const ok = (res?.changes ?? 0) > 0;
  if (ok) {
    recordConfigAudit(db, { table: "combos", rowId: id, action: "delete", changedColumns: [] });
  }
  return ok;
}
