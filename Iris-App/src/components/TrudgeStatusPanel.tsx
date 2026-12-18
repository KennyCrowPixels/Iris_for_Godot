import { useState, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';

interface SkeletonStep {
  id: string;
  description: string;
  status: 'Pending' | 'InProgress' | 'Completed' | 'Failed';
  order: number;
}

interface MilestoneState {
  initial_interval: number;
  current_interval: number;
  consecutive_clean_passes: number;
  last_failed_gate: string | null;
}

interface AdaptationNote {
  id: string;
  content: string;
  confidence: number;
  provenance: 'user' | 'iris' | 'external_agent';
  scope: 'project' | 'universal';
  created_at: string;
}

interface TrudgeRunState {
  run_id: string;
  prompt: string;
  tier: 'Tier0' | 'Tier1' | 'Tier2' | 'Tier3';
  steps: SkeletonStep[];
  bookmarks: Array<{ content: string; timestamp: string; source: string }>;
  corrections: string[];
  milestone_state: MilestoneState;
  adaptation_notes: { notes: AdaptationNote[] };
  context_usage_percent: number;
  created_at: string;
  updated_at: string;
}

export default function TrudgeStatusPanel() {
  const [activeRuns, setActiveRuns] = useState<TrudgeRunState[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [adaptationNotes, setAdaptationNotes] = useState<AdaptationNote[]>([]);
  const [showNotes, setShowNotes] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const selectedRun = activeRuns.find(r => r.run_id === selectedRunId) || activeRuns[0] || null;

  useEffect(() => {
    loadActiveRuns();
    loadAdaptationNotes();
    const interval = setInterval(() => {
      loadActiveRuns();
      loadAdaptationNotes();
    }, 3000);
    return () => clearInterval(interval);
  }, []);

  const loadActiveRuns = async () => {
    try {
      const runs = await invoke<TrudgeRunState[]>('trudge_get_active_run');
      setActiveRuns(runs);
      if (runs.length > 0 && !selectedRunId) {
        setSelectedRunId(runs[0].run_id);
      }
    } catch (err) {
      console.error('Failed to load active runs:', err);
    }
  };

  const loadAdaptationNotes = async () => {
    try {
      const notes = await invoke<AdaptationNote[]>('trudge_list_adaptation_notes', { scope: null });
      setAdaptationNotes(notes);
    } catch (err) {
      console.error('Failed to load adaptation notes:', err);
    }
  };

  const handleResume = async () => {
    if (!selectedRun) return;
    setLoading(true);
    setError(null);
    try {
      await invoke('trudge_resume_run', { runId: selectedRun.run_id });
      await loadActiveRuns();
    } catch (err) {
      setError(`Resume failed: ${err}`);
    } finally {
      setLoading(false);
    }
  };

  const handleCancel = async () => {
    if (!selectedRun) return;
    setLoading(true);
    setError(null);
    try {
      await invoke('trudge_cancel_run', { runId: selectedRun.run_id });
      setSelectedRunId(null);
      await loadActiveRuns();
    } catch (err) {
      setError(`Cancel failed: ${err}`);
    } finally {
      setLoading(false);
    }
  };

  const handleClearNote = async (noteId: string) => {
    try {
      await invoke('trudge_clear_adaptation_note', { noteId });
      await loadAdaptationNotes();
    } catch (err) {
      setError(`Clear note failed: ${err}`);
    }
  };

  const getTierLabel = (tier: string) => {
    const tierMap: Record<string, string> = {
      'Tier0': 'Tier 0',
      'Tier1': 'Tier 1',
      'Tier2': 'Tier 2',
      'Tier3': 'Tier 3',
    };
    return tierMap[tier] || tier;
  };

  const getStepIcon = (status: string) => {
    switch (status) {
      case 'Completed': return '✓';
      case 'InProgress': return '→';
      case 'Failed': return '✗';
      default: return '○';
    }
  };

  const getProvenanceColor = (prov: string) => {
    switch (prov) {
      case 'user': return 'var(--app-accent)';
      case 'iris': return 'var(--app-primary)';
      case 'external_agent': return 'var(--app-warning)';
      default: return 'var(--app-text-muted)';
    }
  };

  if (activeRuns.length === 0) {
    return (
      <div className="trudge-status-panel">
        <div className="trudge-idle-state">
          <p>No active Trudge runs</p>
        </div>
      </div>
    );
  }

  return (
    <div className="trudge-status-panel">
      <div className="trudge-header">
        <h3>Active Trudge Run</h3>
        {activeRuns.length > 1 && (
          <select
            value={selectedRunId || ''}
            onChange={(e) => setSelectedRunId(e.target.value)}
            className="trudge-run-selector"
          >
            {activeRuns.map(run => (
              <option key={run.run_id} value={run.run_id}>
                {run.run_id.slice(0, 8)}... ({getTierLabel(run.tier)})
              </option>
            ))}
          </select>
        )}
      </div>

      {selectedRun && (
        <>
          <div className="trudge-tier-badge">
            <span className="tier-label">{getTierLabel(selectedRun.tier)}</span>
            <span className="context-usage">{Math.round(selectedRun.context_usage_percent)}% context</span>
          </div>

          <div className="trudge-skeleton-steps">
            <h4>Skeleton Steps</h4>
            <div className="steps-list">
              {selectedRun.steps.map(step => (
                <div key={step.id} className={`step-item step-${step.status.toLowerCase()}`}>
                  <span className="step-icon">{getStepIcon(step.status)}</span>
                  <span className="step-desc">{step.description}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="trudge-milestone">
            <h4>Milestone Review</h4>
            <div className="milestone-info">
              <span>Clean passes: {selectedRun.milestone_state.consecutive_clean_passes}</span>
              {selectedRun.milestone_state.last_failed_gate && (
                <span className="failed-gate">Last failed: {selectedRun.milestone_state.last_failed_gate}</span>
              )}
            </div>
          </div>

          <div className="trudge-controls">
            <button
              onClick={handleResume}
              disabled={loading || !selectedRun}
              className="trudge-btn trudge-resume-btn"
              style={{
                opacity: loading ? 0.45 : 1,
                cursor: loading ? 'default' : 'pointer'
              }}
            >
              Resume
            </button>
            <button
              onClick={handleCancel}
              disabled={loading || !selectedRun}
              className="trudge-btn trudge-cancel-btn"
              style={{
                opacity: loading ? 0.45 : 1,
                cursor: loading ? 'default' : 'pointer'
              }}
            >
              Stop
            </button>
          </div>

          {error && (
            <div className="trudge-error">
              {error}
            </div>
          )}
        </>
      )}

      <div className="trudge-adaptation-notes">
        <button
          onClick={() => setShowNotes(!showNotes)}
          className="notes-toggle"
        >
          {showNotes ? '▼' : '▶'} Adaptation Notes ({adaptationNotes.length})
        </button>
        {showNotes && (
          <div className="notes-list">
            {adaptationNotes.length === 0 ? (
              <p className="no-notes">No adaptation notes</p>
            ) : (
              adaptationNotes.map(note => (
                <div key={note.id} className="note-item">
                  <div className="note-header">
                    <span className="note-provenance" style={{ color: getProvenanceColor(note.provenance) }}>
                      {note.provenance}
                    </span>
                    <span className="note-confidence">{Math.round(note.confidence * 100)}%</span>
                    <button
                      onClick={() => handleClearNote(note.id)}
                      className="note-clear-btn"
                    >
                      Clear
                    </button>
                  </div>
                  <div className="note-content">{note.content}</div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}