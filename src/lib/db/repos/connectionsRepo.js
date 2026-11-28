import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { encryptSecretsInObject, decryptSecretsInObject, encryptField } from "../encryption.js";
import {
  assertConnectionNameAvailable,
  assertPrefixAvailable,
  normalizeConnectionNameKey,
  validateCustomHeaders,
} from "../connectionGuards.js";
import { recordConfigAudit } from "../configAudit.js";

const OPTIONAL_FIELDS = [
  "displayName", "email", "globalPriority", "defaultModel",
  "accessToken", "refreshToken", "expiresAt", "tokenType",
  "scope", "projectId", "apiKey", "testStatus",
  "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn", "errorCode",
  "consecutiveUseCount", "idToken", "lastRefreshAt",
  // Fase 2: per-connection custom headers + routable-proof evidence
  "customHeaders",
  "lastProbeAt", "lastProbeOk", "lastProbeModel", "lastProbeErrorClass",
  "lastProbeLatencyMs", "lastProbeSource",
];

const MODEL_LOCK_PREFIX = "modelLock_";

function resetHealthStateOnActivation(existing, patch) {
  if (patch?.testStatus !== "active") return patch;

  const normalized = {
    ...patch,
    testStatus: "active",
    lastError: Object.hasOwn(patch, "lastError") ? patch.lastError : null,
    lastErrorAt: Object.hasOwn(patch, "lastErrorAt") ? patch.lastErrorAt : null,
    errorCode: null,
    rateLimitedUntil: null,
    backoffLevel: 0,
  };

  for (const key of Object.keys(existing || {})) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) normalized[key] = null;
  }

  return normalized;
}

function rowToConn(row) {
  if (!row) return null;
  // Fase 1: credential fields inside the data blob are stored enc:v1:
  // encrypted — decrypt transparently so callers keep seeing plaintext.
  const extra = decryptSecretsInObject(parseJson(row.data, {}));
  return {
    ...extra,
    id: row.id,
    provider: row.provider,
    authType: row.authType,
    name: row.name,
    email: row.email,
    priority: row.priority,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function connToRow(c) {
  const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
  // Fase 2: encrypt EVERY customHeaders value explicitly. The generic
  // Fase 1 walk only encrypts values whose field name looks secret; a
  // header value can be a credential under an innocuous name
  // (e.g. "X-Custom-Auth"), so header values are encrypted by position.
  // encryptField is idempotent, and decryption is prefix-driven, so
  // this stays transparent to readers.
  if (rest.customHeaders && typeof rest.customHeaders === "object" && !Array.isArray(rest.customHeaders)) {
    const encryptedHeaders = {};
    for (const [k, v] of Object.entries(rest.customHeaders)) {
      encryptedHeaders[k] = typeof v === "string" ? encryptField(v) : v;
    }
    rest.customHeaders = encryptedHeaders;
  }
  return {
    id,
    provider,
    authType,
    name: name ?? null,
    email: email ?? null,
    priority: priority ?? null,
    isActive: isActive === false ? 0 : 1,
    data: stringifyJson(encryptSecretsInObject(rest)),
    createdAt,
    updatedAt,
  };
}

function upsert(db, c) {
  const r = connToRow(c);
  db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider=excluded.provider, authType=excluded.authType, name=excluded.name,
       email=excluded.email, priority=excluded.priority, isActive=excluded.isActive,
       data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.provider, r.authType, r.name, r.email, r.priority, r.isActive, r.data, r.createdAt, r.updatedAt]
  );
}

function deriveConnectionName(data, fallbackName) {
  if (data.provider === "github") {
    return data.providerSpecificData?.githubLogin
      || data.providerSpecificData?.githubEmail
      || data.email
      || data.providerSpecificData?.githubName
      || fallbackName;
  }
  return fallbackName;
}

