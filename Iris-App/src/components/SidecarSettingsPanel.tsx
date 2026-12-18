import { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";

type EmbedderSidecarConfig = {
  enabled: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  dimensions: number;
};

type QdrantSidecarConfig = {
  enabled: boolean;
  url: string;
  collection: string;
  apiKey?: string;
};

type FastHelperSidecarConfig = {
  enabled: boolean;
  baseUrl: string;
  model: string;
  purpose: string;
};

type AutocompleteFimSidecarConfig = {
  enabled: boolean;
  baseUrl: string;
  model: string;
};

export type SidecarConfig = {
  embedder: EmbedderSidecarConfig;
  qdrant: QdrantSidecarConfig;
  fastHelper: FastHelperSidecarConfig;
  autocompleteFim: AutocompleteFimSidecarConfig;
};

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

type PullProgress = {
  model: string;
  status: string;
  completed: number;
  total: number;
  percent: number;
  done: boolean;
  error?: string | null;
};

type PullState = {
  pulling: boolean;
  percent: number;
  status: string;
  error?: string | null;
};

export function SidecarSettingsPanel({ onSidecarChange }: { onSidecarChange?: (config: SidecarConfig) => void }) {
  const [config, setConfig] = useState<SidecarConfig | null>(null);
  const [healthReport, setHealthReport] = useState<SidecarHealthReport | null>(null);
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);
  const [datawebStatus, setDatawebStatus] = useState<any>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState<string | null>(null);
  const [pullStates, setPullStates] = useState<Record<string, PullState>>({});

  useEffect(() => {
    loadConfig();
    loadDatawebStatus();
  }, []);

  async function loadConfig() {
    setLoading(true);
    try {
      const cfg = await invoke<SidecarConfig>("get_sidecar_config");
      setConfig(cfg);
    } catch (e: any) {
      setSaveStatus("Failed to load: " + (e?.message || e));
    } finally {
      setLoading(false);
    }
  }

  async function handleAutoFill() {
    try {
      const preset = await invoke<SidecarConfig>("get_zoo_sidecar_preset");
      setConfig(preset);
      setSaveStatus(null);
    } catch (e: any) {
      setSaveStatus("Failed to load preset: " + (e?.message || e));
    }
  }

  async function handleSave() {
    if (!config) return;
    try {
      const saved = await invoke<SidecarConfig>("save_sidecar_config", { config });
      setConfig(saved);
      setSaveStatus("Saved");
      onSidecarChange?.(saved);
      setTimeout(() => setSaveStatus(null), 3000);
    } catch (e: any) {
      setSaveStatus("Failed to save: " + (e?.message || e));
    }
  }

  async function handleTest() {
    if (!config) return;
    setProbing(true);
    try {
      const report = await invoke<SidecarHealthReport>("probe_sidecar_health", { config });
      setHealthReport(report);
      // Refresh dataweb status after probing
      setTimeout(() => loadDatawebStatus(), 500);
    } catch (e: any) {
      setSaveStatus("Probe failed: " + (e?.message || e));
    } finally {
      setProbing(false);
    }
  }

  async function loadDatawebStatus() {
    try {
      const status = await invoke<any>("get_dataweb_qdrant_status");
      setDatawebStatus(status);
    } catch (e: any) {
      // Silently fail if Qdrant is not available
      setDatawebStatus(null);
    }
  }

  async function handleSyncDatawebs() {
    setSyncing(true);
    setSyncStatus(null);
    try {
      const result = await invoke<any>("sync_local_datawebs_to_qdrant");
      setSyncStatus(`Synced ${result.syncedCount} entries to iris_dataweb`);
      // Update status immediately from the sync result so counts refresh instantly.
      if (result.qdrantStatus) {
        setDatawebStatus(result.qdrantStatus);
      } else {
        await loadDatawebStatus();
      }
    } catch (e: any) {
      setSyncStatus("Sync failed: " + (e?.message || e));
    } finally {
      setSyncing(false);
    }
  }

  function updateField<K extends keyof SidecarConfig>(
    section: K,
    field: string,
    value: any
  ) {
    if (!config) return;
    setConfig({
      ...config,
      [section]: {
        ...(config[section] as any),
        [field]: value,
      },
    });
  }

  function isModelMissing(detail: string): boolean {
    const lower = detail.toLowerCase();
    return lower.includes("not found") || lower.includes("not installed");
  }

  function getPullState(key: string): PullState | undefined {
    return pullStates[key];
  }

  async function handlePullModel(section: keyof SidecarConfig, baseUrl: string, model: string) {
    const trimmedModel = model.trim();
    if (!trimmedModel) return;
    const key = section;
    setPullStates((prev) => ({ ...prev, [key]: { pulling: true, percent: 0, status: "Starting pull…" } }));

    let unlisten: UnlistenFn | null = null;
    try {
      unlisten = await listen<PullProgress>("ollama-pull-progress", (event) => {
        const payload = event.payload;
        if (payload.model !== trimmedModel) return;
        setPullStates((prev) => ({
          ...prev,
          [key]: {
            pulling: !payload.done,
            percent: payload.percent,
            status: payload.status,
            error: payload.error,
          },
        }));
      });

      await invoke("pull_ollama_model", { baseUrl, model: trimmedModel });

      // Re-probe after successful pull so the card flips to green automatically.
      setTimeout(() => handleTest(), 400);
    } catch (e: any) {
      setPullStates((prev) => ({
        ...prev,
        [key]: { pulling: false, percent: 0, status: "", error: e?.message || String(e) },
      }));
    } finally {
      if (unlisten) unlisten();
    }
  }

  function renderPullControl(section: keyof SidecarConfig, baseUrl: string, model: string, probe?: SidecarProbeItem) {
    const state = getPullState(section);
    const missing = probe && !probe.ok && isModelMissing(probe.detail);
    const canPull = model.trim().length > 0 && (!probe || missing);
    if (!canPull && !state) return null;

    return (
      <div style={{ marginTop: 8 }}>
        {state?.pulling ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "var(--app-text)" }}>
            <span>Pulling {model}… {Math.round(state.percent)}%</span>
            <div style={{ flex: 1, height: 6, background: "var(--app-input-bg)", borderRadius: 3, overflow: "hidden" }}>
              <div style={{ width: `${state.percent}%`, height: "100%", background: "var(--app-accent, #64d6b3)", transition: "width 0.2s" }} />
            </div>
          </div>
        ) : state?.error ? (
          <div style={{ fontSize: 11, color: "#f44336" }}>{state.error}</div>
        ) : (
          <button
            className="setup-btn"
            onClick={() => handlePullModel(section, baseUrl, model)}
            style={{ fontSize: 11, padding: "4px 8px" }}
          >
            Pull {model}
          </button>
        )}
      </div>
    );
  }

  function renderProbeBadge(item: SidecarProbeItem) {
    if (!item.enabled) {
      return <span style={{ fontSize: 11, color: "#999" }}>Disabled</span>;
    }
    if (item.ok) {
      return (
        <span style={{ fontSize: 11, color: "#4caf50", fontWeight: 600 }}>
          ✓ OK ({item.latencyMs}ms)
        </span>
      );
    }
    return (
      <span style={{ fontSize: 11, color: "#f44336", display: "inline-flex", alignItems: "center", gap: 4 }}>
        <span title={item.detail}>✗ Error</span>
        <span style={{ fontSize: 10, color: "#ffb2b2", maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {item.detail}
        </span>
      </span>
    );
  }

  const isLightMode = false; // TODO: pass from parent if needed

  if (loading) {
    return (
      <div className="llm-settings-card">
        <div style={{ padding: 20, textAlign: "center", color: "var(--app-text)" }}>Loading sidecar configuration...</div>
      </div>
    );
  }

  if (!config) {
    return (
      <div className="llm-settings-card">
        <div style={{ padding: 20, textAlign: "center", color: "#ff9999" }}>Failed to load sidecar config</div>
      </div>
    );
  }

  return (
    <div className="llm-settings-card">
      <h3>Sidecar Services</h3>
      <p style={{ fontSize: 12, color: isLightMode ? "#4e6175" : "#9e9e9e", lineHeight: 1.45, marginBottom: 16 }}>
        Optional local services (embedder, vector store, fast helper, autocomplete) that Iris can use for enhanced capabilities.
      </p>

      <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
        <button className="setup-btn primary" onClick={handleAutoFill} disabled={loading}>
          Auto-Fill Zoo Baseline
        </button>
        <button className="setup-btn" onClick={handleSave} disabled={loading}>
          Save Sidecars
        </button>
        <button className="setup-btn" onClick={handleTest} disabled={probing || loading}>
          {probing ? "Testing..." : "Test Sidecars"}
        </button>
      </div>

      {saveStatus && (
        <div
          style={{
            marginBottom: 12,
            fontSize: 12,
            color: saveStatus.startsWith("Failed") || saveStatus.startsWith("Probe") ? "#ff9999" : "#7dd87d",
          }}
        >
          {saveStatus}
        </div>
      )}

      {/* Embedder */}
      <div style={{ marginBottom: 16, border: "1px solid var(--app-border)", borderRadius: 8, padding: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <input
            type="checkbox"
            checked={config.embedder.enabled}
            onChange={(e) => updateField("embedder", "enabled", e.target.checked)}
          />
          <span style={{ fontSize: 12, color: "var(--app-text)", fontWeight: 700 }}>Embedder</span>
          <span
            className="sidecar-tooltip"
            tabIndex={0}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 16,
              height: 16,
              borderRadius: "50%",
              background: "rgba(122,148,187,0.25)",
              color: "#9bb1d3",
              fontSize: 11,
              fontWeight: 700,
              cursor: "help",
              position: "relative",
            }}
          >
            ?
            <span
              style={{
                display: "none",
                position: "absolute",
                bottom: "100%",
                left: "50%",
                transform: "translateX(-50%)",
                marginBottom: 6,
                padding: "8px 10px",
                background: "#1a2332",
                color: "#dbe9ff",
                border: "1px solid rgba(122,148,187,0.4)",
                borderRadius: 6,
                fontSize: 11,
                lineHeight: 1.4,
                width: 280,
                zIndex: 1000,
                boxShadow: "0 4px 12px rgba(0,0,0,0.3)",
              }}
              className="sidecar-tooltip-text"
            >
              Converts code and notes into vectors for semantic search (bge-m3:latest, ~0.7–1.2 GB RAM).
            </span>
          </span>
          {healthReport && renderProbeBadge(healthReport.embedder)}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Base URL</label>
            <input
              type="text"
              value={config.embedder.baseUrl}
              onChange={(e) => updateField("embedder", "baseUrl", e.target.value)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Model</label>
            <input
              type="text"
              value={config.embedder.model}
              onChange={(e) => updateField("embedder", "model", e.target.value)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Dimensions</label>
            <input
              type="number"
              value={config.embedder.dimensions}
              onChange={(e) => updateField("embedder", "dimensions", parseInt(e.target.value) || 0)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
        </div>
        {renderPullControl("embedder", config.embedder.baseUrl, config.embedder.model, healthReport?.embedder)}
      </div>

      {/* Qdrant */}
      <div style={{ marginBottom: 16, border: "1px solid var(--app-border)", borderRadius: 8, padding: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <input
            type="checkbox"
            checked={config.qdrant.enabled}
            onChange={(e) => updateField("qdrant", "enabled", e.target.checked)}
          />
          <span style={{ fontSize: 12, color: "var(--app-text)", fontWeight: 700 }}>Qdrant Vector Store</span>
          <span
            className="sidecar-tooltip"
            tabIndex={0}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 16,
              height: 16,
              borderRadius: "50%",
              background: "rgba(122,148,187,0.25)",
              color: "#9bb1d3",
              fontSize: 11,
              fontWeight: 700,
              cursor: "help",
              position: "relative",
            }}
          >
            ?
            <span
              style={{
                display: "none",
                position: "absolute",
                bottom: "100%",
                left: "50%",
                transform: "translateX(-50%)",
                marginBottom: 6,
                padding: "8px 10px",
                background: "#1a2332",
                color: "#dbe9ff",
                border: "1px solid rgba(122,148,187,0.4)",
                borderRadius: 6,
                fontSize: 11,
                lineHeight: 1.4,
                width: 280,
                zIndex: 1000,
                boxShadow: "0 4px 12px rgba(0,0,0,0.3)",
              }}
              className="sidecar-tooltip-text"
            >
              Local vector database that stores and queries indexed project embeddings (localhost:6333).
            </span>
          </span>
          {healthReport && renderProbeBadge(healthReport.qdrant)}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>URL</label>
            <input
              type="text"
              value={config.qdrant.url}
              onChange={(e) => updateField("qdrant", "url", e.target.value)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Collection</label>
            <input
              type="text"
              value={config.qdrant.collection}
              onChange={(e) => updateField("qdrant", "collection", e.target.value)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
          <div style={{ gridColumn: "1 / -1" }}>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>API Key (optional)</label>
            <input
              type="password"
              value={config.qdrant.apiKey || ""}
              onChange={(e) => updateField("qdrant", "apiKey", e.target.value || undefined)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
        </div>
        
        {/* 4-Layer Dataweb Memory Status */}
        {config.qdrant.enabled && (
          <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid var(--app-border)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
              <span style={{ fontSize: 11, color: "var(--app-text)", fontWeight: 600 }}>4-Layer Dataweb Memory (iris_dataweb)</span>
              {datawebStatus && (
                <span style={{
                  fontSize: 10,
                  padding: "2px 6px",
                  borderRadius: 4,
                  background: datawebStatus.connected ? "rgba(76,175,80,0.2)" : "rgba(244,67,54,0.2)",
                  color: datawebStatus.connected ? "#4caf50" : "#f44336",
                  fontWeight: 600,
                }}>
                  {datawebStatus.connected ? "Connected" : "Offline"}
                </span>
              )}
            </div>
            {datawebStatus && datawebStatus.connected && (
              <div style={{ fontSize: 11, color: "var(--app-text-secondary)", marginBottom: 8 }}>
                General: {datawebStatus.generalCount} · Project: {datawebStatus.projectCount} · Repo: {datawebStatus.repoCount ?? 0} · Chat: {datawebStatus.chatCount}
              </div>
            )}
            <button
              className="setup-btn"
              onClick={handleSyncDatawebs}
              disabled={syncing || !config.qdrant.enabled}
              style={{ fontSize: 11, padding: "4px 8px" }}
            >
              {syncing ? "Syncing..." : "Sync Local Datawebs → Qdrant"}
            </button>
            {syncStatus && (
              <div style={{
                marginTop: 6,
                fontSize: 10,
                color: syncStatus.startsWith("Sync failed") || syncStatus.startsWith("Failed") ? "#f44336" : "#4caf50",
              }}>
                {syncStatus}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Fast Helper */}
      <div style={{ marginBottom: 16, border: "1px solid var(--app-border)", borderRadius: 8, padding: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <input
            type="checkbox"
            checked={config.fastHelper.enabled}
            onChange={(e) => updateField("fastHelper", "enabled", e.target.checked)}
          />
          <span style={{ fontSize: 12, color: "var(--app-text)", fontWeight: 700 }}>Fast Helper</span>
          <span
            className="sidecar-tooltip"
            tabIndex={0}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 16,
              height: 16,
              borderRadius: "50%",
              background: "rgba(122,148,187,0.25)",
              color: "#9bb1d3",
              fontSize: 11,
              fontWeight: 700,
              cursor: "help",
              position: "relative",
            }}
          >
            ?
            <span
              style={{
                display: "none",
                position: "absolute",
                bottom: "100%",
                left: "50%",
                transform: "translateX(-50%)",
                marginBottom: 6,
                padding: "8px 10px",
                background: "#1a2332",
                color: "#dbe9ff",
                border: "1px solid rgba(122,148,187,0.4)",
                borderRadius: 6,
                fontSize: 11,
                lineHeight: 1.4,
                width: 300,
                zIndex: 1000,
                boxShadow: "0 4px 12px rgba(0,0,0,0.3)",
              }}
              className="sidecar-tooltip-text"
            >
              Lightweight non-thinking model (~2 GB RAM, e.g. qwen2.5:3b) that offloads internal summaries and triage so your primary model stays focused on reasoning.
            </span>
          </span>
          {healthReport && renderProbeBadge(healthReport.fastHelper)}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Base URL</label>
            <input
              type="text"
              value={config.fastHelper.baseUrl}
              onChange={(e) => updateField("fastHelper", "baseUrl", e.target.value)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Model</label>
            <input
              type="text"
              value={config.fastHelper.model}
              onChange={(e) => updateField("fastHelper", "model", e.target.value)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
          <div style={{ gridColumn: "1 / -1" }}>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Purpose</label>
            <input
              type="text"
              value={config.fastHelper.purpose}
              onChange={(e) => updateField("fastHelper", "purpose", e.target.value)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
        </div>
        {renderPullControl("fastHelper", config.fastHelper.baseUrl, config.fastHelper.model, healthReport?.fastHelper)}
      </div>

      {/* Autocomplete FIM */}
      <div style={{ marginBottom: 16, border: "1px solid var(--app-border)", borderRadius: 8, padding: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <input
            type="checkbox"
            checked={config.autocompleteFim.enabled}
            onChange={(e) => updateField("autocompleteFim", "enabled", e.target.checked)}
          />
          <span style={{ fontSize: 12, color: "var(--app-text)", fontWeight: 700 }}>Autocomplete FIM</span>
          <span
            className="sidecar-tooltip"
            tabIndex={0}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 16,
              height: 16,
              borderRadius: "50%",
              background: "rgba(122,148,187,0.25)",
              color: "#9bb1d3",
              fontSize: 11,
              fontWeight: 700,
              cursor: "help",
              position: "relative",
            }}
          >
            ?
            <span
              style={{
                display: "none",
                position: "absolute",
                bottom: "100%",
                left: "50%",
                transform: "translateX(-50%)",
                marginBottom: 6,
                padding: "8px 10px",
                background: "#1a2332",
                color: "#dbe9ff",
                border: "1px solid rgba(122,148,187,0.4)",
                borderRadius: 6,
                fontSize: 11,
                lineHeight: 1.4,
                width: 300,
                zIndex: 1000,
                boxShadow: "0 4px 12px rgba(0,0,0,0.3)",
              }}
              className="sidecar-tooltip-text"
            >
              Fill-in-the-middle base model (~4.7 GB RAM) for offline inline code completion; leave off on 64 GB Macs if running heavy IDEs alongside a 35B model.
            </span>
          </span>
          {healthReport && renderProbeBadge(healthReport.autocompleteFim)}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Base URL</label>
            <input
              type="text"
              value={config.autocompleteFim.baseUrl}
              onChange={(e) => updateField("autocompleteFim", "baseUrl", e.target.value)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Model</label>
            <input
              type="text"
              value={config.autocompleteFim.model}
              onChange={(e) => updateField("autocompleteFim", "model", e.target.value)}
              style={{ width: "100%", padding: "5px 7px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", fontSize: 11 }}
            />
          </div>
        </div>
        {renderPullControl("autocompleteFim", config.autocompleteFim.baseUrl, config.autocompleteFim.model, healthReport?.autocompleteFim)}
      </div>
    </div>
  );
}