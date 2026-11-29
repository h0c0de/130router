// ⚠️ AGENT/DEV: Bump this by +1 EVERY TIME you change the schema below
// (add/remove/alter a table, column, or index in TABLES). It drives the
// pre-change safety backup in migrate.js: when the stored version is lower,
// one lightweight DB backup is taken before applying schema changes. Forgetting
// to bump only skips that backup — it does NOT break the additive auto-sync.
export const SCHEMA_VERSION = 6;

export const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 30000000;
PRAGMA cache_size = -64000;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`;

// Declarative current schema. Used by syncSchemaFromTables() to
// auto-add missing tables/columns/indexes after versioned migrations.
// For destructive changes (drop/rename/type-change), write a migration file.
export const TABLES = {
  _meta: {
    columns: {
      key: "TEXT PRIMARY KEY",
      value: "TEXT NOT NULL",
    },
  },
  settings: {
    columns: {
      id: "INTEGER PRIMARY KEY CHECK (id = 1)",
      data: "TEXT NOT NULL",
    },
  },
  providerConnections: {
    columns: {
      id: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      authType: "TEXT NOT NULL",
      name: "TEXT",
      email: "TEXT",
      priority: "INTEGER",
      isActive: "INTEGER DEFAULT 1",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider)",
      "CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority)",
    ],
  },
  providerNodes: {
    columns: {
      id: "TEXT PRIMARY KEY",
      type: "TEXT",
      name: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type)"],
  },
  proxyPools: {
    columns: {
      id: "TEXT PRIMARY KEY",
      isActive: "INTEGER DEFAULT 1",
      testStatus: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus)",
    ],
  },
  apiKeys: {
    columns: {
      id: "TEXT PRIMARY KEY",
      key: "TEXT UNIQUE NOT NULL",
      name: "TEXT",
      machineId: "TEXT",
      isActive: "INTEGER DEFAULT 1",
      createdAt: "TEXT NOT NULL",
      // Per-key access control. Additive columns, picked up by
      // syncSchemaFromTables() on boot; existing rows read as unrestricted (0).
      accessRestricted: "INTEGER DEFAULT 0",
      accessAllow: "TEXT",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key)"],
  },
  combos: {
    columns: {
      id: "TEXT PRIMARY KEY",
      name: "TEXT UNIQUE NOT NULL",
      kind: "TEXT",
      models: "TEXT NOT NULL",
      // Fase 4 (lapisan-130): declared context-window mode for the
      // combo (min|max|custom) + the custom value. Additive columns,
      // picked up by syncSchemaFromTables() on boot; existing rows
      // read as mode "min" (the safe default).
      contextWindowMode: "TEXT DEFAULT 'min'",
      contextWindowCustom: "INTEGER",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name)"],
  },
  config_audit_log: {
    // Fase 1 (lapisan-130): one row per configuration mutation, written by
    // configAudit.js. changed_columns holds field NAMES only and row_hash
    // is a sha256 over a redacted row representation — no credential
    // material is ever stored in this table.
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      ts: "TEXT NOT NULL",
      actor: "TEXT",
      table_name: "TEXT NOT NULL",
      row_id: "TEXT",
      action: "TEXT NOT NULL",
      changed_columns: "TEXT",
      row_hash: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_cal_ts ON config_audit_log(ts DESC)",
      "CREATE INDEX IF NOT EXISTS idx_cal_table ON config_audit_log(table_name)",
    ],
  },
  requestLedger: {
    // Fase 3 (lapisan-130): per-caller ledger — one row per completed
    // request, written next to usageHistory by usageRepo. apiKeyId /
    // apiKeyName identify the caller; the key VALUE is never stored here.
    // cost is NULL whenever no pricing is known for provider+model
    // (costKnown = 0) — an unknown price is never presented as 0 cost.
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      requestId: "TEXT NOT NULL",
      ts: "TEXT NOT NULL",
      apiKeyId: "TEXT",
      apiKeyName: "TEXT",
      endpoint: "TEXT",
      requestedModel: "TEXT",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      promptTokens: "INTEGER DEFAULT 0",
      completionTokens: "INTEGER DEFAULT 0",
      totalTokens: "INTEGER DEFAULT 0",
      cachedTokens: "INTEGER",
      cost: "REAL",
      costKnown: "INTEGER DEFAULT 0",
      latencyMs: "INTEGER",
      status: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rl_ts ON requestLedger(ts DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rl_key ON requestLedger(apiKeyId, ts DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rl_provider ON requestLedger(provider)",
      "CREATE INDEX IF NOT EXISTS idx_rl_model ON requestLedger(model)",
      "CREATE INDEX IF NOT EXISTS idx_rl_req ON requestLedger(requestId)",
    ],
  },
  routingDecisions: {
    // Fase 3 (lapisan-130): one row per authenticated request explaining
    // the route — candidates considered (in try order), the selected
    // provider/model/connection, and a structured JSON reason (strategy,
    // per-attempt outcomes, probe-gate skips, affinity). Shares its
    // requestId with the requestLedger row of the same request.
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      requestId: "TEXT NOT NULL",
      ts: "TEXT NOT NULL",
      apiKeyId: "TEXT",
      apiKeyName: "TEXT",
      requestedModel: "TEXT",
      comboName: "TEXT",
      strategy: "TEXT",
      candidates: "TEXT",
      selectedProvider: "TEXT",
      selectedModel: "TEXT",
      selectedConnectionId: "TEXT",
      reason: "TEXT",
      fallbacksTriggered: "INTEGER DEFAULT 0",
      outcome: "TEXT",
      cacheHit: "INTEGER",
      // Fase 5 (lapisan-130): the prompt-injection stack applied to this
      // request, as JSON [{id, name, version, targetType}] — identities
      // only, never prompt text. NULL on rows written before Fase 5.
      injections: "TEXT",
      latencyMs: "INTEGER",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rd2_ts ON routingDecisions(ts DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd2_req ON routingDecisions(requestId)",
      "CREATE INDEX IF NOT EXISTS idx_rd2_key ON routingDecisions(apiKeyId, ts DESC)",
    ],
  },
  apiKeyLimits: {
    // Fase 3 (lapisan-130): per-key token budgets & rate limits. No row
    // (or an all-NULL row) = unlimited, which is the inherited behaviour
    // for every pre-existing key. budgetResetAt moves the start of every
    // budget window forward (manual budget reset).
    columns: {
      apiKeyId: "TEXT PRIMARY KEY",
      tokenBudget24h: "INTEGER",
      tokenBudget7d: "INTEGER",
      tokenBudget30d: "INTEGER",
      tokenBudgetAllTime: "INTEGER",
      limitRpm: "INTEGER",
      limitTpm: "INTEGER",
      limitRph: "INTEGER",
      limitRpd: "INTEGER",
      limitConcurrency: "INTEGER",
      budgetResetAt: "TEXT",
      updatedAt: "TEXT NOT NULL",
    },
  },
  promptInjections: {
    // Fase 5 (lapisan-130): versioned system-prompt injection rules —
    // the owner's own texts, one active rule per target
    // (global | apiKey | model | combo). version increments on every
    // update; routingDecisions cites (id, version) per request.
    columns: {
      id: "TEXT PRIMARY KEY",
      name: "TEXT NOT NULL",
      targetType: "TEXT NOT NULL",
      targetId: "TEXT",
      mode: "TEXT DEFAULT 'prepend'",
      content: "TEXT NOT NULL",
      version: "INTEGER DEFAULT 1",
      isActive: "INTEGER DEFAULT 1",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pi_target ON promptInjections(targetType, targetId)",
      "CREATE INDEX IF NOT EXISTS idx_pi_active ON promptInjections(isActive)",
    ],
  },
  kv: {
    columns: {
      scope: "TEXT NOT NULL",
      key: "TEXT NOT NULL",
      value: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (scope, key)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope)"],
  },
  usageHistory: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      apiKey: "TEXT",
      endpoint: "TEXT",
      promptTokens: "INTEGER DEFAULT 0",
      completionTokens: "INTEGER DEFAULT 0",
      cost: "REAL DEFAULT 0",
      status: "TEXT",
      tokens: "TEXT",
      meta: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider)",
      "CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model)",
      "CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId)",
    ],
  },
  usageDaily: {
    columns: {
      dateKey: "TEXT PRIMARY KEY",
      data: "TEXT NOT NULL",
    },
  },
  requestDetails: {
    columns: {
      id: "TEXT PRIMARY KEY",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      status: "TEXT",
      data: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider)",
      "CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model)",
      "CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId)",
    ],
  },
};

export function buildCreateTableSql(name, def) {
  const cols = Object.entries(def.columns).map(([k, v]) => `${k} ${v}`);
  if (def.primaryKey) cols.push(def.primaryKey);
  return `CREATE TABLE IF NOT EXISTS ${name} (${cols.join(", ")})`;
}
