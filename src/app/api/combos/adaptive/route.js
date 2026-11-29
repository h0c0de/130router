import { NextResponse } from "next/server";
import { runAdaptiveCycle, adaptiveStatus } from "@/lib/adaptiveCombos.js";

export const dynamic = "force-dynamic";

// GET /api/combos/adaptive - which combos opted in (and which are frozen)
export async function GET() {
  try {
    return NextResponse.json({ adaptive: await adaptiveStatus() });
  } catch (error) {
    console.log("Error reading adaptive status:", error);
    return NextResponse.json({ error: "Failed to read adaptive status" }, { status: 500 });
  }
}

// POST /api/combos/adaptive - run one reordering cycle now.
// Deliberately trigger-only: there is no background timer by default,
// so combo order never changes without an operator-visible action.
export async function POST() {
  try {
    const result = await runAdaptiveCycle();
    return NextResponse.json(result);
  } catch (error) {
    console.log("Error running adaptive cycle:", error);
    return NextResponse.json({ error: "Failed to run adaptive cycle" }, { status: 500 });
  }
}
