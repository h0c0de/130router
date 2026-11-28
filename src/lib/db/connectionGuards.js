// Connection identity guards (Fase 2, lapisan-130).
//
// Fase 2 turns two silent traps into loud, typed errors at the repo
// layer (the API layer maps them to HTTP 409):
//
//  1. NAME COLLISIONS. A connection name must be unique across ALL
//     providers (case-insensitive, whitespace-normalized). Before Fase 2
//     the dedupe was per-provider and, for callers that did not pass
//     allowOverwrite: false, a collision silently overwrote the stored
//     credential. Identity matches (the same OAuth account re-logging
//     in, the same apikey row being refreshed) are still updates of the
//     same row — the guard only fires when a DIFFERENT row owns the
//     name. Pre-existing duplicates in imported data are grandfathered:
//     the guard governs new writes and renames, never rewrites history.
//
//  2. PREFIX COLLISIONS. The prefix that namespaces a provider's models
//     (`prefix/model`) historically lived in two places — providerNodes
//     .prefix and, mirrored, connection.providerSpecificData.prefix —
//     with no uniqueness check anywhere, while the router resolves a
//     prefix by first match. A prefix must now be:
//       - well-formed (validatePrefixOrThrow),
//       - not a reserved built-in provider id/alias (the router refuses
//         to resolve node prefixes that shadow built-ins, so accepting
//         one would create a prefix that can never route),
//       - unique across nodes and across connections of OTHER providers.
//     Connections sharing one provider (a key pool on one compatible
//     node) legitimately share that provider's prefix, and a connection
//     may always carry its own node's prefix.
//
// Custom-header validation also lives here (re-exported from the
// dependency-free open-sse util) so repos validate at write time with
// the exact rules the executor re-checks at request time.

import { parseJson } from "./helpers/jsonCol.js";
import { AI_PROVIDERS } from "@/shared/constants/providers.js";
export { validateCustomHeaders } from "open-sse/utils/customHeaders.js";

// ---------------------------------------------------------------- names

export function normalizeConnectionNameKey(name) {
  if (typeof name !== "string") return null;
  const key = name.trim().replace(/\s+/g, " ").toLowerCase();
  return key.length > 0 ? key : null;
}

function nameConflictError(existing, attemptedName) {
  const err = new Error(
    `A connection named "${existing.name}" already exists (id ${existing.id}, provider "${existing.provider}"). ` +
    `Connection names must be globally unique in 130router; rename "${attemptedName}" or update the existing connection instead.`
  );
  err.code = "PROVIDER_NAME_CONFLICT";
  err.existingId = existing.id;
  err.existingName = existing.name;
  return err;
}

// Throws PROVIDER_NAME_CONFLICT when a row other than `excludeId` owns
// the (normalized) name. `db` is the synchronous adapter used in repos.
export function assertConnectionNameAvailable(db, name, { excludeId = null } = {}) {
  const key = normalizeConnectionNameKey(name);
  if (!key) return;
  const rows = db.all(`SELECT id, name, provider FROM providerConnections`);
  for (const row of rows) {
    if (excludeId && row.id === excludeId) continue;
    if (normalizeConnectionNameKey(row.name) === key) {
      throw nameConflictError(row, name);
    }
  }
}

// -------------------------------------------------------------- prefixes

const PREFIX_FORMAT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function validatePrefixOrThrow(prefix) {
  if (typeof prefix !== "string" || !PREFIX_FORMAT_RE.test(prefix.trim())) {
    const err = new Error(
      `Invalid provider prefix ${JSON.stringify(prefix)}: use 1-64 chars of letters, digits, "-" or "_", starting with a letter or digit.`
    );
    err.code = "PROVIDER_PREFIX_INVALID";
    throw err;
  }
  return prefix.trim();
}

let _reservedPrefixes = null;
export function getReservedPrefixes() {
  if (_reservedPrefixes) return _reservedPrefixes;
  const set = new Set(["xmtp"]); // local alias in sse/services/model.js
  for (const [id, entry] of Object.entries(AI_PROVIDERS || {})) {
    set.add(id.toLowerCase());
    if (entry?.alias) set.add(String(entry.alias).toLowerCase());
    for (const a of entry?.aliases || []) set.add(String(a).toLowerCase());
  }
  _reservedPrefixes = set;
  return set;
}

// The explicit prefix a connection carries (mirrored from its node for
// compatible providers), or null.
export function effectiveConnectionPrefix(conn) {
  const p = conn?.providerSpecificData?.prefix;
  return typeof p === "string" && p.trim().length > 0 ? p.trim() : null;
}

function prefixConflictError(prefix, ownerDescription) {
  const err = new Error(
    `Provider prefix "${prefix}" is already used by ${ownerDescription}. ` +
    `Prefixes namespace model ids (prefix/model) and must be unique in 130router.`
  );
  err.code = "PROVIDER_PREFIX_CONFLICT";
  err.prefix = prefix;
  return err;
}

// Throws PROVIDER_PREFIX_CONFLICT when `prefix` is reserved or owned by
// a node / a connection of another provider. Self-references that are
// legitimate (a connection carrying its own node's prefix; sibling keys
// on the same provider) are allowed via the self* parameters.
export function assertPrefixAvailable(db, prefix, { selfConnectionId = null, selfNodeId = null, selfProviderId = null } = {}) {
  const clean = validatePrefixOrThrow(prefix);
  const key = clean.toLowerCase();

  if (getReservedPrefixes().has(key)) {
    throw prefixConflictError(clean, "a built-in provider (reserved prefix)");
  }

  const nodes = db.all(`SELECT id, name, data FROM providerNodes`);
  for (const node of nodes) {
    const nodePrefix = parseJson(node.data, {})?.prefix;
    if (typeof nodePrefix !== "string" || nodePrefix.trim().toLowerCase() !== key) continue;
    if (selfNodeId && node.id === selfNodeId) continue;
    if (selfProviderId && node.id === selfProviderId) continue; // the connection's own node
    throw prefixConflictError(clean, `provider node "${node.name || node.id}"`);
  }

  const conns = db.all(`SELECT id, provider, name, data FROM providerConnections`);
  for (const row of conns) {
    if (selfConnectionId && row.id === selfConnectionId) continue;
    const connPrefix = effectiveConnectionPrefix({ providerSpecificData: parseJson(row.data, {})?.providerSpecificData });
    if (!connPrefix || connPrefix.toLowerCase() !== key) continue;
    if (selfProviderId && row.provider === selfProviderId) continue; // sibling key on same provider
    if (selfNodeId && row.provider === selfNodeId) continue; // connection of the node being written
    throw prefixConflictError(clean, `connection "${row.name || row.id}" (provider "${row.provider}")`);
  }
  return clean;
}
