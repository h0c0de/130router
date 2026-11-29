// Failure classification (Fase 4, lapisan-130) — pure helpers.
//
// ONE classifier for every upstream failure, used by:
//   - the chat loop (which failures may fail over, which must not),
//   - markAccountUnavailable (probe-evidence error class stamping),
//   - the circuit breaker / health tiers (which failures count),
//   - routingDecisions (the class is recorded per attempt).
//
// Classes:
//   auth          credential dead/rejected (401, most 403)
//   ip-block      403 with geo/reputation markers — the credential may be
//                 fine; the egress IP is not
//   quota         quota/credit/billing exhausted (402, quota-shaped 429)
//   rate-limit    plain 429 throttling
//   model-missing model id not served by that provider (404-shaped)
//   network       no usable response: fetch error, timeout, DNS, reset
//   transient     other 5xx / overloaded — worth another candidate
//   client        request-scoped 4xx — says nothing about the credential;
//                 must NOT fail over blindly and must NOT count against
//                 the connection (mirrors upstream's requestScoped rule)
//   untestable    probe-only: the built-in tester cannot exercise this
//                 provider type at all ("Provider test not supported") —
//                 this is what the Fase 2 canary recorded as "unknown"
//                 for the 4 GLM node connections; it is NOT a failure of
//                 the connection and must never gate routing
//   unknown       nothing matched
//
// Behaviour table:
//   fallback    may the request move to the next candidate?
//   counts      does the failure count toward breaker/tier degradation?

const QUOTA_RE = /(quota|insufficient|credit|billing|spending limit|usage limit|payment required|free-models-per-day|balance.*(low|exhaust)|exhausted)/i;
const IP_RE = /(not available in your (region|country)|unsupported (region|country)|region.*(block|restrict|not supported|not available)|country.*(block|restrict|not supported|not available)|ip.*(block|banned|blacklist)|access denied from|geo.?block|reputation)/i;
const MODEL_RE = /(model.*not.*found|no such model|model.*unavailable|unknown model|model.*not.*supported|does not exist.*model|model_not_found)/i;
const AUTH_RE = /(invalid api key|invalid key|unauthori[sz]ed|unauthenticated|token invalid|token.*revoked|bad credentials|authentication failed|invalid.*token)/i;
const NETWORK_RE = /(fetch failed|network|enotfound|econnrefused|econnreset|etimedout|timed out|timeout|abort|socket|dns|unreachable|connection.*(reset|refused|closed))/i;
const UNTESTABLE_RE = /(provider test not supported|test not supported for|testing not supported)/i;

export const FAILURE_BEHAVIOR = {
  auth: { fallback: true, counts: true },
  "ip-block": { fallback: true, counts: true },
  quota: { fallback: true, counts: true },
  "rate-limit": { fallback: true, counts: true },
  "model-missing": { fallback: true, counts: true },
  network: { fallback: true, counts: true },
  transient: { fallback: true, counts: true },
  client: { fallback: false, counts: false },
  untestable: { fallback: false, counts: false },
  unknown: { fallback: true, counts: false },
};

export function classifyFailure({ status = null, errorText = null, provider = null } = {}) {
  const msg = typeof errorText === "string" ? errorText : (errorText ? JSON.stringify(errorText) : "");
  let code = typeof status === "number" ? status : null;
  if (code === null && msg) {
    const m = msg.match(/\b([1-5]\d\d)\b/);
    if (m) code = Number(m[1]);
  }
  let cls;
  if (UNTESTABLE_RE.test(msg)) cls = "untestable";
  else if (IP_RE.test(msg)) cls = "ip-block";
  else if (QUOTA_RE.test(msg) && (code === 402 || code === 429 || code === null)) cls = "quota";
  else if (MODEL_RE.test(msg)) cls = "model-missing";
  else if (code === 401) cls = "auth";
  else if (code === 402) cls = "quota";
  else if (code === 403) cls = "auth";
  else if (code === 404) cls = "model-missing";
  else if (code === 429) cls = QUOTA_RE.test(msg) ? "quota" : "rate-limit";
  else if (code === 408) cls = "network";
  else if (code !== null && code >= 500) cls = "transient";
  else if (AUTH_RE.test(msg)) cls = "auth";
  else if (QUOTA_RE.test(msg)) cls = "quota";
  else if (NETWORK_RE.test(msg) || code === null || code === 0) cls = "network";
  else if (code !== null && code >= 400 && code < 500) cls = "client";
  else cls = "unknown";
  const behavior = FAILURE_BEHAVIOR[cls] || FAILURE_BEHAVIOR.unknown;
  return { class: cls, fallback: behavior.fallback, counts: behavior.counts, status: code };
}