export async function getProviderConnections(filter = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (filter.provider) { where.push("provider = ?"); params.push(filter.provider); }
  if (filter.isActive !== undefined) { where.push("isActive = ?"); params.push(filter.isActive ? 1 : 0); }
  const sql = `SELECT * FROM providerConnections${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  const rows = db.all(sql, params);
  const list = rows.map(rowToConn);
  list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
  return list;
}

export async function getProviderConnectionById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
  return rowToConn(row);
}

// Internal sync reorder — must be called INSIDE a transaction.
//
// Normalizes priorities to a contiguous 1..N after a DELETE or an explicit
// reorder, so gaps don't accumulate over time.
//
// Deliberately NOT called on insert: a new connection already gets
// MAX(priority)+1, which sorts after every existing row, so the order is
// identical with or without the rewrite. Skipping it there is what makes
// import O(1) per key instead of O(pool) — see createProviderConnection.
function reorderInTx(db, providerId) {
  const list = db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [providerId]).map(rowToConn);
  list.sort((a, b) => {
    const pDiff = (a.priority || 0) - (b.priority || 0);
    if (pDiff !== 0) return pDiff;
    return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
  });
  list.forEach((c, i) => {
    const want = i + 1;
    if ((c.priority || 0) !== want) {
      db.run(`UPDATE providerConnections SET priority = ? WHERE id = ?`, [want, c.id]);
    }
  });
}

export async function createProviderConnection(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  // Fase 2: validate per-connection custom headers once, up front.
  const input = data && data.customHeaders !== undefined && data.customHeaders !== null
    ? { ...data, customHeaders: validateCustomHeaders(data.customHeaders) }
    : (data || {});
  let result;
  let auditAction = "create";

  db.transaction(() => {
    // apikey connections are deduped by name and need only the current max
    // priority, so query for those directly instead of loading the whole pool
    // (O(pool) per key — the other half of the import cost in #4311). The oauth
    // branch below still scans, because its identity rules compare fields
    // inside providerSpecificData and have no single-column equivalent.
    const isApikey = input.authType === "apikey" && !!input.name;
    const all = isApikey
      ? db.all(
          `SELECT * FROM providerConnections WHERE provider = ? AND authType = ? AND name = ?`,
          [input.provider, "apikey", input.name]
        ).map(rowToConn)
      : db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [input.provider]).map(rowToConn);
    const poolSize = isApikey
      ? db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [input.provider])?.n ?? all.length
      : all.length;

    let existing = null;
    if (input.authType === "oauth" && input.email) {
      const incomingUsername = input.providerSpecificData?.username;
      const incomingWs = input.providerSpecificData?.chatgptAccountId;
      existing = all.find(c => {
        if (c.authType !== "oauth" || c.email !== input.email) return false;

        // Codex/OpenAI can issue multiple OAuth grants for the same email.
        // Refresh tokens are rotated single-use; collapsing a new login onto an
        // existing bare-email row overwrites the first account's token pair and
        // makes it look "invalid" after adding a second account. Only update an
        // existing Codex row when both rows expose the same ChatGPT account ID.
        if (input.provider === "codex") {
          const existingWs = c.providerSpecificData?.chatgptAccountId;
          return !!incomingWs && !!existingWs && incomingWs === existingWs;
        }

        // Workspace providers use workspace ID when both sides have it
        const existingWs = c.providerSpecificData?.chatgptAccountId;
        if (incomingWs && existingWs) return incomingWs === existingWs;
        if (incomingWs && !existingWs) return false;
        if (!incomingWs && existingWs) return false;
        // Non-workspace providers: match on (email + username) so cross-IdP
        // accounts don't overwrite each other. Require username on both sides
        // — if only one side has it, treat as a distinct identity rather than
        // collapsing onto the bare-email fallback (which would re-introduce
        // the cross-IdP overwrite).
        const existingUsername = c.providerSpecificData?.username;
        if (incomingUsername && existingUsername) {
          return incomingUsername === existingUsername;
        }
        if (incomingUsername || existingUsername) return false;
        return true;
      });
    } else if (input.authType === "apikey" && input.name) {
      existing = all.find(c => c.authType === "apikey" && c.name === input.name);
    }
    // access_token: never dedup — user manages duplicates manually

    if (existing) {
      // Fase 2: an identity match may refresh its own row, but it may not
      // take a name owned by a DIFFERENT connection.
      if (input.name && normalizeConnectionNameKey(input.name) !== normalizeConnectionNameKey(existing.name)) {
        assertConnectionNameAvailable(db, input.name, { excludeId: existing.id });
      }
      // Name collision on an apikey connection used to silently replace the
      // stored apiKey, so a script that reused names ("Key 1", "Key 2", …)
      // destroyed existing pool entries with no 409 and no warning. Callers that
      // genuinely mean "update this one" pass allowOverwrite; everyone else gets
      // a typed error naming the row that would have been replaced. #4311
      if (input.allowOverwrite === false) {
        const err = new Error(
          `A connection named "${existing.name}" already exists for provider "${input.provider}". ` +
          `Pass allowOverwrite: true to replace it.`
        );
        err.code = "PROVIDER_NAME_CONFLICT";
        err.existingId = existing.id;
        err.existingName = existing.name;
        throw err;
      }
      const normalized = resetHealthStateOnActivation(existing, data);
      const merged = { ...existing, ...normalized, updatedAt: now };
      upsert(db, merged);
      auditAction = "update";
      result = merged;
      return;
    }

    let connectionName = input.name || null;
    if (!connectionName && (input.authType === "oauth" || input.authType === "access_token")) {
      connectionName = deriveConnectionName(input, input.email || `Account ${poolSize + 1}`);
    }
    // Fase 2: new connection names are globally unique, and an explicit
    // provider prefix must be well-formed and unique. Pre-existing rows
    // are grandfathered — these guards only gate new writes.
    if (connectionName) assertConnectionNameAvailable(db, connectionName, {});
    const incomingPrefix = input.providerSpecificData?.prefix;
    if (typeof incomingPrefix === "string" && incomingPrefix.trim().length > 0) {
      assertPrefixAvailable(db, incomingPrefix, { selfProviderId: input.provider });
    }

    let connectionPriority = input.priority;
    if (!connectionPriority) {
      // MAX(priority)+1 in SQL rather than a reduce over the loaded pool: the
      // apikey path no longer has the whole pool in memory, and the aggregate
      // is served by the index instead of a row scan. #4311
      const maxRow = db.get(`SELECT MAX(priority) AS m FROM providerConnections WHERE provider = ?`, [input.provider]);
      connectionPriority = (maxRow?.m || 0) + 1;
    }

    const conn = {
      id: uuidv4(),
      provider: input.provider,
      authType: input.authType || "oauth",
      name: connectionName,
      priority: connectionPriority,
      isActive: input.isActive !== undefined ? input.isActive : true,
      createdAt: now,
      updatedAt: now,
    };
    for (const f of OPTIONAL_FIELDS) {
      if (data[f] !== undefined && data[f] !== null) conn[f] = data[f];
    }
    if (input.providerSpecificData && Object.keys(input.providerSpecificData).length > 0) {
      conn.providerSpecificData = input.providerSpecificData;
    }
    if (input.email !== undefined) conn.email = input.email;

    upsert(db, conn);
    auditAction = "create";
    // No reorderInTx here. `conn.priority` is already MAX(priority)+1, so the
    // row sorts last and the resulting order is what reorderInTx would have
    // produced anyway. The rewrite cost ~2N statements per insert — O(pool) —
    // which made a 5k-key import O(n*m): ~25M statements at a 5k pool, and it
    // serialized every parallel writer on the same transaction. #4311
    result = conn;
  });

  if (result) {
    recordConfigAudit(db, {
      table: "providerConnections",
      rowId: result.id,
      action: auditAction,
      changedColumns: Object.keys(input || {}).filter((k) => k !== "allowOverwrite"),
    });
  }
  return result;
}

// Critical: OAuth refresh token race — atomic merge inside transaction
export async function updateProviderConnection(id, data) {
  const db = await getAdapter();
  // Fase 2: validate per-connection custom headers once, up front.
  const input = data && data.customHeaders !== undefined && data.customHeaders !== null
    ? { ...data, customHeaders: validateCustomHeaders(data.customHeaders) }
    : (data || {});
  let result;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
    if (!row) { result = null; return; }
    const existing = rowToConn(row);
    const normalized = resetHealthStateOnActivation(existing, input);
    const merged = { ...existing, ...normalized, updatedAt: new Date().toISOString() };
    // Fase 2 guards: renames and prefix changes must stay globally unique.
    if (input.name !== undefined && input.name !== null
        && normalizeConnectionNameKey(input.name) !== normalizeConnectionNameKey(existing.name)) {
      assertConnectionNameAvailable(db, input.name, { excludeId: id });
    }
    const newPrefix = input.providerSpecificData?.prefix;
    const oldPrefix = existing.providerSpecificData?.prefix;
    if (typeof newPrefix === "string" && newPrefix.trim().length > 0 && newPrefix !== oldPrefix) {
      assertPrefixAvailable(db, newPrefix, { selfConnectionId: id, selfProviderId: existing.provider });
    }
    upsert(db, merged);
    if (input.priority !== undefined) reorderInTx(db, existing.provider);
    result = merged;
  });
  if (result) {
    recordConfigAudit(db, {
      table: "providerConnections",
      rowId: id,
      action: "update",
      changedColumns: Object.keys(input || {}),
    });
  }
  return result;
}

export async function deleteProviderConnection(id) {
  const db = await getAdapter();
  let ok = false;
  db.transaction(() => {
    const row = db.get(`SELECT provider FROM providerConnections WHERE id = ?`, [id]);
    if (!row) return;
    db.run(`DELETE FROM providerConnections WHERE id = ?`, [id]);
    reorderInTx(db, row.provider);
    ok = true;
  });
  if (ok) {
    recordConfigAudit(db, { table: "providerConnections", rowId: id, action: "delete", changedColumns: [] });
  }
  return ok;
}

export async function deleteProviderConnectionsByProvider(providerId) {
  const db = await getAdapter();
  const before = db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [providerId]);
  db.run(`DELETE FROM providerConnections WHERE provider = ?`, [providerId]);
  const n = before?.n || 0;
  if (n > 0) {
    recordConfigAudit(db, { table: "providerConnections", rowId: providerId, action: "delete", changedColumns: ["provider"] });
  }
  return n;
}

export async function reorderProviderConnections(providerId) {
  const db = await getAdapter();
  db.transaction(() => reorderInTx(db, providerId));
  recordConfigAudit(db, { table: "providerConnections", rowId: providerId, action: "update", changedColumns: ["priority"] });
}

export async function cleanupProviderConnections() {
  const db = await getAdapter();
  const fieldsToCheck = [
    "displayName", "email", "globalPriority", "defaultModel",
    "accessToken", "refreshToken", "expiresAt", "tokenType",
    "scope", "projectId", "apiKey", "testStatus",
    "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn",
    "consecutiveUseCount",
    // Fase 2
    "customHeaders",
    "lastProbeAt", "lastProbeOk", "lastProbeModel", "lastProbeErrorClass",
    "lastProbeLatencyMs", "lastProbeSource",
  ];
  let cleaned = 0;
  db.transaction(() => {
    const rows = db.all(`SELECT * FROM providerConnections`);
    for (const row of rows) {
      const conn = rowToConn(row);
      let dirty = false;
      for (const f of fieldsToCheck) {
        if (conn[f] === null || conn[f] === undefined) {
          if (f in conn) { delete conn[f]; cleaned++; dirty = true; }
        }
      }
      if (conn.providerSpecificData && Object.keys(conn.providerSpecificData).length === 0) {
        delete conn.providerSpecificData;
        cleaned++;
        dirty = true;
      }
      if (dirty) upsert(db, conn);
    }
  });
  if (cleaned > 0) {
    recordConfigAudit(db, { table: "providerConnections", rowId: null, action: "update", changedColumns: ["data"] });
  }
  return cleaned;
}
