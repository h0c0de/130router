import { NextResponse } from "next/server";
import {
  listPromptInjections,
  createPromptInjection,
  getActiveInjectionForTarget,
} from "@/lib/localDb";
import { validatePromptInjectionInput } from "@/shared/utils/promptInjections.js";

export const dynamic = "force-dynamic";

// Fase 5 (lapisan-130): prompt-injection rules. A rule is the owner's
// own named system-prompt text attached to one target (global / apiKey
// / model / combo). Nothing is bundled and nothing attaches itself:
// rules exist only because the owner created them here (plan item 16).

function conflictError(existing) {
  return NextResponse.json(
    {
      error: `An active injection rule already exists for target ${existing.targetType}:${existing.targetId || "*"} (${existing.id})`,
      code: "PROMPT_INJECTION_CONFLICT",
    },
    { status: 409 }
  );
}

// GET /api/prompts - List injection rules (content included: this is the
// owner's own management API behind dashboard auth; the audit trail and
// the routing decisions never carry the text).
export async function GET(request) {
  try {
    const includeInactive =
      new URL(request.url).searchParams.get("includeInactive") !== "0";
    const rules = await listPromptInjections({ includeInactive });
    return NextResponse.json({ rules });
  } catch (error) {
    console.log("Error fetching prompt injections:", error);
    return NextResponse.json({ error: "Failed to fetch prompt injections" }, { status: 500 });
  }
}

// POST /api/prompts - Create a rule (version starts at 1)
export async function POST(request) {
  try {
    const body = await request.json();
    const checked = validatePromptInjectionInput(body);
    if (!checked.ok) {
      return NextResponse.json({ error: checked.error }, { status: 400 });
    }
    const value = checked.value;
    if (value.isActive) {
      const existing = await getActiveInjectionForTarget(value.targetType, value.targetId);
      if (existing) return conflictError(existing);
    }
    const rule = await createPromptInjection(value);
    return NextResponse.json({ rule }, { status: 201 });
  } catch (error) {
    console.log("Error creating prompt injection:", error);
    return NextResponse.json({ error: "Failed to create prompt injection" }, { status: 500 });
  }
}
