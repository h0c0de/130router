import { getProviderConnections, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil } from "open-sse/services/accountFallback.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getAntigravityQuotaCache, getAntigravityModelQuota } from "./antigravityQuota.js";
import * as log from "../utils/logger.js";
import { routableProofState } from "@/lib/probeEvidence.js";
import { noteRoutingSkip } from "@/lib/routingContext.js";
import { classifyFailure } from "@/lib/failureClass.js";
import { getBreakerConfig, breakerGate, claimHalfOpen, releaseHalfOpen, breakerFailurePatch, breakerSuccessPatch } from "@/lib/circuitBreaker.js";
import { getTierConfig, effectiveTier, TIER_RANK, tierFailurePatch, tierSuccessPatch } from "@/lib/healthTier.js";

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const requestedModel = options?.requestedModel || model;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          strictProxy: resolvedProxy.strictProxy === true,
        },
      };
    }

    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;

    // Filter out model-locked, excluded, and Antigravity quota-exhausted connections.
    let availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (isModelLockActive(c, model)) return false;
      const enabled = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && Array.isArray(enabled) && enabled.length && requestedModel && !enabled.includes(requestedModel)) return false;
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const connQuotas = antigravityQuotaCache.get(c.id);
        const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    // Fase 2 (lapisan-130): routable-proof gate. A connection with FRESH
    // failed probe evidence (canary/manual test, or a fallback-worthy
    // traffic failure) is not selected — a dead credential is found by
    // the probe, not by a user request. Fail-open valve: if EVERY
    // otherwise-available connection carries failed evidence, keep them
    // all rather than hard-downing the provider on a possibly wrong
    // probe; the runtime error machinery below still applies.
    if (availableConnections.length > 0) {
      const provenPool = availableConnections.filter(c => routableProofState(c) !== "failed");
      if (provenPool.length > 0) {
        const gated = availableConnections.length - provenPool.length;
        if (gated > 0) {
          log.info("AUTH", `${provider} | routable-proof gate: ${gated} connection(s) with fresh failed evidence skipped`);
          noteRoutingSkip({ reason: "probe-failed-evidence", provider, count: gated });
        }
        availableConnections = provenPool;
      } else {
        noteRoutingSkip({ reason: "probe-fail-open", provider, count: availableConnections.length });
        log.warn("AUTH", `${provider} | all ${availableConnections.length} available connection(s) have fresh failed probe evidence — failing open`);
      }
    }

    // Fase 4: circuit-breaker gate + health-tier ordering.
    // Breaker: a connection whose breaker is open (cooldown not yet
    // elapsed) is skipped; one whose cooldown HAS elapsed is a
    // half-open candidate and may be claimed for a single probe
    // attempt at selection time. Tiers: cooldown-tier connections are
    // excluded, then the pool is ordered clean-before-suspect (stable
    // sort — the existing priority order survives inside each tier).
    // Both gates share the probe gate's fail-open philosophy: if a
    // gate would empty the pool, the pool is kept and the skip is
    // recorded as a fail-open instead.
    if (availableConnections.length > 0) {
      const gateSettings = await getSettings();
      const breakerCfg = getBreakerConfig(gateSettings);
      const tierCfg = getTierConfig(gateSettings);
      const kept = [];
      let skippedOpen = 0;
      for (const c of availableConnections) {
        const verdict = breakerGate(c, Date.now(), breakerCfg);
        if (verdict === "skip") { skippedOpen++; continue; }
        if (verdict === "half-open") c.__halfOpen = true;
        kept.push(c);
      }
      if (skippedOpen > 0) {
        noteRoutingSkip({ reason: "circuit-open", provider, count: skippedOpen });
        // No fail-open valve here (unlike the probe gate): breaker
        // state is first-party evidence this process counted itself
        // seconds ago, and failing open on an open breaker would make
        // the breaker decorative for single-connection providers —
        // exactly the case it exists for. An emptied pool flows into
        // the normal all-unavailable handling below.
        availableConnections = kept;
      }
      const notCooling = availableConnections.filter(c => effectiveTier(c, Date.now(), tierCfg) !== "cooldown");
      if (notCooling.length > 0) {
        if (notCooling.length < availableConnections.length) {
          noteRoutingSkip({ reason: "tier-cooldown", provider, count: availableConnections.length - notCooling.length });
        }
        availableConnections = notCooling;
      } else if (availableConnections.length > 0) {
        noteRoutingSkip({ reason: "tier-fail-open", provider, count: availableConnections.length });
      }
      const nowForTier = Date.now();
      availableConnections = [...availableConnections].sort(
        (a, b) => (TIER_RANK[effectiveTier(a, nowForTier, tierCfg)] ?? 0) - (TIER_RANK[effectiveTier(b, nowForTier, tierCfg)] ?? 0)
      );
    }

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      const lockedConns = connections.filter(c => isModelLockActive(c, model));
      const expiries = lockedConns.map(c => getEarliestModelLockUntil(c)).filter(Boolean);
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const connQuotas = antigravityQuotaCache.get(c.id);
          const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
          const resetAt = quota?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;
      // Fase 4: round-robin spreads (LRU) only within the best health
      // tier present — suspect accounts are not rotated into while a
      // clean one exists.
      const tierCfgRR = getTierConfig(settings);
      const nowRR = Date.now();
      const bestRank = Math.min(...availableConnections.map(c => TIER_RANK[effectiveTier(c, nowRR, tierCfgRR)] ?? 0));
      const rrPool = availableConnections.filter(c => (TIER_RANK[effectiveTier(c, nowRR, tierCfgRR)] ?? 0) === bestRank);

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...rrPool].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...rrPool].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    // Fase 4: a half-open candidate selected for its single probe
    // attempt is claimed so parallel requests keep skipping it.
    if (connection?.__halfOpen) claimHalfOpen(connection.id);

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: resolvedProxy.strictProxy === true,
      },
      connectionId: connection.id,
      // Fase 2: per-connection custom headers for the executor layer
      customHeaders: connection.customHeaders || null,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, newBackoffLevel;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - Date.now();
    newBackoffLevel = 0;
  } else if (resetsAtMs && resetsAtMs > Date.now()) {
    shouldFallback = true;
    // Antigravity quota API provides exact per-model resetAt. Do not truncate it.
    cooldownMs = resolveProviderId(provider) === "antigravity"
      ? resetsAtMs - Date.now()
      : Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel, resolveProviderId(provider)));
  }
  // Fase 4: ONE failure classifier (src/lib/failureClass.js) feeds the
  // probe-evidence stamp, the circuit breaker and the health tiers.
  // Only classes that say something about the connection itself count
  // toward breaker/tier degradation — request-scoped client errors and
  // untestable providers never do.
  const failure = classifyFailure({ status, errorText, provider });
  const gateSettings = await getSettings().catch(() => null);
  const degradation = failure.counts && conn
    ? {
        ...breakerFailurePatch(conn, Date.now(), getBreakerConfig(gateSettings)),
        ...tierFailurePatch(conn, Date.now(), getTierConfig(gateSettings)),
      }
    : {};
  releaseHalfOpen(connectionId);

  if (!shouldFallback) {
    // No lock is written on this path (upstream behaviour), but a
    // counted failure still degrades breaker/tier state.
    if (Object.keys(degradation).length > 0) {
      await updateProviderConnection(connectionId, degradation).catch(() => {});
    }
    return { shouldFallback: false, cooldownMs: 0 };
  }

  const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Provider error";
  const lockUpdate = buildModelLockUpdate(githubResetAtMs ? null : model, cooldownMs);

  const trafficNow = new Date().toISOString();
  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    ...degradation,
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: trafficNow,
    backoffLevel: newBackoffLevel ?? backoffLevel,
    // Fase 2: a fallback-worthy traffic failure is routable-proof evidence too
    lastTested: trafficNow,
    lastProbeAt: trafficNow,
    lastProbeOk: false,
    lastProbeErrorClass: failure.class,
    lastProbeSource: "traffic"
  });

  const lockKey = Object.keys(lockUpdate)[0];
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  releaseHalfOpen(connectionId);
  // Fase 4: a real success also proves the connection for breaker/tier
  // purposes — either may hold state with no modelLock/testStatus left.
  const needsHealthReset = (conn.breakerFailures || 0) > 0 || conn.breakerState === "open"
    || (conn.healthTier && conn.healthTier !== "clean");
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0 && !needsHealthReset) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError && !needsHealthReset) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Fase 4: breaker/tier reset rides along with any clear write — a
  // success is a success even when another model stays locked.
  if (needsHealthReset) {
    Object.assign(clearObj, { ...breakerSuccessPatch(), ...tierSuccessPatch() });
  }

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    const trafficNow = new Date().toISOString();
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0,
      // Fase 2: a real routed success is the strongest routable proof
      lastTested: trafficNow,
      lastProbeAt: trafficNow,
      lastProbeOk: true,
      lastProbeErrorClass: null,
      lastProbeSource: "traffic"
    });
  }

  await updateProviderConnection(connectionId, clearObj);
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
