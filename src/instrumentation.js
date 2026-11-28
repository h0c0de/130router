export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();

    // Fase 2 (130router): canary probe scheduler. Started here (Next server
    // context) so the module's "@/..." imports resolve; initializeApp also
    // tries, and a globalThis guard inside the module dedupes the start.
    try {
      const { startCanaryProbe } = await import("@/sse/services/canaryProbe.js");
      startCanaryProbe();
    } catch (e) {
      console.error("[CanaryProbe] instrumentation start failed:", e?.message || e);
    }
  }
}
