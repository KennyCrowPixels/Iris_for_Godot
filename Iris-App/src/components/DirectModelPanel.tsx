import { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";

export interface DirectModelBindings {
  organizerModel: string;
  coderModel: string;
  visionModel: string;
  summarizerModel: string;
  fastHelperModel: string;
  unifiedSingleModel: boolean;
}

type OllamaInstalledModel = {
  name: string;
  sizeBytes: number;
  parameterSize?: string;
  quantization?: string;
  modifiedAt?: string;
};

type ModelRuntimeParams = {
  numCtx?: number;
  numKeep?: number;
  numPredict?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  repeatPenalty?: number;
  repeatLastN?: number;
};

type ModelConfig = {
  coderEnabled: boolean;
  visionEnabled: boolean;
  summarizerEnabled: boolean;
  customModels: any[];
  modelNotes: Record<string, string>;
  statusVerbs: Record<string, string>;
  organizerModel?: string;
  coderModel?: string;
  summarizerModel?: string;
  visionModel?: string;
  fastHelperModel?: string;
  unifiedSingleModel: boolean;
  keepAlive?: string;
  ollamaBaseUrl?: string;
  modelParams?: Record<string, ModelRuntimeParams>;
  inferenceProvider?: {
    kind?: "ollama" | "openai_compatible";
    label?: string;
    base_url?: string;
    api_key?: string | null;
    selected_model?: string;
  };
};

type ProfileBlueprint = {
  profile: string;
  scaleLabel: string;
  organizerCtx: number;
  numPredict: number;
  plannerBudget: number;
  reposEnabled: boolean;
  mcpMode: string;
  recommendedModel: string;
  recommendedEmbedder: string;
  bestInstalledModel?: string | null;
  recommendedInstalled: boolean;
};

const isLegacyWrapperTag = (name: string) => String(name || "").toLowerCase().startsWith("iris-");

export function DirectModelPanel({ onBindingsChange }: { onBindingsChange?: (bindings: DirectModelBindings) => void }) {
  const [installedModels, setInstalledModels] = useState<OllamaInstalledModel[]>([]);
  const [modelConfig, setModelConfig] = useState<ModelConfig | null>(null);
  const [modelfilesDir, setModelfilesDir] = useState("");
  const [ollamaBaseUrl, setOllamaBaseUrl] = useState("http://127.0.0.1:11434");
  const [keepAlive, setKeepAlive] = useState("30m");
  const [unifiedSingleModel, setUnifiedSingleModel] = useState(false);
  const [organizerModel, setOrganizerModel] = useState("");
  const [coderModel, setCoderModel] = useState("");
  const [visionModel, setVisionModel] = useState("");
  const [summarizerModel, setSummarizerModel] = useState("");
  const [fastHelperModel, setFastHelperModel] = useState("");
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [restartingOllama, setRestartingOllama] = useState(false);
  const [restartStatus, setRestartStatus] = useState<string | null>(null);

  useEffect(() => {
    loadAll();
  }, []);

  async function loadAll() {
    setLoading(true);
    try {
      const [models, config, dir] = await Promise.all([
        invoke<OllamaInstalledModel[]>("list_ollama_models", { baseUrl: ollamaBaseUrl }),
        invoke<ModelConfig>("get_model_config"),
        invoke<string>("get_modelfiles_dir_path"),
      ]);
      setInstalledModels(models);
      setModelConfig(config);
      setModelfilesDir(dir);
      setOllamaBaseUrl(config.ollamaBaseUrl || "http://127.0.0.1:11434");
      setKeepAlive(config.keepAlive || "30m");
      setUnifiedSingleModel(config.unifiedSingleModel);
      setOrganizerModel(config.organizerModel || "");
      setCoderModel(config.coderModel || "");
      setVisionModel(config.visionModel || "");
      setSummarizerModel(config.summarizerModel || "");
      setFastHelperModel(config.fastHelperModel || "");

      // Retire the legacy iris-* wrapper fallback: when the organizer binding is
      // empty or still an iris-* tag and real chat models are installed, auto-bind
      // the best installed model from the profile blueprint and persist it.
      const organizer = (config.organizerModel || "").trim();
      const needsRebind = !organizer || isLegacyWrapperTag(organizer);
      if (needsRebind) {
        try {
          const flags = await invoke<{ modelProfile?: string }>("get_setup_flags");
          const blueprint = await invoke<ProfileBlueprint>("get_profile_blueprint", {
            profile: (flags?.modelProfile || "Medium").trim() || "Medium",
            baseUrl: config.ollamaBaseUrl || ollamaBaseUrl,
          });
          const best = (blueprint.bestInstalledModel || "").trim();
          if (best && models.some((m) => m.name === best)) {
            setOrganizerModel(best);
            const updated: ModelConfig = {
              ...config,
              organizerModel: best,
            };
            await invoke("save_model_config", { config: updated });
            setModelConfig(updated);
            setSaveStatus(`Auto-bound organizer to ${best} (legacy iris-* wrapper retired).`);
            setTimeout(() => setSaveStatus(null), 5000);
          }
        } catch {
          // Blueprint unavailable (e.g. Ollama offline) — keep current binding.
        }
      }
    } catch (e: any) {
      setSaveStatus("Failed to load: " + (e?.message || e));
    } finally {
      setLoading(false);
    }
  }

  async function handleSave() {
    if (!modelConfig || saving) return;
    setSaving(true);
    try {
      const updated: ModelConfig = {
        ...modelConfig,
        organizerModel: organizerModel || undefined,
        coderModel: coderModel || undefined,
        visionModel: visionModel || undefined,
        summarizerModel: summarizerModel || undefined,
        fastHelperModel: fastHelperModel.trim() || undefined,
        unifiedSingleModel,
        keepAlive,
        ollamaBaseUrl,
      };
      await invoke("save_model_config", { config: updated });
      setSaveStatus("Saved — changes hot-applied, no restart needed.");
      // Notify parent of binding changes so Modelfile Customizer can update
      onBindingsChange?.({
        organizerModel,
        coderModel,
        visionModel,
        summarizerModel,
        fastHelperModel,
        unifiedSingleModel,
      });
      setTimeout(() => setSaveStatus(null), 4000);
    } catch (e: any) {
      setSaveStatus("Failed to save: " + (e?.message || e));
    } finally {
      setSaving(false);
    }
  }

  async function handleOpenFolder() {
    try {
      await invoke("open_modelfiles_folder");
    } catch (e: any) {
      setSaveStatus("Failed to open folder: " + (e?.message || e));
    }
  }

  function renderModelDropdown(
    label: string,
    value: string,
    onChange: (v: string) => void,
    hint?: string
  ) {
    // Legacy iris-* wrapper tags are hidden from the primary dropdown unless
    // they are currently bound (so an existing binding never silently changes).
    const visibleModels = installedModels.filter(
      (m) => !isLegacyWrapperTag(m.name) || m.name === value
    );
    const customValue = value && !installedModels.some((m) => m.name === value);
    return (
      <div style={{ marginBottom: 12 }}>
        <label style={{ display: "block", marginBottom: 4, fontSize: 12, color: "var(--app-text)", fontWeight: 600 }}>
          {label}
        </label>
        {hint && (
          <div style={{ marginBottom: 4, fontSize: 11, color: isLightMode ? "#5a7a9e" : "#9bb1d3", lineHeight: 1.4 }}>
            {hint}
          </div>
        )}
        <select
          value={value}
          onChange={(e) => onChange(e.target.value)}
          style={{
            width: "100%",
            padding: "6px 8px",
            borderRadius: 6,
            background: "var(--app-input-bg)",
            color: "var(--app-text)",
            border: "1px solid var(--app-border)",
            fontSize: 12,
          }}
        >
          <option value="">Not bound (uses profile defaults)</option>
          {visibleModels.map((m) => (
            <option key={m.name} value={m.name}>
              {m.name} {m.parameterSize ? `(${m.parameterSize})` : ""} {m.quantization ? m.quantization : ""}
            </option>
          ))}
          {customValue && <option value={value}>{value} (custom)</option>}
        </select>
      </div>
    );
  }

  const isLightMode = false; // TODO: pass from parent if needed

  if (loading) {
    return (
      <div className="llm-settings-card">
        <div style={{ padding: 20, textAlign: "center", color: "var(--app-text)" }}>Loading model configuration...</div>
      </div>
    );
  }

  return (
    <div className="llm-settings-card">
      <h3>Direct Model Bindings</h3>
      <p style={{ fontSize: 12, color: isLightMode ? "#4e6175" : "#9e9e9e", lineHeight: 1.45, marginBottom: 16 }}>
        Bind installed Ollama models directly to Iris roles without touching Modelfiles. Changes hot-apply instantly.
      </p>

      <div style={{ marginBottom: 16, border: "1px solid var(--app-border)", borderRadius: 8, padding: 12, background: isLightMode ? "rgba(93, 128, 168, 0.08)" : "#142131" }}>
        <div style={{ marginBottom: 8, fontSize: 12, color: "var(--app-text)", fontWeight: 700 }}>Canonical Modelfiles Folder</div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            type="text"
            value={modelfilesDir}
            readOnly
            style={{
              flex: 1,
              padding: "6px 8px",
              borderRadius: 6,
              background: "var(--app-input-bg)",
              color: "var(--app-text)",
              border: "1px solid var(--app-border)",
              fontSize: 11,
              fontFamily: "monospace",
            }}
          />
          <button className="setup-btn" onClick={handleOpenFolder} style={{ padding: "6px 12px", fontSize: 11 }}>
            Open Folder
          </button>
        </div>
      </div>

      <div style={{ marginBottom: 16 }}>
        <div style={{ marginBottom: 8, fontSize: 12, color: "var(--app-text)", fontWeight: 700 }}>Ollama Connection & Keep-Alive</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Base URL</label>
            <input
              type="text"
              value={ollamaBaseUrl}
              onChange={(e) => setOllamaBaseUrl(e.target.value)}
              onBlur={() => loadAll()}
              style={{
                width: "100%",
                padding: "6px 8px",
                borderRadius: 6,
                background: "var(--app-input-bg)",
                color: "var(--app-text)",
                border: "1px solid var(--app-border)",
                fontSize: 12,
              }}
            />
          </div>
          <div>
            <label style={{ display: "block", marginBottom: 4, fontSize: 11, color: "var(--app-text)" }}>Keep-Alive</label>
            <select
              value={keepAlive}
              onChange={(e) => setKeepAlive(e.target.value)}
              style={{
                width: "100%",
                padding: "6px 8px",
                borderRadius: 6,
                background: "var(--app-input-bg)",
                color: "var(--app-text)",
                border: "1px solid var(--app-border)",
                fontSize: 12,
              }}
            >
              <option value="30m">30m (default)</option>
              <option value="10m">10m</option>
              <option value="1h">1h</option>
              <option value="5m">5m</option>
              <option value="0">0 (unload immediately)</option>
            </select>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8, flexWrap: "wrap" }}>
          <button
            className="setup-btn"
            onClick={loadAll}
            style={{ padding: "6px 12px", fontSize: 11 }}
          >
            Refresh Models
          </button>
          <button
            className="setup-btn"
            onClick={async () => {
              setRestartingOllama(true);
              setRestartStatus(null);
              try {
                const result = await invoke<string>("restart_ollama_server");
                setRestartStatus(result);
                setTimeout(() => loadAll(), 600);
              } catch (e: any) {
                setRestartStatus("Failed: " + (e?.message || e));
              } finally {
                setRestartingOllama(false);
              }
            }}
            disabled={restartingOllama}
            style={{ padding: "6px 12px", fontSize: 11 }}
          >
            {restartingOllama ? "Restarting Ollama…" : "Start / Restart Ollama"}
          </button>
        </div>
        {restartStatus && (
          <div style={{ marginTop: 6, fontSize: 11, color: restartStatus.startsWith("Failed") ? "#ff9999" : "#7dd87d" }}>
            {restartStatus}
          </div>
        )}
      </div>

      <div style={{ marginBottom: 16 }}>
        <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <input
            type="checkbox"
            checked={unifiedSingleModel}
            onChange={(e) => setUnifiedSingleModel(e.target.checked)}
          />
          <span style={{ fontSize: 12, color: "var(--app-text)", fontWeight: 600 }}>Unified Single-Model Mode</span>
        </label>
        <div style={{ fontSize: 11, color: isLightMode ? "#5a7a9e" : "#9bb1d3", lineHeight: 1.45, marginBottom: 12 }}>
          Use the Organizer model directly for reasoning, coding, and native vision in one warm memory slot (recommended for 35B+ MoE models like qwen4-planner-256k on 64 GB Apple Silicon).
        </div>
      </div>

      <div style={{ marginBottom: 16 }}>
        <div style={{ marginBottom: 8, fontSize: 12, color: "var(--app-text)", fontWeight: 700 }}>Direct Role Model Bindings</div>
        {modelConfig?.inferenceProvider?.kind === "openai_compatible" && modelConfig?.inferenceProvider?.selected_model && (
          <div style={{ marginBottom: 12, padding: "8px 12px", background: "rgba(122,148,187,0.15)", borderRadius: 6, fontSize: 11, color: "#9fb2c9", lineHeight: 1.45 }}>
            Active provider: OpenAI-Compatible ({modelConfig.inferenceProvider.selected_model}) — Ollama role bindings below are used only when Ollama is selected.
          </div>
        )}
        {renderModelDropdown(
          "Organizer / Primary",
          organizerModel,
          setOrganizerModel,
          "Main reasoning model (always active)"
        )}
        {renderModelDropdown(
          "Coder",
          coderModel,
          setCoderModel,
          unifiedSingleModel ? "Routed to Organizer when Unified mode is ON" : "Dedicated coding model"
        )}
        {renderModelDropdown(
          "Vision",
          visionModel,
          setVisionModel,
          unifiedSingleModel ? "Routed to Organizer when Unified mode is ON" : "Dedicated vision model (image analysis)"
        )}
        {renderModelDropdown(
          "Summarizer",
          summarizerModel,
          setSummarizerModel,
          "Context compression model"
        )}
        {renderModelDropdown(
          "Fast Helper",
          fastHelperModel,
          setFastHelperModel,
          "Lightweight non-thinking sidecar helper for summaries/triage; empty falls back to the sidecar Fast Helper model."
        )}
      </div>

      <div className="llm-settings-actions">
        <button className={`setup-btn primary${saving ? " saving" : ""}`} disabled={saving} onClick={handleSave}>
          {saving ? "Saving…" : "Save & Hot-Apply (No Restart)"}
        </button>
      </div>

      {saveStatus && (
        <div
          style={{
            marginTop: 10,
            fontSize: 12,
            color: saveStatus.startsWith("Failed") ? "#ff9999" : "#7dd87d",
          }}
        >
          {saveStatus}
        </div>
      )}
    </div>
  );
}