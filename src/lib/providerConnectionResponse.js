import { AI_PROVIDERS } from "@/shared/constants/providers";
import { routableProofState, probeEvidenceFromConnection } from "@/lib/probeEvidence.js";
import { breakerStateOf } from "@/lib/circuitBreaker.js";
import { effectiveTier } from "@/lib/healthTier.js";

export function usesAwsCredentialForm(provider) {
  return AI_PROVIDERS[provider]?.credentialForm === "aws";
}

export function toProviderConnectionResponse(connection) {
  const { apiKey, accessToken, refreshToken, idToken, ...safe } = connection;

  // Fase 2: derived routable-proof status — "proven" only with fresh
  // successful probe/traffic evidence, never from the isActive flag alone.
  const routableProof = {
    state: routableProofState(connection),
    evidence: probeEvidenceFromConnection(connection),
  };

  // Fase 4: circuit-breaker state + health tier, derived at read time
  // (quarantine = 3+ opens in 24h; a label for the operator, never a
  // deletion). Lets an operator read the quarantine list straight from
  // the providers API.
  const circuit = breakerStateOf(connection);
  const healthTier = effectiveTier(connection);
  const fase4 = { circuit, healthTier };

  if (!usesAwsCredentialForm(connection.provider) || !connection.providerSpecificData) {
    return { ...safe, routableProof, ...fase4 };
  }

  const { sessionToken, ...providerSpecificData } = connection.providerSpecificData;
  return { ...safe, providerSpecificData, routableProof, ...fase4 };
}
