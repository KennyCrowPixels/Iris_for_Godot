import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** One entry of the live Rust tool catalog (from `get_tool_catalog`). */
type ToolCatalogEntry = {
  name: string;
  summary: string;
  read_only: boolean;
  requires_approval: boolean;
  enabled_by_flag: boolean;
  enabled_by: string;
};

const TOGGLES_KEY = "iris.toolToggles.v1";

function loadToggles(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(TOGGLES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveToggles(toggles: Record<string, boolean>) {
  try { localStorage.setItem(TOGGLES_KEY, JSON.stringify(toggles)); } catch { /* ignore */ }
}

/**
 * Live Tools Center: renders the Rust runtime tool catalog with persisted
 * per-tool enable/disable toggles and safe availability pings. Custom
 * instruction tools are managed separately in the Tools tab.
 */
export default function ToolsCenterPanel() {
  const [entries, setEntries] = useState<ToolCatalogEntry[]>([]);
  const [toggles, setToggles] = useState<Record<string, boolean>>(loadToggles);
  const [status, setStatus] = useState("");
  const [busyTool, setBusyTool] = useState("");
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const catalog = await invoke<ToolCatalogEntry[]>("get_tool_catalog");
      setEntries(Array.isArray(catalog) ? catalog : []);
    } catch (error) {
      setStatus(`Could not load tool catalog: ${String(error)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  function toggleTool(name: string, enabled: boolean) {
    const next = { ...toggles, [name]: enabled };
    setToggles(next);
    saveToggles(next);
    setStatus(`${name} ${enabled ? "enabled" : "disabled"} for planning context.`);
  }

  async function pingTool(name: string) {
    setBusyTool(name);
    setStatus("");
    try {
      const result = await invoke<{ available: boolean; status: string }>("ping_tool", { name });
      setStatus(`${name}: ${result.status}`);
    } catch (error) {
      setStatus(`${name} ping failed: ${String(error)}`);
    } finally {
      setBusyTool("");
    }
  }

  return (
    <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 12, background: "var(--app-panel-bg)" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
        <div style={{ fontWeight: 700, color: "var(--app-text)" }}>Live Rust tool catalog</div>
        <button className="setup-btn" disabled={loading} onClick={() => void refresh()}>
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>
      <div style={{ fontSize: 12, color: "var(--app-text)", opacity: 0.75, marginBottom: 10 }}>
        These are the tools the Rust runtime actually exposes. Toggles persist locally; pings are safe and never mutate state.
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 10 }}>
        {entries.map((entry) => {
          const userEnabled = toggles[entry.name] !== false;
          const available = entry.enabled_by_flag && userEnabled;
          return (
            <div key={entry.name} style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-input-bg)", opacity: available ? 1 : 0.6 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                <strong style={{ color: "var(--app-text)" }}>{entry.name}</strong>
                <label style={{ fontSize: 11, color: "var(--app-text)", display: "flex", alignItems: "center", gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={userEnabled}
                    onChange={(e) => toggleTool(entry.name, e.target.checked)}
                  />
                  Enabled
                </label>
              </div>
              <div style={{ fontSize: 12, color: "var(--app-text)", opacity: 0.85, marginBottom: 8 }}>{entry.summary}</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                <span style={{ fontSize: 11, border: "1px solid var(--app-border)", borderRadius: 999, padding: "2px 8px", color: "var(--app-text)" }}>
                  {entry.read_only ? "read-only" : "mutating"}
                </span>
                {entry.requires_approval && (
                  <span style={{ fontSize: 11, border: "1px solid var(--app-border)", borderRadius: 999, padding: "2px 8px", color: "var(--app-text)" }}>
                    approval
                  </span>
                )}
                {!entry.enabled_by_flag && (
                  <span style={{ fontSize: 11, border: "1px solid var(--app-border)", borderRadius: 999, padding: "2px 8px", color: "var(--app-text)" }}>
                    off ({entry.enabled_by})
                  </span>
                )}
              </div>
              <button
                className="setup-btn"
                disabled={busyTool === entry.name}
                onClick={() => void pingTool(entry.name)}
              >
                {busyTool === entry.name ? "Pinging…" : "Check"}
              </button>
            </div>
          );
        })}
        {!entries.length && !loading && (
          <div style={{ color: "var(--app-text)", fontSize: 13 }}>No runtime tools reported.</div>
        )}
      </div>
      {status && <div role="status" style={{ marginTop: 10, fontSize: 12, color: "var(--app-text)", opacity: 0.85 }}>{status}</div>}
    </div>
  );
}