import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/**
 * RuntimesPanel — top-level "Runtimes" destination (Step 1.2).
 *
 * Shows the locally detected inference runtimes & sidecars that Iris depends on
 * (Ollama, Basalt-Ada, Basalt, Strata, Qdrant, uv). This is a clean shell:
 * the full optional installer/manager is wired in via Step 2.3.
 */

type SidecarProbeItem = {
  ok: boolean;
  enabled: boolean;
  latencyMs: number;
  detail: string;
};

type SidecarHealthReport = {
  embedder: SidecarProbeItem;
  qdrant: SidecarProbeItem;
  fastHelper: SidecarProbeItem;
  autocompleteFim: SidecarProbeItem;
};

type RuntimeRow = {
  id: string;
  name: string;
  role: string;
  status: "checking" | "ready" | "missing";
  detail: string;
};

const BASELINE_RUNTIMES: RuntimeRow[] = [
  { id: "ollama", name: "Ollama", role: "Local inference runtime (primary LLM host)", status: "checking", detail: "" },
  { id: "basalt-ada", name: "Basalt-Ada", role: "Auxiliary inference runtime", status: "checking", detail: "" },
  { id: "basalt", name: "Basalt", role: "Auxiliary inference runtime", status: "checking", detail: "" },
  { id: "strata", name: "Strata", role: "Auxiliary inference runtime", status: "checking", detail: "" },
  { id: "qdrant", name: "Qdrant", role: "Vector store for memory & codebase RAG", status: "checking", detail: "" },
  { id: "uv", name: "uv", role: "Python sidecar runner (whisper / trudge)", status: "checking", detail: "" },
];

function statusBadge(status: RuntimeRow["status"]) {
  if (status === "ready") return { label: "Ready", color: "#7dd87d" };
  if (status === "missing") return { label: "Not detected", color: "#ffb2b2" };
  return { label: "Checking…", color: "#8fb2ff" };
}

export function RuntimesPanel() {
  const [runtimes, setRuntimes] = useState<RuntimeRow[]>(BASELINE_RUNTIMES);
  const [probing, setProbing] = useState(false);

  const probe = useCallback(async () => {
    setProbing(true);
    try {
      // Sidecar health probe covers the embedder + Qdrant sidecars.
      const report = await invoke<SidecarHealthReport>("probe_sidecar_health", {});
      const qdrantOk = Boolean(report?.qdrant?.ok);
      const embedderOk = Boolean(report?.embedder?.ok);
      setRuntimes((prev) =>
        prev.map((row) => {
          if (row.id === "qdrant") {
            return {
              ...row,
              status: qdrantOk ? "ready" : "missing",
              detail: qdrantOk ? `${report.qdrant.latencyMs ?? 0} ms • ${report.qdrant.detail || "reachable"}` : report.qdrant?.detail || "not reachable",
            };
          }
          if (row.id === "ollama") {
            // The embedder probe targets the local Ollama endpoint when configured.
            return {
              ...row,
              status: embedderOk ? "ready" : "missing",
              detail: embedderOk ? `${report.embedder.latencyMs ?? 0} ms • ${report.embedder.detail || "reachable"}` : "probe inconclusive",
            };
          }
          // Runtimes without a live backend probe yet resolve cleanly.
          if (row.id === "basalt-ada" || row.id === "basalt" || row.id === "strata" || row.id === "uv") {
            return {
              ...row,
              status: "missing",
              detail: "Local detection & installer wired in Phase 2",
            };
          }
          return row;
        })
      );
    } catch (e: any) {
      // Probe failure resolves all rows to "missing" so no card stays stuck.
      console.warn("Runtime probe failed", e);
      setRuntimes((prev) =>
        prev.map((row) => ({
          ...row,
          status: "missing",
          detail: row.id === "basalt-ada" || row.id === "basalt" || row.id === "strata" || row.id === "uv"
            ? "Local detection & installer wired in Phase 2"
            : "probe failed",
        }))
      );
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    void probe();
  }, [probe]);

  return (
    <div className="llm-settings-card">
      <h3>Runtimes</h3>
      <p>
        Locally detected inference runtimes and sidecars used by Iris. The optional
        installer/manager for these runtimes arrives in a future step; this panel
        reports what is currently available on this machine.
      </p>
      <div className="llm-settings-actions" style={{ marginBottom: 12 }}>
        <button className="setup-btn" disabled={probing} onClick={() => void probe()}>
          {probing ? "Probing…" : "Re-check Runtimes"}
        </button>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {runtimes.map((row) => {
          const badge = statusBadge(row.status);
          return (
            <div
              key={row.id}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                border: "1px solid var(--app-border)",
                borderRadius: 8,
                padding: "10px 12px",
                background: "var(--app-panel-bg)",
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700, color: "var(--app-text)" }}>{row.name}</div>
                <div style={{ fontSize: 12, opacity: 0.85, color: "var(--app-text)" }}>{row.role}</div>
                {row.detail ? (
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 2, color: "var(--app-text)" }}>{row.detail}</div>
                ) : null}
              </div>
              <span style={{ fontSize: 12, fontWeight: 700, color: badge.color, whiteSpace: "nowrap" }}>{badge.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}