// Routable-proof evidence (Fase 2, lapisan-130) — pure helpers.
//
// A connection's `isActive` flag and `testStatus` string used to be the
// whole health story, and `testStatus: "active"` was routinely written
// with no test behind it (OAuth login stamps it; Fase 2 inventory found
// `lastTested` null on every playground connection). Fase 2 adds explicit
// probe evidence fields to the connection blob:
//
//   lastProbeAt         ISO time of the last probe (or traffic verdict)
//   lastProbeOk         true/false — did the cheapest real check succeed
//   lastProbeModel      model exercised, when the probe used one
//   lastProbeErrorClass auth | quota | model | network | upstream | unknown
//   lastProbeLatencyMs  probe latency
//   lastProbeSource     "canary" | "manual" | "traffic"
//
// `lastTested` (which already existed but was never written) is stamped
// with the same time so older consumers see the evidence time too.
//
// Derived state:
//   "proven"  — fresh (<= TTL) successful evidence
//   "failed"  — fresh failed evidence
//   "unknown" — no evidence, or evidence older than the TTL
// Only "failed" gates routing (see sse/services/auth.js), and even then
// with a fail-open valve when every candidate is failed.

export const PROBE_EVIDENCE_TTL_MS = 24 * 60 * 60 * 1000; // 24h

const QUOTA_RE = /(quota|credit|billing|spending|usage limit|insufficient|balance|payment required|rate.?limit|too many requests)/i;
const AUTH_RE = /(invalid api key|invalid key|unauthori[sz]ed|unauthenticated|token invalid|token.*revoked|access denied|forbidden|bad credentials|authentication)/i;
const MODEL_RE = /(model.*not.*found|no such model|model.*unavailable|not.*supported.*model|unknown model)/i;
const NETWORK_RE = /(fetch failed|network|enotfound|econnrefused|econnreset|etimedout|timeout|timed out|abort|socket|dns|unreachable)/i;

// Classify a probe failure into a short bucket. `status` may be null —
// most built-in test paths only surface a message, so well-known message
// shapes (including an embedded "returned <status>") are matched too.
const UNTESTABLE_RE = /(provider test not supported|test not supported for|testing not supported)/i;

export function classifyProbeError(status, message) {
  const msg = typeof message === "string" ? message : "";
  // Fase 4: the built-in tester cannot exercise some provider types at
  // all ("Provider test not supported" — the 4 GLM node connections the
  // Fase 2 canary bucketed as "unknown"). That is a limitation of the
  // tester, not a failure of the connection: its own class, and
  // routableProofState below never treats it as failed evidence.
  if (UNTESTABLE_RE.test(msg)) return "untestable";
  let code = typeof status === "number" ? status : null;
  if (code === null && msg) {
    const m = msg.match(/\b([1-5]\d\d)\b/);
    if (m) code = Number(m[1]);
  }
  if (code === 401 || code === 403) return "auth";
  if (code === 402 || code === 429) return "quota";
  if (code === 404) return "model";
  if (code !== null && code >= 500) return "upstream";
  if (AUTH_RE.test(msg)) return "auth";
  if (QUOTA_RE.test(msg)) return "quota";
  if (MODEL_RE.test(msg)) return "model";
  if (NETWORK_RE.test(msg)) return "network";
  return "unknown";
}

export function probeEvidenceFromConnection(conn) {
  if (!conn || typeof conn !== "object") return null;
  if (!conn.lastProbeAt && conn.lastProbeOk === undefined) return null;
  return {
    at: conn.lastProbeAt || null,
    ok: conn.lastProbeOk === true,
    model: conn.lastProbeModel || null,
    errorClass: conn.lastProbeErrorClass || null,
    latencyMs: typeof conn.lastProbeLatencyMs === "number" ? conn.lastProbeLatencyMs : null,
    source: conn.lastProbeSource || null,
  };
}

export function routableProofState(conn, nowMs = Date.now()) {
  const ev = probeEvidenceFromConnection(conn);
  if (!ev || !ev.at) return "unknown";
  const atMs = new Date(ev.at).getTime();
  if (!Number.isFinite(atMs) || nowMs - atMs > PROBE_EVIDENCE_TTL_MS) return "unknown";
  if (!ev.ok && ev.errorClass === "untestable") return "unknown";
  return ev.ok ? "proven" : "failed";
}

export function isFreshProbeFailure(conn, nowMs = Date.now()) {
  return routableProofState(conn, nowMs) === "failed";
}
