import { NextResponse } from "next/server";
import { getLedgerSummary } from "@/lib/localDb";

// Fase 3: read-only aggregate over the per-caller request ledger.
// GET /api/usage/ledger?window=24h&groupBy=key|model|provider|connection
const WINDOWS_MS = { "1h": 3600000, "24h": 86400000, "7d": 604800000, "30d": 2592000000, all: null };
const GROUPINGS = new Set(["key", "model", "provider", "connection"]);

export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const window = searchParams.get("window") || "24h";
    const groupBy = searchParams.get("groupBy") || "key";
    if (!(window in WINDOWS_MS)) {
      return NextResponse.json({ error: "Invalid window" }, { status: 400 });
    }
    if (!GROUPINGS.has(groupBy)) {
      return NextResponse.json({ error: "Invalid groupBy" }, { status: 400 });
    }
    const summary = await getLedgerSummary({ windowMs: WINDOWS_MS[window], groupBy });
    return NextResponse.json(summary);
  } catch (error) {
    console.error("[API] Failed to get ledger summary:", error);
    return NextResponse.json({ error: "Failed to fetch ledger summary" }, { status: 500 });
  }
}
