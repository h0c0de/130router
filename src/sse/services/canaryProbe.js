// Canary probe scheduler (Fase 2, lapisan-130).
//
// Periodically runs the cheapest built-in connection test (the same
// testSingleConnection the dashboard's Test button uses — /models-style
// probes and minimal OAuth checks, ~0 tokens) for every ACTIVE
// connection, so routable-proof evidence (lastProbeOk/lastProbeAt/...)
// stays fresh and dead credentials are found by the probe instead of by
// a user request at the worst moment.
//
// Discipline mirrors backgroundTokenRefresh: fail-open everywhere (a
// probe failure never breaks the scheduler or the app), idempotent
// start, and a globalThis-held state object so the custom-server and
// Next-bootstrap start paths cannot double-schedule in one process.
//
// Configuration (settings win over env):
//   settings.canaryProbe.enabled          (default false)
//   settings.canaryProbe.intervalMinutes  (default 360, min 15)
//   env CANARY_PROBE_ENABLED=1, CANARY_PROBE_INTERVAL_MINUTES
// A round can also be triggered on demand via POST /api/providers/probe
// or by calling runCanaryProbeRound() — the manual trigger works even
// while the scheduler is disabled.

import * as log from "../utils/logger.js";
import { classifyProbeError } from "../../lib/probeEvidence.js";

const TICK_MS = 60 * 1000;
const INITIAL_DELAY_MS = 45 * 1000;
const PROBE_CONCURRENCY = 3;
const PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_INTERVAL_MINUTES = 360;
const MIN_INTERVAL_MINUTES = 15;

const state = (globalThis.__r130CanaryProbe ??= {
  started: false,
  timer: null,
  initialTimer: null,
  tickRunning: false,
  roundRunning: false,
  lastRunAt: 0,
  lastRound: null,
});

