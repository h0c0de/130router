import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings, getApiKeyByKey } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { runWithRoutingContext, newRoutingContext, noteRoutingRequest, noteRoutingAttempt, noteRoutingSelected, getRoutingContext } from "@/lib/routingContext.js";
import { classifyFailure } from "@/lib/failureClass.js";
import { extractClientSessionId, affinityKey, getAffinityPin, setAffinityPin, clearAffinityPin, sessionHash } from "@/lib/sessionAffinity.js";
import { checkKeyQuota, acquireConcurrency, releaseConcurrencyByRequest, quotaDeniedResponse } from "../services/quota.js";
import { recordRejectedDecision } from "@/lib/db/repos/ledgerRepo.js";
import { resolveInjectionStack } from "@/lib/db/repos/promptInjectionsRepo.js";
import { resolveCompressionConfig } from "@/lib/compressionRuntime.js";
import { refreshModelCapsFromSettings, applyCapsOverride } from "@/lib/modelCaps.js";
import { comboContextWindow } from "@/lib/comboContext.js";
import { getComboByName } from "@/lib/db/repos/combosRepo.js";
import { bodyHasImages, stripImagesToText } from "@/lib/visionRouting.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";

// Fase 3: wrap a combo member call so its outcome lands in the routing
// context as an attempt (the combo layer itself only sees Responses).
function trackAttempt(fn) {
  return async (b, m, ...rest) => {
    const result = await fn(b, m, ...rest);
    noteRoutingAttempt({
      target: m,
      outcome: result?.ok ? "success" : "error",
      status: result?.status ?? null,
      // Fase 4: every attempt carries its failure class into the decision
      errorClass: result?.ok ? null : classifyFailure({ status: result?.status ?? null, errorText: result?.error ?? null }).class,
    });
    return result;
  };
}
import { resolveSmartChoice } from "../services/systemoneRouter.js";

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  // Fase 3: one routing context per request (ledger + routingDecisions),
  // and the lifecycle of the key's concurrency slot: released here for
  // non-streaming outcomes, released at ledger-write time for streams.
  const routingCtx = newRoutingContext();
  let response;
  try {
    response = await runWithRoutingContext(routingCtx, () => handleChatImpl(request, clientRawRequest, routingCtx));
  } catch (e) {
    if (routingCtx.quotaAcquired) releaseConcurrencyByRequest(routingCtx.requestId);
    throw e;
  }
  if (routingCtx.quotaAcquired) {
    const ct = response?.headers?.get?.("content-type") || "";
    if (!ct.includes("text/event-stream")) releaseConcurrencyByRequest(routingCtx.requestId);
  }
  return response;
}

async function handleChatImpl(request, clientRawRequest = null, routingCtx = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: modelStr, contextMarker } = stripModelContextMarker(body.model);
  if (contextMarker) body.model = modelStr;
  if (modelStr) noteRoutingRequest({ requestedModel: modelStr });

  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;
  // Fase 4 (13b): connection-level affinity keys off the CLIENT-DECLARED
  // session marker only (header/body) — never the derived fallbacks
  // above, which can change per request and would pin nothing real.
  const clientSessionId = extractClientSessionId(clientRawRequest?.headers, body);
  if (clientSessionId) noteRoutingRequest({ clientSessionId });

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Per-key access control: a restricted key may call only its listed combos and
  // models. Checked once on the requested target, before bypass, combo expansion
  // and any credential lookup; an allowed combo grants the members it routes to.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  // Fase 3: per-key quota & rate-limit gate — after authentication and
  // the access-list check, before bypass, combo expansion and any
  // credential lookup, so a rejected request never touches a provider.
  // Keys without configured limits pass exactly as before.
  if (apiKey && routingCtx) {
    const keyRecord = await getApiKeyByKey(apiKey).catch(() => null);
    if (keyRecord) {
      noteRoutingRequest({ apiKeyId: keyRecord.id, apiKeyName: keyRecord.name || null });
      const verdict = await checkKeyQuota(keyRecord);
      if (!verdict.allowed) {
        await recordRejectedDecision({ apiKeyId: keyRecord.id, apiKeyName: keyRecord.name || null, requestedModel: modelStr, verdict });
        return quotaDeniedResponse(verdict);
      }
      if (verdict.limits?.limitConcurrency != null) {
        if (!acquireConcurrency(keyRecord.id, routingCtx.requestId, verdict.limits.limitConcurrency)) {
          const concVerdict = {
            allowed: false, limit: "limitConcurrency",
            used: verdict.concurrency ?? null, cap: verdict.limits.limitConcurrency,
            retryAfterSec: 5,
            reason: `API key "${keyRecord.name || keyRecord.id}" exceeded limitConcurrency (${verdict.limits.limitConcurrency} in flight)`,
          };
          await recordRejectedDecision({ apiKeyId: keyRecord.id, apiKeyName: keyRecord.name || null, requestedModel: modelStr, verdict: concVerdict });
          return quotaDeniedResponse(concVerdict);
        }
        routingCtx.quotaAcquired = true;
      }
    }
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));
    const visionRoute = await applyVisionRouting(body, augmentedModels, modelStr, settings, comboModels);

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: trackAttempt((b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
        }),
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body: visionRoute.body,
      models: visionRoute.models,
      handleSingleModel: withCapacityAdapterStripping(
        trackAttempt((b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey)),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
    });
  }

  // Fase 4 (11): Combos-Only mode — the endpoint serves combo models
  // only; a raw provider/model target is rejected with a clear error.
  // Default off (settings.combosOnly); combo members still reach
  // handleSingleModelChat below this gate, so combos keep working.
  if (settings.combosOnly) {
    log.warn("CHAT", `Combos-Only: raw model "${modelStr}" rejected`);
    return errorResponse(HTTP_STATUS.FORBIDDEN, `Combos-Only mode is on: only combo models are served; "${modelStr}" is not a combo`);
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        trackAttempt((b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey)),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null);
}

