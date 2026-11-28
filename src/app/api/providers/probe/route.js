import { NextResponse } from "next/server";
import { runCanaryProbeRound, getCanaryProbeStatus } from "@/sse/services/canaryProbe.js";

export const dynamic = "force-dynamic";

// GET /api/providers/probe - Canary probe config + last round summary
export async function GET() {
  try {
    return NextResponse.json(await getCanaryProbeStatus());
  } catch (error) {
    console.log("Error reading canary probe status:", error);
    return NextResponse.json({ error: "Failed to read canary probe status" }, { status: 500 });
  }
}

// POST /api/providers/probe - Trigger one full probe round now.
// Works even while the scheduler is disabled in settings/env; each
// connection gets the cheapest built-in test and fresh routable-proof
// evidence. The response is an aggregate (names + error classes only).
export async function POST() {
  try {
    const summary = await runCanaryProbeRound({ source: "canary" });
    return NextResponse.json(summary);
  } catch (error) {
    console.log("Error running canary probe round:", error);
    return NextResponse.json({ error: "Canary probe round failed" }, { status: 500 });
  }
}