function isTruthyEnv(value) {
  if (value == null || value === "") return false;
  const v = String(value).trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function isNonServerRuntime() {
  if (typeof window !== "undefined") return true;
  const phase = process.env.NEXT_PHASE || "";
  if (phase === "phase-production-build" || phase === "phase-export" || phase === "phase-static") return true;
  if (process.env.NEXT_RUNTIME === "edge") return true;
  return false;
}

async function loadLocalDb() {
  try {
    return await import("@/lib/localDb");
  } catch {
    return await import("../../lib/localDb.js");
  }
}

export async function resolveCanaryConfig() {
  let settings = null;
  try {
    const { getSettings } = await loadLocalDb();
    settings = await getSettings();
  } catch { /* env-only config */ }
  const fromSettings = settings?.canaryProbe || {};
  // Precedence: an explicitly-set env var wins over settings (the settings
  // DEFAULT always carries enabled:false, which must not veto the env —
  // that veto is what silently disabled the scheduler in the first f2
  // playground runs). Settings win over the built-in defaults.
  const envEnabled = process.env.CANARY_PROBE_ENABLED;
  const enabled = envEnabled != null && envEnabled !== ""
    ? isTruthyEnv(envEnabled)
    : (typeof fromSettings.enabled === "boolean" ? fromSettings.enabled : false);
  const envInterval = process.env.CANARY_PROBE_INTERVAL_MINUTES;
  const rawInterval = Number(
    envInterval != null && envInterval !== ""
      ? envInterval
      : (fromSettings.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES)
  );
  const intervalMinutes = Number.isFinite(rawInterval) && rawInterval > 0
    ? Math.max(MIN_INTERVAL_MINUTES, Math.floor(rawInterval))
    : DEFAULT_INTERVAL_MINUTES;
  return { enabled, intervalMinutes };
}

// Run one full probe round over all active connections. Bounded
// concurrency so a large pool never floods upstreams; each individual
// test is the cheapest check that provider type supports.
export async function runCanaryProbeRound({ source = "canary" } = {}) {
  if (state.roundRunning) {
    return { skipped: true, reason: "round-in-progress", lastRound: state.lastRound };
  }
  state.roundRunning = true;
  const startedAt = new Date().toISOString();
  try {
    const { getProviderConnections, updateProviderConnection } = await loadLocalDb();
    const { testSingleConnection } = await import("@/app/api/providers/[id]/test/testUtils.js");
    const connections = await getProviderConnections({ isActive: true });
    const results = [];
    let cursor = 0;
    // A single hanging upstream (dead endpoint, stuck OAuth refresh) must
    // never stall the whole round: race each test against a hard timeout
    // and record the timeout itself as network-class evidence.
    const probeOne = async (conn) => {
      let timer;
      try {
        return await Promise.race([
          testSingleConnection(conn.id, { source }),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Canary probe timed out after ${PROBE_TIMEOUT_MS}ms`)),
              PROBE_TIMEOUT_MS
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const recordTimeoutEvidence = async (conn) => {
      try {
        const now = new Date().toISOString();
        await updateProviderConnection(conn.id, {
          testStatus: "error",
          lastError: `Canary probe timed out after ${PROBE_TIMEOUT_MS}ms`,
          lastTested: now,
          lastProbeAt: now,
          lastProbeOk: false,
          lastProbeErrorClass: "network",
          lastProbeLatencyMs: PROBE_TIMEOUT_MS,
          lastProbeSource: source,
        });
      } catch {}
    };
    const worker = async () => {
      while (cursor < connections.length) {
        const conn = connections[cursor++];
        try {
          const r = await probeOne(conn);
          results.push({
            id: conn.id,
            name: conn.name || conn.email || conn.id,
            provider: conn.provider,
            ok: !!r.valid,
            errorClass: r.valid ? null : (r.errorClass || classifyProbeError(null, r.error)),
            latencyMs: typeof r.latencyMs === "number" ? r.latencyMs : null,
          });
        } catch (e) {
          const timedOut = /timed out after/.test(e?.message || "");
          if (timedOut) await recordTimeoutEvidence(conn);
          results.push({
            id: conn.id,
            name: conn.name || conn.email || conn.id,
            provider: conn.provider,
            ok: false,
            errorClass: timedOut ? "network" : classifyProbeError(null, e?.message),
            latencyMs: null,
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, connections.length || 1) }, worker));

    const byClass = {};
    let routable = 0;
    for (const r of results) {
      if (r.ok) routable++;
      else byClass[r.errorClass || "unknown"] = (byClass[r.errorClass || "unknown"] || 0) + 1;
    }
    const summary = {
      startedAt,
      finishedAt: new Date().toISOString(),
      source,
      total: results.length,
      routable,
      failed: results.length - routable,
      byClass,
      results,
    };
    state.lastRound = summary;
    state.lastRunAt = Date.now();
    log.info("CANARY", `probe round done: ${routable}/${results.length} routable, failed by class ${JSON.stringify(byClass)}`);
    return summary;
  } finally {
    state.roundRunning = false;
  }
}

async function tick() {
  if (state.tickRunning) return;
  state.tickRunning = true;
  try {
    const cfg = await resolveCanaryConfig();
    if (!cfg.enabled) return;
    if (Date.now() - state.lastRunAt < cfg.intervalMinutes * 60 * 1000) return;
    await runCanaryProbeRound({ source: "canary" });
  } catch (e) {
    log.warn("CANARY", `tick failed: ${e?.message || e}`);
  } finally {
    state.tickRunning = false;
  }
}

export function startCanaryProbe() {
  if (state.started) return;
  if (isNonServerRuntime()) return;
  state.started = true;
  state.initialTimer = setTimeout(() => { tick().catch(() => {}); }, INITIAL_DELAY_MS);
  state.initialTimer?.unref?.();
  state.timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
  state.timer?.unref?.();
  log.info("CANARY", "canary probe scheduler started (self-gating on settings/env; default disabled)");
}

export function stopCanaryProbe() {
  if (state.initialTimer) clearTimeout(state.initialTimer);
  if (state.timer) clearInterval(state.timer);
  state.initialTimer = null;
  state.timer = null;
  state.started = false;
}

export async function getCanaryProbeStatus() {
  const cfg = await resolveCanaryConfig();
  return {
    ...cfg,
    schedulerStarted: state.started,
    roundRunning: state.roundRunning,
    lastRunAt: state.lastRunAt ? new Date(state.lastRunAt).toISOString() : null,
    lastRound: state.lastRound,
  };
}
