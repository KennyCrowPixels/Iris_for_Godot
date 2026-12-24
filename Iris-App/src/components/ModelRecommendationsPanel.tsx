import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { normalizeRecommendationReport } from "../lib/settingsNormalization";

/**
 * ModelRecommendationsPanel — Step 2.2: runtime-aware model recommendations
 * for Settings -> LLMs.
 *
 * Reads the data-driven model catalog (bundled `model_catalog.json`, with an
 * optional user override at <app_data>/model_catalog.json) and ranks models
 * for THIS machine's hardware (OS, GPU arch, VRAM, RAM) AND the inference
 * runtimes that are installed (ollama, basalt-ada, basalt, strata).
 *
 * Rendered inside a collapsed-by-default <details> in App.tsx: the summary
 * line shows match count + detected hardware + installed runtimes, and each
 * ranked row keeps its `why` note behind a per-row expandable toggle so the
 * reference material never crowds the page.
 */

type CatalogModel = {
  id: string;
  displayName: string;
  runtime: string;
  role: "primary" | "fallback" | "embedder" | string;
  minVramGb: number;
  minRamGb: number;
  gpuArch: string;
  fileSizeGb: number;
  recommendedCtx: number;
  vision: boolean;
  tools: boolean;
  launchFlags: string[];
  notes: string;
};

type Recommendation = {
  model: CatalogModel;
  rank: number;
  runtimeInstalled: boolean;
  why: string;
};

type RecommendationReport = {
  hardware: {
    os: string;
    gpuArch: string;
    gpuName: string;
    vramGb: number;
    ramGb: number;
  };
  installedRuntimes: string[];
  recommendations: Recommendation[];
  unlockTips: string[];
};

const RUNTIME_LABELS: Record<string, string> = {
  ollama: "Ollama",
  "basalt-ada": "Basalt-Ada",
  basalt: "Basalt",
  strata: "Strata",
};

function runtimeBadgeColor(runtime: string, installed: boolean): string {
  if (!installed) return "#ffb2b2";
  if (runtime === "ollama") return "#8fb2ff";
  if (runtime === "basalt-ada") return "#7dd87d";
  if (runtime === "basalt") return "#d8b27d";
  return "#c78fd8";
}

