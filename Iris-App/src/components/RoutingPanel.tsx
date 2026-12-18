import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** Per-stage LLM routing overrides, persisted via `save_model_config`. */
type StageRouting = {
  organizer: string;
  coder: string;
  summarizer: string;
  vision: string;
  fastHelper: string;
};

type ModelConfigFE = {
  coderEnabled: boolean;
  visionEnabled: boolean;
  summarizerEnabled: boolean;
  customModels: unknown[];
  modelNotes: Record<string, string>;
  statusVerbs: Record<string, string>;
  organizerModel?: string;
  coderModel?: string;
  summarizerModel?: string;
  visionModel?: string;
  fastHelperModel?: string;
  unifiedSingleModel?: boolean;
  keepAlive?: string;
  ollamaBaseUrl?: string;
  modelParams?: Record<string, unknown>;
};

const STAGES: { key: keyof StageRouting; field: keyof ModelConfigFE; label: string; fallback: string }[] = [
  { key: "organizer", field: "organizerModel", label: "Organizer / Reasoning", fallback: "iris-organizer:latest" },
  { key: "coder", field: "coderModel", label: "Coder", fallback: "iris-coder:latest" },
  { key: "summarizer", field: "summarizerModel", label: "Summarizer", fallback: "iris-summarizer:latest" },
  { key: "vision", field: "visionModel", label: "Vision", fallback: "iris-vision:latest" },
  { key: "fastHelper", field: "fastHelperModel", label: "Fast Helper", fallback: "sidecar fast helper" },
];

const EMPTY_ROUTING: StageRouting = { organizer: "", coder: "", summarizer: "", vision: "", fastHelper: "" };

function toRouting(config: ModelConfigFE): StageRouting {
  return {
    organizer: config.organizerModel ?? "",
    coder: config.coderModel ?? "",
    summarizer: config.summarizerModel ?? "",
    vision: config.visionModel ?? "",
    fastHelper: config.fastHelperModel ?? "",
  };
}

/**
 * Editable per-stage LLM routing for Settings -> LLMs. Each stage can be
 * bound to a direct Ollama tag; empty means the built-in fallback is used.
 * Save/Reset persist through `save_model_config` (backwards compatible:
 * every field is `#[serde(default)]` on the Rust side).
 */
export default function RoutingPanel() {
  const [routing, setRouting] = useState<StageRouting>(EMPTY_ROUTING);
  const [saved, setSaved] = useState<StageRouting>(EMPTY_ROUTING);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const config = await invoke<ModelConfigFE>("get_model_config");
      const next = toRouting(config);
      setRouting(next);
      setSaved(next);
    } catch (error) {
      setStatus(`Could not load routing: ${String(error)}`);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const dirty = STAGES.some(({ key }) => routing[key] !== saved[key]);

  async function save() {
    setBusy(true);
    try {
      const config = await invoke<ModelConfigFE>("get_model_config");
      const next: ModelConfigFE = {
        ...config,
        organizerModel: routing.organizer.trim() || undefined,
        coderModel: routing.coder.trim() || undefined,
        summarizerModel: routing.summarizer.trim() || undefined,
        visionModel: routing.vision.trim() || undefined,
        fastHelperModel: routing.fastHelper.trim() || undefined,
      };
      await invoke("save_model_config", { config: next });
      setSaved(routing);
      setStatus("Routing saved. New turns use these stage models.");
    } catch (error) {
      setStatus(`Save failed: ${String(error)}`);
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    setBusy(true);
    try {
      const config = await invoke<ModelConfigFE>("get_model_config");
      const next: ModelConfigFE = {
        ...config,
        organizerModel: undefined,
        coderModel: undefined,
        summarizerModel: undefined,
        visionModel: undefined,
        fastHelperModel: undefined,
      };
      await invoke("save_model_config", { config: next });
      const cleared = EMPTY_ROUTING;
      setRouting(cleared);
      setSaved(cleared);
      setStatus("Routing reset to built-in fallbacks.");
    } catch (error) {
      setStatus(`Reset failed: ${String(error)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 12, background: "var(--app-panel-bg)" }}>
      <div style={{ fontWeight: 700, marginBottom: 6, color: "var(--app-text)" }}>Per-stage LLM routing</div>
      <div style={{ fontSize: 12, color: "var(--app-text)", opacity: 0.75, marginBottom: 10 }}>
        Bind each stage to a direct Ollama tag. Leave a field empty to keep the built-in fallback model.
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "180px 1fr", gap: 8, alignItems: "center" }}>
        {STAGES.map((stage) => (
          <div key={stage.key} style={{ display: "contents" }}>
            <label htmlFor={`routing-${stage.key}`} style={{ fontSize: 12, color: "var(--app-text)" }}>
              {stage.label}
            </label>
            <input
              id={`routing-${stage.key}`}
              value={routing[stage.key]}
              placeholder={stage.fallback}
              onChange={(e) => setRouting((prev) => ({ ...prev, [stage.key]: e.target.value }))}
              style={{ padding: "7px 9px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
            />
          </div>
        ))}
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 12, alignItems: "center", flexWrap: "wrap" }}>
        <button className="setup-btn primary" disabled={!dirty || busy} onClick={() => void save()}>
          {dirty ? "Save Routing" : "Saved"}
        </button>
        <button className="setup-btn" disabled={busy} onClick={() => void reset()}>Reset</button>
        {status && <span role="status" style={{ fontSize: 12, color: "var(--app-text)", opacity: 0.8 }}>{status}</span>}
      </div>
    </div>
  );
}