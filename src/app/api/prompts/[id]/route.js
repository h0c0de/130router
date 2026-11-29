import { NextResponse } from "next/server";
import {
  getPromptInjectionById,
  updatePromptInjection,
  deletePromptInjection,
  getActiveInjectionForTarget,
} from "@/lib/localDb";
import { validatePromptInjectionInput } from "@/shared/utils/promptInjections.js";

export const dynamic = "force-dynamic";

// GET /api/prompts/[id] - Get one rule
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const rule = await getPromptInjectionById(id);
    if (!rule) {
      return NextResponse.json({ error: "Prompt injection not found" }, { status: 404 });
    }
    return NextResponse.json({ rule });
  } catch (error) {
    console.log("Error fetching prompt injection:", error);
    return NextResponse.json({ error: "Failed to fetch prompt injection" }, { status: 500 });
  }
}

// PUT /api/prompts/[id] - Update a rule. Every update bumps the rule's
// version (the prompt book: routing decisions cite id + version).
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const existing = await getPromptInjectionById(id);
    if (!existing) {
      return NextResponse.json({ error: "Prompt injection not found" }, { status: 404 });
    }
    const body = await request.json();
    const checked = validatePromptInjectionInput(body, { partial: true });
    if (!checked.ok) {
      return NextResponse.json({ error: checked.error }, { status: 400 });
    }
    const patch = checked.value;
    const nextActive = patch.isActive !== undefined ? patch.isActive : existing.isActive;
    const nextType = patch.targetType || existing.targetType;
    const nextTarget =
      nextType === "global"
        ? null
        : patch.targetId !== undefined
          ? patch.targetId
          : existing.targetId;
    if (nextActive) {
      const conflict = await getActiveInjectionForTarget(nextType, nextTarget);
      if (conflict && conflict.id !== id) {
        return NextResponse.json(
          {
            error: `An active injection rule already exists for target ${nextType}:${nextTarget || "*"} (${conflict.id})`,
            code: "PROMPT_INJECTION_CONFLICT",
          },
          { status: 409 }
        );
      }
    }
    const rule = await updatePromptInjection(id, patch);
    return NextResponse.json({ rule });
  } catch (error) {
    console.log("Error updating prompt injection:", error);
    return NextResponse.json({ error: "Failed to update prompt injection" }, { status: 500 });
  }
}

// DELETE /api/prompts/[id] - Remove a rule (audited)
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const removed = await deletePromptInjection(id);
    if (!removed) {
      return NextResponse.json({ error: "Prompt injection not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.log("Error deleting prompt injection:", error);
    return NextResponse.json({ error: "Failed to delete prompt injection" }, { status: 500 });
  }
}