export function ModelRecommendationsPanel({ refreshKey = 0 }: { refreshKey?: number }) {
  const [report, setReport] = useState<RecommendationReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedWhy, setExpandedWhy] = useState<Record<string, boolean>>({});

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await invoke<RecommendationReport>("get_runtime_aware_recommendations");
      // Defensive: a stale build or hand-edited catalog override can deliver
      // null/missing/snake_case fields; normalize before rendering so the
      // panel degrades cleanly instead of blank-screening on a TypeError.
      setReport(normalizeRecommendationReport(result) as RecommendationReport);
    } catch (err: any) {
      setError(String(err?.message || err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshKey]);

  if (loading && !report) {
    return (
      <div style={{ padding: 12, textAlign: "center", color: "var(--app-text)" }}>
        Scanning hardware & installed runtimes…
      </div>
    );
  }

  if (error) {
    return (
      <div>
        <div style={{ color: "#ff9999", fontSize: 13 }}>Could not load recommendations: {error}</div>
        <div className="llm-settings-actions" style={{ marginTop: 10 }}>
          <button className="setup-btn" onClick={() => void refresh()}>Retry</button>
        </div>
      </div>
    );
  }

  if (!report) return null;

  const hw = report.hardware;
  const ramGb = Number(hw?.ramGb ?? 0);
  const vramGb = Number(hw?.vramGb ?? 0);
  const hwLine =
    hw?.gpuArch === "apple_silicon"
      ? `Apple Silicon · ${ramGb.toFixed(0)} GB unified memory`
      : !hw?.gpuArch || hw.gpuArch === "unknown"
        ? `No dedicated GPU · ${ramGb.toFixed(0)} GB RAM`
        : `${hw.gpuName} · ${vramGb.toFixed(1)} GB VRAM · ${ramGb.toFixed(0)} GB RAM`;
  const matchCount = (report.recommendations ?? []).length;
  const runtimesLine = report.installedRuntimes?.length
    ? report.installedRuntimes.map((rt) => RUNTIME_LABELS[rt] || rt).join(", ")
    : "none detected";

  return (
    <details style={{ marginBottom: 12, border: "1px solid rgba(122,148,187,0.35)", borderRadius: 8, padding: "10px 12px", background: "rgba(14,20,30,0.35)" }}>
      <summary style={{ cursor: "pointer", color: "var(--app-text)", fontWeight: 700, fontSize: 13 }}>
        Recommended Models — {matchCount} match{matchCount === 1 ? "" : "es"} · {hwLine} · {runtimesLine}
      </summary>
      <div style={{ marginTop: 10 }}>
        {/* Compact summary line: match count · hardware · runtimes */}
        <div
          style={{
            marginBottom: 10,
            fontSize: 12,
            color: "var(--app-text)",
            border: "1px solid var(--app-border)",
            borderRadius: 8,
            padding: "8px 10px",
            background: "var(--app-panel-bg)",
          }}
        >
          <div><strong>{matchCount}</strong> matching {matchCount === 1 ? "model" : "models"} · <strong>Detected:</strong> {hwLine}</div>
          <div style={{ marginTop: 4 }}>
            <strong>Runtimes installed:</strong> {runtimesLine}
          </div>
        </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {(report.recommendations ?? []).map((rec) => {
          const badgeColor = runtimeBadgeColor(rec.model.runtime, rec.runtimeInstalled);
          const whyOpen = !!expandedWhy[rec.model.id];
          return (
            <div
              key={rec.model.id}
              style={{
                border: "1px solid var(--app-border)",
                borderRadius: 8,
                padding: "8px 10px",
                background: "var(--app-panel-bg)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                <div style={{ fontWeight: 700, color: "var(--app-text)", fontSize: 12 }}>
                  {rec.rank + 1}. {rec.model.displayName}
                </div>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    color: badgeColor,
                    whiteSpace: "nowrap",
                    border: `1px solid ${badgeColor}`,
                    borderRadius: 999,
                    padding: "2px 8px",
                  }}
                  title={rec.runtimeInstalled ? "Runtime installed" : "Runtime not installed"}
                >
                  {RUNTIME_LABELS[rec.model.runtime] || rec.model.runtime}
                  {rec.runtimeInstalled ? "" : " · not installed"}
                </span>
              </div>
              <div style={{ fontSize: 11, opacity: 0.75, marginTop: 2, color: "var(--app-text)" }}>
                <code>{rec.model.id}</code> · {rec.model.role}
                {rec.model.vision ? " · vision" : ""}
                {rec.model.tools ? " · tools" : ""} · ~{rec.model.fileSizeGb ?? 0} GB · ctx{" "}
                {(rec.model.recommendedCtx ?? 0).toLocaleString()}
              </div>
              {(rec.model.launchFlags?.length ?? 0) > 0 && (
                <div style={{ fontSize: 11, opacity: 0.75, marginTop: 2, color: "var(--app-text)" }}>
                  Launch: <code>{(rec.model.launchFlags ?? []).join(" ")}</code>
                </div>
              )}
              {rec.why && (
                <div style={{ marginTop: 4 }}>
                  <button
                    className="setup-btn"
                    style={{ fontSize: 10, padding: "2px 8px" }}
                    onClick={() => setExpandedWhy((prev) => ({ ...prev, [rec.model.id]: !prev[rec.model.id] }))}
                  >
                    {whyOpen ? "Hide why" : "Why this model?"}
                  </button>
                  {whyOpen && (
                    <div style={{ fontSize: 12, opacity: 0.9, marginTop: 6, color: "var(--app-text)", lineHeight: 1.45 }}>
                      {rec.why}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {(report.unlockTips?.length ?? 0) > 0 && (
        <div
          style={{
            marginTop: 10,
            fontSize: 12,
            color: "var(--app-text)",
            border: "1px solid rgba(122,148,187,0.35)",
            borderRadius: 8,
            padding: "8px 10px",
            background: "rgba(14,20,30,0.35)",
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: 4 }}>Installing a runtime unlocks more:</div>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {report.unlockTips.map((tip) => (
              <li key={tip}>{tip}</li>
            ))}
          </ul>
        </div>
      )}

        <div className="llm-settings-actions" style={{ marginTop: 10 }}>
          <button className="setup-btn" disabled={loading} onClick={() => void refresh()}>
            {loading ? "Re-scanning…" : "Re-scan Hardware & Runtimes"}
          </button>
        </div>
      </div>
    </details>
  );
}