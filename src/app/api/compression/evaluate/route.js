import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { gateConfig } from "@/lib/compressionRuntime.js";
import { computeCompressionStats, runCompressionGate } from "@/lib/compressionGate.js";

export const dynamic = "force-dynamic";

// Fase 6 (lapisan-130) measurement gate (plan item 20).
// GET  /api/compression/evaluate - measured stats only, nothing disabled
// POST /api/compression/evaluate - run the gate now: a (combo, engine)
//   whose p50 latency rose beyond the threshold without the required
//   token saving is disabled in settings (audited) and recorded.

// GET /api/compression/evaluate
export async function GET() {
  try {
    const settings = await getSettings();
    const gate = gateConfig(settings);
    const stats = await computeCompressionStats({ windowDays: gate.windowDays });
    return NextResponse.json({ gate, stats });
  } catch (error) {
    console.log("Error computing compression stats:", error);
    return NextResponse.json({ error: "Failed to compute compression stats" }, { status: 500 });
  }
}

// POST /api/compression/evaluate
export async function POST() {
  try {
    const result = await runCompressionGate();
    return NextResponse.json(result);
  } catch (error) {
    console.log("Error running compression gate:", error);
    return NextResponse.json({ error: "Failed to run compression gate" }, { status: 500 });
  }
}