// Fase 7 (22): vision routing for combo requests. If the request body
// carries images and the combo declares a vision pin
// (settings.comboStrategies[<combo>].visionPin = "provider/model"), the
// pin is tried first. With no pin and NO member able to see, image
// parts are rewritten to text markers here — a text-only model never
// receives a raw image payload. Mixed combos are left alone: chatCore's
// per-attempt modality strip protects the text-only attempts while the
// vision members still receive the images. Fail-open throughout.
async function applyVisionRouting(body, models, comboName, settings, declaredModels) {
  try {
    if (!bodyHasImages(body)) return { body, models };
    const pin = settings?.comboStrategies?.[comboName]?.visionPin;
    if (typeof pin === "string" && pin.includes("/")) {
      noteRoutingRequest({ vision: { action: "pin", pin, combo: comboName } });
      return { body, models: [pin, ...models.filter((m) => m !== pin)] };
    }
    // Vision capability is judged on the combo's DECLARED members, not
    // the capacity-adapter-augmented list: the upstream adapter silently
    // appends a vision-capable rescue model to image requests, and
    // judging the augmented list would make this layer (and its
    // decision record) never fire. With no pin and no declared vision
    // member, the declared composition governs — images are reduced to
    // text markers here, for every attempt.
    const anyVision = (declaredModels || models || []).some((m) => {
      if (typeof m !== "string") return false;
      const idx = m.indexOf("/");
      if (idx <= 0) return false;
      const provider = m.slice(0, idx);
      const model = m.slice(idx + 1);
      const caps = applyCapsOverride(getCapabilitiesForModel(provider, model), provider, model);
      return caps?.vision === true;
    });
    if (!anyVision) {
      const { body: stripped, replaced } = stripImagesToText(body);
      if (replaced > 0) {
        noteRoutingRequest({ vision: { action: "strip", replaced, combo: comboName } });
        return { body: stripped, models };
      }
    }
  } catch { /* fail-open — vision routing must never break a request */ }
  return { body, models };
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, requestedModel = null) {
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));
      const visionRoute = await applyVisionRouting(body, augmentedModels, modelStr, chatSettings, comboModels);

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: trackAttempt((b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
          }),
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body: visionRoute.body,
        models: visionRoute.models,
        handleSingleModel: withCapacityAdapterStripping(
          trackAttempt((b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey)),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;
  noteRoutingRequest({ candidates: [`${provider}/${model}`] });

  // Fase 4 (13b): session affinity — if this session already has a pin
  // for this target, prefer that connection (every selection gate still
  // applies; the pin is a preference, not a bypass). The pin is dropped
  // the moment the pinned connection fails, and refreshed on success.
  const routingCtxNow = getRoutingContext();
  const affKey = affinityKey(routingCtxNow?.apiKeyId, `${provider}/${model}`, routingCtxNow?.clientSessionId || null);
  let pinnedConnectionId = affKey ? getAffinityPin(affKey) : null;
  if (pinnedConnectionId) {
    noteRoutingRequest({
      affinityConnectionId: pinnedConnectionId,
      affinitySessionHash: sessionHash(routingCtxNow?.clientSessionId),
      affinityPinned: true,
    });
  }

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { requestedModel: requestedModel || model, preferredConnectionId: pinnedConnectionId || undefined });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Fase 5: resolve this attempt's prompt-injection stack (global
    // → per-key → per-model → per-combo, max 3 layers). Resolved per
    // attempt, so when a combo fails over to another member the model
    // target is re-matched; per-key rules therefore follow the caller
    // across model changes. Applied inside chatCore to the translated
    // body; an empty stack changes nothing.
    const injectionStack = await resolveInjectionStack({
      apiKeyId: routingCtxNow?.apiKeyId || null,
      comboName: routingCtxNow?.comboName || null,
      modelStr,
      provider,
      model,
    });

    // Use shared chatCore
    const chatSettings = await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    // Fase 6: per-combo compression & cache config (default: everything
    // OFF — resolveCompressionConfig returns null unless the combo opted
    // in via settings.compression130). Applied inside chatCore on the
    // final translated body, after the Fase 5 injection stack.
    const compression130 = resolveCompressionConfig(chatSettings, routingCtxNow?.comboName || null);
    // Fase 7 (21+23): history capacity budget for this attempt — the
    // combo's declared effective window (Fase 4 item 13, override-aware
    // via modelCaps) or, for a direct model, its own context window.
    // chatCore trims whole tool-call units to this budget as a safety
    // net; no budget resolvable → no trimming, behavior unchanged.
    refreshModelCapsFromSettings(chatSettings);
    let capacity130 = null;
    try {
      let budget = null;
      const comboNameForBudget = routingCtxNow?.comboName || null;
      if (comboNameForBudget) {
        const combo = await getComboByName(comboNameForBudget).catch(() => null);
        if (combo) budget = comboContextWindow(combo).effective;
      }
      if (!Number.isFinite(budget)) {
        const caps = applyCapsOverride(getCapabilitiesForModel(provider, model), provider, model);
        budget = caps?.contextWindow;
      }
      if (Number.isFinite(budget) && budget > 0) capacity130 = { budgetTokens: Math.floor(budget) };
    } catch { /* fail-open */ }
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: chatSettings.customPrompt || "",
      promptInjections: injectionStack,
      compression130,
      capacity130,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });

    if (result.success) {
      if (affKey) {
        setAffinityPin(affKey, credentials.connectionId);
        noteRoutingRequest({ affinityConnectionId: credentials.connectionId, affinitySessionHash: sessionHash(routingCtxNow?.clientSessionId) });
      }
      noteRoutingSelected({ provider, model, connectionId: credentials.connectionId });
      noteRoutingAttempt({ target: `${provider}/${model}`, provider, model, connectionId: credentials.connectionId, connectionName: credentials.connectionName, outcome: "success" });
      return result.response;
    }
    // Fase 4 (9): classify the failure ONCE here — the class is recorded
    // on the attempt (→ routingDecisions) and decides whether failing
    // over is even sensible. Request-scoped client errors (class
    // "client") are handed back as-is: another account would fail the
    // same way, and cooling a healthy credential helps no one.
    //
    // First-byte rule: failover is only ever decided HERE, on an error
    // result from handleChatCore — i.e. before any response bytes are
    // committed to the client. A stream that dies after its first byte
    // lives inside result.response on the success path above and never
    // re-enters this loop, so a second provider can never append a
    // duplicate answer to a half-delivered stream.
    const failure = classifyFailure({ status: result.status, errorText: result.error, provider });
    noteRoutingAttempt({ target: `${provider}/${model}`, provider, model, connectionId: credentials.connectionId, connectionName: credentials.connectionName, outcome: "error", status: result.status ?? null, errorClass: failure.class });
    if (pinnedConnectionId && credentials.connectionId === pinnedConnectionId) {
      clearAffinityPin(affKey);
      pinnedConnectionId = null;
    }

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback && failure.fallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    noteRoutingSelected({ provider, model, connectionId: credentials.connectionId });
    return result.response;
  }
}
