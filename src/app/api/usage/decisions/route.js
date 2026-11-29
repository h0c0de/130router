import { NextResponse } from "next/server";
import { getRoutingDecisions } from "@/lib/localDb";

// Fase 3: read-only view of recent routing decisions.
// GET /api/usage/decisions?limit=50&keyId=<api-key-id>
export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const limitRaw = parseInt(searchParams.get("limit") || "50", 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 50;
    const keyId = searchParams.get("keyId") || null;
    const decisions = await getRoutingDecisions({ limit, apiKeyId: keyId });
    return NextResponse.json({ decisions });
  } catch (error) {
    console.error("[API] Failed to get routing decisions:", error);
    return NextResponse.json({ error: "Failed to fetch routing decisions" }, { status: 500 });
  }
}
