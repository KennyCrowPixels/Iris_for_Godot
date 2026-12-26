// settingsNormalization.ts — pure, defensive normalizers for the Settings -> LLM
// panels. The Rust backend serializes camelCase over IPC, but a stale build,
// a hand-edited model_catalog.json override, or a partial payload can still
// deliver null/missing/snake_case fields. These helpers guarantee the panels
// never throw a TypeError on malformed input (blank-screen crash regression).

/** Coerce any value to a finite number; `null`/`undefined`/garbage -> fallback. */
export function toFiniteNumber(value: unknown, fallback = 0): number {
  const n = typeof value === "string" ? Number(value) : (value as number);
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

/** Coerce any value to a string array; missing/non-array -> []. */
export function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/** Pick the first defined key from an object, tolerating null/undefined objects. */
function pickKey(source: unknown, ...keys: string[]): unknown {
  if (source == null || typeof source !== "object") return undefined;
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  return undefined;
}

/**
 * Normalize one catalog model entry. Accepts camelCase (IPC contract) and
 * snake_case (hand-edited catalog JSON) shapes; every field degrades to a
 * safe default instead of throwing.
 */
export function normalizeCatalogModel(input: unknown) {
  const source = (input ?? {}) as Record<string, unknown>;
  return {
    id: String(pickKey(source, "id") ?? ""),
    displayName: String(pickKey(source, "displayName", "display_name") ?? ""),
    runtime: String(pickKey(source, "runtime") ?? ""),
    role: String(pickKey(source, "role") ?? ""),
    minVramGb: toFiniteNumber(pickKey(source, "minVramGb", "min_vram_gb"), 0),
    minRamGb: toFiniteNumber(pickKey(source, "minRamGb", "min_ram_gb"), 0),
    gpuArch: String(pickKey(source, "gpuArch", "gpu_arch") ?? ""),
    fileSizeGb: toFiniteNumber(pickKey(source, "fileSizeGb", "file_size_gb"), 0),
    recommendedCtx: toFiniteNumber(pickKey(source, "recommendedCtx", "recommended_ctx"), 0),
    vision: Boolean(pickKey(source, "vision")),
    tools: Boolean(pickKey(source, "tools")),
    launchFlags: toStringArray(pickKey(source, "launchFlags", "launch_flags")),
    notes: String(pickKey(source, "notes") ?? ""),
  };
}

/** Normalize one ranked recommendation; `model` may be null/missing. */
export function normalizeRecommendation(input: unknown) {
  const source = (input ?? {}) as Record<string, unknown>;
  return {
    model: normalizeCatalogModel(source.model),
    rank: toFiniteNumber(pickKey(source, "rank"), 0),
    runtimeInstalled: Boolean(pickKey(source, "runtimeInstalled", "runtime_installed")),
    why: String(pickKey(source, "why") ?? ""),
  };
}

/** Normalize the hardware summary; missing fields degrade to safe defaults. */
export function normalizeHardware(input: unknown) {
  const source = (input ?? {}) as Record<string, unknown>;
  return {
    os: String(pickKey(source, "os") ?? "unknown"),
    gpuArch: String(pickKey(source, "gpuArch", "gpu_arch") ?? "unknown"),
    gpuName: String(pickKey(source, "gpuName", "gpu_name") ?? "None detected"),
    vramGb: toFiniteNumber(pickKey(source, "vramGb", "vram_gb"), 0),
    ramGb: toFiniteNumber(pickKey(source, "ramGb", "ram_gb"), 0),
  };
}

/** Normalize the full `get_runtime_aware_recommendations` report payload. */
export function normalizeRecommendationReport(input: unknown) {
  const source = (input ?? {}) as Record<string, unknown>;
  return {
    hardware: normalizeHardware(source.hardware),
    installedRuntimes: toStringArray(pickKey(source, "installedRuntimes", "installed_runtimes")),
    recommendations: Array.isArray(source.recommendations)
      ? source.recommendations.map((rec) => normalizeRecommendation(rec))
      : [],
    unlockTips: toStringArray(pickKey(source, "unlockTips", "unlock_tips")),
  };
}

/** Format a RAM figure for display; null/missing -> "unknown". */
export function formatRamGb(ramGb: unknown): string {
  if (ramGb == null || !Number.isFinite(Number(ramGb))) return "unknown";
  return `${Math.round(Number(ramGb))} GB`;
}

/** Format a VRAM figure for display; null/missing -> "0 GB" (integrated GPU). */
export function formatVramGb(vramGb: unknown): string {
  if (vramGb == null || !Number.isFinite(Number(vramGb))) return "0 GB";
  return `${Number(vramGb).toFixed(1)} GB`;
}

/**
 * Build the one-line hardware summary shown in ModelRecommendationsPanel.
 * Never throws, even for a completely missing hardware object.
 */
export function formatHardwareLine(hardware: unknown): string {
  const hw = normalizeHardware(hardware);
  if (hw.gpuArch === "apple_silicon") {
    return `Apple Silicon · ${formatRamGb(hw.ramGb)} unified memory`;
  }
  if (hw.gpuArch === "unknown") {
    return `No dedicated GPU · ${formatRamGb(hw.ramGb)} RAM`;
  }
  return `${hw.gpuName} · ${formatVramGb(hw.vramGb)} VRAM · ${formatRamGb(hw.ramGb)} RAM`;
}

/** Normalize the onboarding hardware-recommendation payload (snake_case JSON). */
export function normalizeHardwareRecommendations(input: unknown) {
  const source = (input ?? {}) as Record<string, unknown>;
  return {
    profile: String(pickKey(source, "profile") ?? ""),
    ramGib: toFiniteNumber(pickKey(source, "ramGib", "ram_gib"), 0),
    hasNvidiaRtx: Boolean(pickKey(source, "hasNvidiaRtx", "has_nvidia_rtx")),
    recommended: toStringArray(pickKey(source, "recommended")),
    basaltHighlighted: Boolean(pickKey(source, "basaltHighlighted", "basalt_highlighted")),
    cudaConsentRequired: Boolean(pickKey(source, "cudaConsentRequired", "cuda_consent_required")),
  };
}