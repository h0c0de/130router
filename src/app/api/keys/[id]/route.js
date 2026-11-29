import { NextResponse } from "next/server";
import { deleteApiKey, getApiKeyById, updateApiKey, getKeyLimits, updateKeyLimits, resetKeyBudget } from "@/lib/localDb";
import { validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { validateKeyLimitsInput } from "@/shared/utils/keyLimits.js";

// GET /api/keys/[id] - Get single key
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const key = await getApiKeyById(id);
    if (!key) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }
    // Fase 3: per-key quota & rate limits ride along with the key.
    const limits = await getKeyLimits(id);
    return NextResponse.json({ key: { ...key, limits } });
  } catch (error) {
    console.log("Error fetching key:", error);
    return NextResponse.json({ error: "Failed to fetch key" }, { status: 500 });
  }
}

// PUT /api/keys/[id] - Update key
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { isActive, access, limits, resetBudget } = body;

    const existing = await getApiKeyById(id);
    if (!existing) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    const updateData = {};
    if (isActive !== undefined) updateData.isActive = isActive;
    if (access !== undefined) {
      const checked = validateKeyAccessInput(access);
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
      updateData.access = checked.value;
    }

    const updated = await updateApiKey(id, updateData);

    // Fase 3: quota & rate-limit settings (validated; audited by the repo).
    let updatedLimits = null;
    if (limits !== undefined) {
      const checked = validateKeyLimitsInput(limits);
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
      updatedLimits = await updateKeyLimits(id, checked.value);
    }
    if (resetBudget === true) {
      updatedLimits = await resetKeyBudget(id);
    }
    if (updatedLimits && updated) updated.limits = updatedLimits;

    return NextResponse.json({ key: updated });
  } catch (error) {
    console.log("Error updating key:", error);
    return NextResponse.json({ error: "Failed to update key" }, { status: 500 });
  }
}

// DELETE /api/keys/[id] - Delete API key
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;

    const deleted = await deleteApiKey(id);
    if (!deleted) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    return NextResponse.json({ message: "Key deleted successfully" });
  } catch (error) {
    console.log("Error deleting key:", error);
    return NextResponse.json({ error: "Failed to delete key" }, { status: 500 });
  }
}
