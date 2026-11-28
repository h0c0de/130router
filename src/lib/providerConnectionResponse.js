import { AI_PROVIDERS } from "@/shared/constants/providers";
import { routableProofState, probeEvidenceFromConnection } from "@/lib/probeEvidence.js";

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

  if (!usesAwsCredentialForm(connection.provider) || !connection.providerSpecificData) {
    return { ...safe, routableProof };
  }

  const { sessionToken, ...providerSpecificData } = connection.providerSpecificData;
  return { ...safe, providerSpecificData, routableProof };
}
