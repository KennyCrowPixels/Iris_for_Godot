import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { normalizeHardwareRecommendations } from "../lib/settingsNormalization";

/**
 * RuntimesManagerPanel — Step 2.3b
 *
 * Two modes:
 * 1. mode="onboarding": Hardware-matched optional component checkboxes driven by
 *    scan_installed_runtimes + get_hardware_recommendations. Shows "Install Selected"
 *    and "Skip for Now" buttons.
 * 2. mode="manage": Live status badges, Install/Update/Start/Stop/Uninstall controls,
 *    live runtime-install-progress bar, error display inline, refresh callback.
 */

type RuntimeStatus = {
  name: string;
  installed: boolean;
  version: string | null;
  binaryPath: string | null;
  running: boolean;
  healthy: boolean;
};

type HardwareRecommendations = {
  profile: string;
  ram_gib: number;
  has_nvidia_rtx: boolean;
  recommended: string[];
  basalt_highlighted: boolean;
  cuda_consent_required: boolean;
};

type InstallProgress = {
  runtime: string;
  phase: string;
  progress_pct: number | null;
  message: string;
};

interface Props {
  mode: "onboarding" | "manage";
  onComplete?: () => void;
  onRefresh?: () => void;
}

export function RuntimesManagerPanel({ mode, onComplete, onRefresh }: Props) {
  const [runtimes, setRuntimes] = useState<RuntimeStatus[]>([]);
  const [recommendations, setRecommendations] = useState<HardwareRecommendations | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [cudaConsent, setCudaConsent] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<InstallProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);

  // Listen for install progress events
  useEffect(() => {
    if (mode !== "manage") return;
    
    const unlisten = listen<InstallProgress>("runtime-install-progress", (event) => {
      setProgress(event.payload);
      if (event.payload.phase === "complete") {
        setInstalling(false);
        void probe();
        onRefresh?.();
      }
    });
    
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [mode, onRefresh]);

  const probe = useCallback(async () => {
    setProbing(true);
    setError(null);
    try {
      const statuses = await invoke<RuntimeStatus[]>("scan_installed_runtimes", {});
      setRuntimes(statuses);
      
      if (mode === "onboarding") {
        const raw = await invoke<HardwareRecommendations>("get_hardware_recommendations", {});
        // Defensive: normalize the snake_case payload so a partial/missing
        // field can never throw during render.
        const recs = normalizeHardwareRecommendations(raw) as unknown as HardwareRecommendations;
        setRecommendations(recs);
        // Pre-select recommended runtimes that are missing
        const missing = (statuses ?? []).filter((r) => !r.installed).map((r) => r.name);
        setSelected(new Set((recs.recommended ?? []).filter((name) => missing.includes(name))));
      }
    } catch (e: any) {
      console.error("Runtime probe failed", e);
      setError(String(e));
    } finally {
      setProbing(false);
    }
  }, [mode]);

  useEffect(() => {
    void probe();
  }, [probe]);

  const handleToggle = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) {
        next.delete(name);
      } else {
        next.add(name);
      }
      return next;
    });
  };

  const handleInstallSelected = async () => {
    if (selected.size === 0) return;
    
    setInstalling(true);
    setError(null);
    setProgress(null);
    
    try {
      for (const name of selected) {
        await invoke("install_runtime", { runtimeName: name, useOfficialInstaller: false });
      }
      onComplete?.();
    } catch (e: any) {
      setError(String(e));
      setInstalling(false);
    }
  };

  const handleSkip = () => {
    onComplete?.();
  };

  const handleInstall = async (name: string) => {
    setInstalling(true);
    setError(null);
    setProgress(null);
    try {
      await invoke("install_runtime", { runtimeName: name, useOfficialInstaller: false });
      void probe();
      onRefresh?.();
    } catch (e: any) {
      setError(String(e));
    } finally {
      setInstalling(false);
    }
  };

  const handleUninstall = async (name: string) => {
    try {
      await invoke("uninstall_runtime", { runtimeName: name });
      void probe();
      onRefresh?.();
    } catch (e: any) {
      setError(String(e));
    }
  };

  const handleStart = async (name: string) => {
    try {
      await invoke("start_runtime", { runtimeName: name });
      void probe();
      onRefresh?.();
    } catch (e: any) {
      setError(String(e));
    }
  };

  const handleStop = async (name: string) => {
    try {
      await invoke("stop_runtime", { runtimeName: name });
      void probe();
      onRefresh?.();
    } catch (e: any) {
      setError(String(e));
    }
  };

  function statusBadge(rt: RuntimeStatus) {
    if (rt.running && rt.healthy) return { label: "Running", color: "#7dd87d" };
    if (rt.installed) return { label: "Installed", color: "#8fb2ff" };
    return { label: "Not Installed", color: "#ffb2b2" };
  }

  // ── Onboarding Mode ────────────────────────────────────────────────────────
  if (mode === "onboarding") {
    return (
      <div className="llm-settings-card">
        <h3>Optional Components</h3>
        <p>
          Based on your hardware ({recommendations?.profile || "detecting"}), we recommend installing
          these optional components for the best Iris experience.
        </p>
        
        {error && <p className="setup-error">{error}</p>}
        
        {probing ? (
          <p>Detecting installed runtimes…</p>
        ) : recommendations ? (
          <>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 16 }}>
              {runtimes.map((rt) => {
                const isRecommended = (recommendations.recommended ?? []).includes(rt.name);
                const isHighlighted = rt.name === "basalt-ada" && recommendations.basalt_highlighted;
                
                return (
                  <label
                    key={rt.name}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      border: isHighlighted ? "2px solid #7dd87d" : "1px solid var(--app-border)",
                      borderRadius: 8,
                      padding: "10px 12px",
                      background: rt.installed ? "var(--app-panel-bg)" : "transparent",
                      opacity: rt.installed ? 0.6 : 1,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={selected.has(rt.name)}
                      disabled={rt.installed}
                      onChange={() => handleToggle(rt.name)}
                    />
                    <div style={{ flex: 1 }}>
                      <div style={{ fontWeight: 700 }}>{rt.name}</div>
                      <div style={{ fontSize: 12, opacity: 0.85 }}>
                        {rt.installed ? "Already installed" : isRecommended ? "Recommended" : "Optional"}
                      </div>
                    </div>
                    {isHighlighted && (
                      <span style={{ fontSize: 11, color: "#7dd87d", fontWeight: 700 }}>
                        RTX 40xx Detected
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
            
            {recommendations.cuda_consent_required && (
              <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 16 }}>
                <input
                  type="checkbox"
                  checked={cudaConsent}
                  onChange={(e) => setCudaConsent(e.target.checked)}
                />
                <span style={{ fontSize: 12 }}>
                  I consent to downloading NVIDIA CUDA 13 DLLs (cublas64_13.dll, cublasLt64_13.dll)
                  from NVIDIA's official servers for Basalt-Ada GPU acceleration.
                </span>
              </label>
            )}
            
            <div className="llm-settings-actions">
              <button
                className="setup-btn primary"
                disabled={selected.size === 0 || installing}
                onClick={handleInstallSelected}
              >
                {installing ? "Installing…" : `Install Selected (${selected.size})`}
              </button>
              <button className="setup-btn" onClick={handleSkip}>
                Skip for Now
              </button>
            </div>
          </>
        ) : (
          <p>Loading hardware recommendations…</p>
        )}
      </div>
    );
  }

  // ── Manage Mode ────────────────────────────────────────────────────────────
  return (
    <div className="llm-settings-card">
      <h3>Runtimes Manager</h3>
      <p>
        Install, update, start, stop, and uninstall the inference runtimes and sidecars
        used by Iris.
      </p>
      
      {error && <p className="setup-error">{error}</p>}
      
      {progress && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4 }}>
            {progress.runtime}: {progress.phase}
          </div>
          {progress.progress_pct != null && (
            <div className="setup-progress-bar">
              <div
                className="setup-progress-fill"
                style={{ width: `${progress.progress_pct}%` }}
              />
            </div>
          )}
          <div style={{ fontSize: 11, opacity: 0.85 }}>{progress.message}</div>
        </div>
      )}
      
      <div className="llm-settings-actions" style={{ marginBottom: 12 }}>
        <button className="setup-btn" disabled={probing || installing} onClick={() => void probe()}>
          {probing ? "Refreshing…" : "Refresh Status"}
        </button>
      </div>
      
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {runtimes.map((rt) => {
          const badge = statusBadge(rt);
          return (
            <div
              key={rt.name}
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
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontWeight: 700 }}>{rt.name}</div>
                {rt.version && (
                  <div style={{ fontSize: 11, opacity: 0.7 }}>v{rt.version}</div>
                )}
                {rt.binaryPath && (
                  <div style={{ fontSize: 11, opacity: 0.7, wordBreak: "break-all" }}>
                    {rt.binaryPath}
                  </div>
                )}
              </div>
              <span style={{ fontSize: 12, fontWeight: 700, color: badge.color, whiteSpace: "nowrap" }}>
                {badge.label}
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                {!rt.installed && (
                  <button
                    className="setup-btn"
                    disabled={installing}
                    onClick={() => handleInstall(rt.name)}
                    style={{ fontSize: 11, padding: "4px 8px" }}
                  >
                    Install
                  </button>
                )}
                {rt.installed && !rt.running && (
                  <button
                    className="setup-btn"
                    disabled={installing}
                    onClick={() => handleStart(rt.name)}
                    style={{ fontSize: 11, padding: "4px 8px" }}
                  >
                    Start
                  </button>
                )}
                {rt.running && (
                  <button
                    className="setup-btn"
                    disabled={installing}
                    onClick={() => handleStop(rt.name)}
                    style={{ fontSize: 11, padding: "4px 8px" }}
                  >
                    Stop
                  </button>
                )}
                {rt.installed && rt.name !== "ollama" && (
                  <button
                    className="setup-btn"
                    disabled={installing}
                    onClick={() => handleUninstall(rt.name)}
                    style={{ fontSize: 11, padding: "4px 8px", color: "#ffb2b2" }}
                  >
                    Uninstall
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}