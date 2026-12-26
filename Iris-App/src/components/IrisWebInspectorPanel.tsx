import { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";

type NodeKind = "Fact" | "Preference" | "Decision" | "Correction" | "OpenLoop" | "Pointer";
type Provenance = "User" | "Iris" | "ExternalAgent" | "ToolVerified";

interface Synapse {
  target_id: string;
  relation: string;
  weight: number;
}

interface NeuralNode {
  id: string;
  scope: string;
  kind: NodeKind;
  summary: string;
  entity_tags: string[];
  confidence: number;
  importance: number;
  decay_rate: number;
  utility_weight: number;
  access_count: number;
  provenance: Provenance;
  created_at: string;
  updated_at: string;
  last_accessed_at: string;
  superseded_by: string | null;
  active: boolean;
  synapses: Synapse[];
}

interface QdrantRebuildResult {
  indexed: number;
  skipped_superseded: number;
  qdrant_online: boolean;
  error: string | null;
}

interface IrisWebInspectorPanelProps {
  activeProjectId: string | null;
  isLightMode: boolean;
}

export function IrisWebInspectorPanel({ activeProjectId, isLightMode }: IrisWebInspectorPanelProps) {
  const [scope, setScope] = useState<"Universal" | "Project">("Universal");
  const [nodes, setNodes] = useState<NeuralNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeOnly, setActiveOnly] = useState(true);
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildResult, setRebuildResult] = useState<QdrantRebuildResult | null>(null);

  const currentScope = scope === "Universal" ? "universal" : activeProjectId ? `project_${activeProjectId}` : "universal";

  useEffect(() => {
    void loadNodes();
  }, [currentScope, activeOnly]);

  async function loadNodes() {
    setLoading(true);
    setError(null);
    try {
      const result = await invoke<NeuralNode[]>("irisweb_list_nodes", {
        scope: currentScope,
        activeOnly,
      });
      setNodes(result);
    } catch (e: any) {
      setError(e?.message || String(e));
      setNodes([]);
    } finally {
      setLoading(false);
    }
  }

  async function rebuildVectorIndex() {
    setRebuilding(true);
    setError(null);
    setRebuildResult(null);
    try {
      const result = await invoke<QdrantRebuildResult>("irisweb_rebuild_qdrant_index", {
        scope: currentScope,
      });
      setRebuildResult(result);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setRebuilding(false);
    }
  }

  const activeNodes = nodes.filter((n) => n.active);
  const supersededNodes = nodes.filter((n) => !n.active);
  const edgeCount = nodes.reduce((sum, n) => sum + n.synapses.length, 0);

  return (
    <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
      <div style={{ marginBottom: 8, color: isLightMode ? "#26384d" : "#dbe9ff", fontWeight: 700, fontSize: 12 }}>
        Memory / Dataweb Inspector
      </div>

      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
        <label style={{ fontSize: 12, color: "var(--app-text)" }}>Scope:</label>
        <select
          value={scope}
          onChange={(e) => setScope(e.target.value as "Universal" | "Project")}
          style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", fontSize: 12 }}
        >
          <option value="Universal">Universal</option>
          <option value="Project" disabled={!activeProjectId}>
            Project {activeProjectId ? `(${activeProjectId})` : "(no active project)"}
          </option>
        </select>

        <label style={{ fontSize: 12, color: "var(--app-text)", marginLeft: 12 }}>
          <input
            type="checkbox"
            checked={activeOnly}
            onChange={(e) => setActiveOnly(e.target.checked)}
            style={{ marginRight: 4 }}
          />
          Active only
        </label>
      </div>

      <div style={{ display: "flex", gap: 16, fontSize: 11, color: isLightMode ? "#526272" : "#9da8b8", marginBottom: 10 }}>
        <span>Active: {activeNodes.length}</span>
        <span>Superseded: {supersededNodes.length}</span>
        <span>Edges: {edgeCount}</span>
      </div>

      <button
        className={`setup-btn${rebuilding ? " saving" : ""}`}
        onClick={() => void rebuildVectorIndex()}
        disabled={rebuilding}
        style={{ marginBottom: 10, opacity: rebuilding ? 0.6 : 1, cursor: rebuilding ? "progress" : "pointer" }}
      >
        {rebuilding ? "Rebuilding..." : "Rebuild Vector Index from .irisweb"}
      </button>

      {rebuildResult && (
        <div style={{ marginBottom: 10, padding: 8, borderRadius: 6, background: rebuildResult.qdrant_online ? "rgba(111, 191, 115, 0.1)" : "rgba(216, 178, 108, 0.1)", border: `1px solid ${rebuildResult.qdrant_online ? "#6fbf73" : "#d8b26c"}`, fontSize: 11, color: "var(--app-text)" }}>
          {rebuildResult.qdrant_online ? (
            <>
              Indexed: {rebuildResult.indexed} • Skipped (superseded): {rebuildResult.skipped_superseded}
            </>
          ) : (
            <>Qdrant offline — index not rebuilt</>
          )}
          {rebuildResult.error && <div style={{ marginTop: 4, color: "#e08a8a" }}>Error: {rebuildResult.error}</div>}
        </div>
      )}

      {loading && <div style={{ fontSize: 12, color: "var(--app-text)" }}>Loading nodes...</div>}
      {error && <div style={{ fontSize: 12, color: "#e08a8a", marginBottom: 8 }}>Error: {error}</div>}
      {!loading && !error && nodes.length === 0 && (
        <div style={{ fontSize: 12, color: isLightMode ? "#526272" : "#9da8b8" }}>No nodes found for this scope.</div>
      )}

      {!loading && !error && nodes.length > 0 && (
        <div style={{ display: "grid", gap: 6, maxHeight: 300, overflowY: "auto" }}>
          {nodes.map((node) => (
            <div
              key={node.id}
              style={{
                padding: 8,
                borderRadius: 6,
                border: "1px solid var(--app-border)",
                background: node.active ? "var(--app-surface)" : "rgba(137, 171, 204, 0.08)",
                opacity: node.active ? 1 : 0.7,
                fontSize: 11,
              }}
            >
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 4, flexWrap: "wrap" }}>
                <span style={{ fontWeight: 600, color: "var(--app-text)" }}>{node.kind}</span>
                <span style={{ padding: "2px 6px", borderRadius: 4, background: "rgba(var(--app-accent-rgb), 0.15)", color: "var(--app-accent)", fontSize: 10 }}>
                  {node.provenance}
                </span>
                <span style={{ color: isLightMode ? "#526272" : "#9da8b8", fontSize: 10 }}>
                  Confidence: {(node.confidence * 100).toFixed(0)}%
                </span>
                {!node.active && node.superseded_by && (
                  <span style={{ color: "#d8b26c", fontSize: 10 }}>→ Superseded by {node.superseded_by.slice(0, 8)}...</span>
                )}
              </div>
              <div style={{ color: "var(--app-text)", marginBottom: 4 }}>{node.summary}</div>
              {node.entity_tags.length > 0 && (
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  {node.entity_tags.map((tag, idx) => (
                    <span key={idx} style={{ padding: "2px 6px", borderRadius: 4, background: "rgba(137, 171, 204, 0.12)", color: isLightMode ? "#425971" : "#b8c3d4", fontSize: 10 }}>
                      {tag}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}