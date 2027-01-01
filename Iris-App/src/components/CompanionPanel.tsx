// Step 4.2c-2: Toggleable Companion / Activity side panel.
// Header: compact swappable avatar/face stage driven by `companionState`.
// Body: live, uncapped, auto-scrolling list of reasoning steps / tool calls for
// the active or most recent prompt with compact timestamps, step durations and
// subtle ok/warn/error dots.

import { useEffect, useRef } from "react";

export type CompanionState =
  | "idle"
  | "thinking"
  | "reading"
  | "editing"
  | "running_tool"
  | "paused"
  | "error"
  | "recovering"
  | "writing"
  | "searching"
  | "verifying";

export type CompanionWorkLogEntry = {
  ts: number;
  text: string;
  durationMs?: number;
};

export type CompanionEntryStatus = "ok" | "warn" | "error";

// Single state-to-visual map so custom animated images/sprites can be dropped
// in later with minimal edits (swap the JSX inside each case).
const COMPANION_STATE_LABELS: Record<CompanionState, string> = {
  idle: "Idle",
  thinking: "Thinking",
  reading: "Reading",
  editing: "Editing",
  running_tool: "Running tool",
  paused: "Paused",
  error: "Error",
  recovering: "Adjusting...",
  writing: "Writing",
  searching: "Searching",
  verifying: "Verifying",
};

// PC-V1-COMPANION-PANEL: deterministic phrase pools per active state. The
// header label picks one phrase by seed so it varies per work-log step without
// jittering between renders of the same step.
const COMPANION_STATE_PHRASES: Record<CompanionState, string[]> = {
  idle: ["Idle"],
  thinking: ["Thinking…", "Working it through…", "Connecting the dots…"],
  reading: ["Reading…", "Looking at files…", "Taking it in…"],
  editing: ["Editing…", "Making changes…", "Tweaking things…"],
  running_tool: ["Running a tool…", "Doing the legwork…", "Hands busy…"],
  paused: ["Paused"],
  error: ["Hit a snag"],
  recovering: ["Adjusting…", "Reworking the approach…"],
  writing: ["Writing…", "Drafting a reply…", "Putting it together…"],
  searching: ["Searching…", "Scanning files…", "Looking around…"],
  verifying: ["Verifying…", "Checking work…", "Running checks…"],
};

const ERROR_PATTERN = /\b(error|failed|failure|exception|crash(ed)?|panic)\b/i;
const WARN_PATTERN = /\b(warn(ing)?|retry|retrying|timeout|timed out|slow|blocked|denied)\b/i;
const READ_PATTERN = /\b(read|reading|inspect|inspecting|scan(ning)?|search(ing)?|fetch|fetching|open(ed|ing)? file|view(ing)?)\b/i;
const EDIT_PATTERN = /\b(edit|editing|write|writing|patch|patching|apply|applying|save|saving|update|updating|insert|inserting|replace|replacing|mkdir|move file|delete file)\b/i;
const TOOL_PATTERN = /\b(tool|mcp|exec(ute|uting)?|command|shell|terminal|run(ning)? (a )?tool|invoke|subprocess)\b/i;
const RECOVERING_PATTERN = /recovering:|adjusting approach|pivoting strategy|retrying|loop guard auto-recovery/i;
const VERIFY_PATTERN = /\b(verify|verifying|reviewer|check(ing)? (build|tests|work)|verify_gate|cargo test|tsc|npm run check)\b/i;
const SEARCH_PATTERN = /\b(search|searching|scan|scanning|lookup|web search|grep)\b/i;

export function classifyCompanionEntry(text: string): CompanionEntryStatus {
  const normalized = String(text || "");
  if (ERROR_PATTERN.test(normalized)) return "error";
  if (WARN_PATTERN.test(normalized)) return "warn";
  return "ok";
}

/** Derive the companion visual state from the latest live work-log entry. */
export function deriveCompanionState(args: {
  latestEntry?: CompanionWorkLogEntry | null;
  isRunning?: boolean;
  isPaused?: boolean;
  isWriting?: boolean;
  lastStatus?: CompanionEntryStatus | null;
}): CompanionState {
  if (args.isPaused) return "paused";
  
  // Check for recovering state when running and text matches pattern
  const text = String(args.latestEntry?.text || "").toLowerCase();
  if (args.isRunning && RECOVERING_PATTERN.test(text)) return "recovering";
  
  // When not running and not paused, settle cleanly to idle unless explicitly in error state
  if (!args.isRunning) {
    const status = args.lastStatus || (args.latestEntry ? classifyCompanionEntry(args.latestEntry.text) : "ok");
    return status === "error" ? "error" : "idle";
  }
  
  // Running and not recovering - check for error state
  const status = args.lastStatus || (args.latestEntry ? classifyCompanionEntry(args.latestEntry.text) : "ok");
  if (status === "error") return "error";
  
  // PC-V1-COMPANION-PANEL: explicit writing flag wins while running.
  if (args.isWriting) return "writing";
  // Match verify/search before the generic tool/edit/read patterns so e.g.
  // "searching files" and "cargo test" land on the dedicated states.
  if (VERIFY_PATTERN.test(text)) return "verifying";
  if (SEARCH_PATTERN.test(text)) return "searching";
  // Map to activity states based on text patterns
  if (TOOL_PATTERN.test(text)) return "running_tool";
  if (EDIT_PATTERN.test(text)) return "editing";
  if (READ_PATTERN.test(text)) return "reading";
  return "thinking";
}

/**
 * Backwards-compatible avatar map for the 8 legacy upload slots: PC-V1 adds
 * writing/searching/verifying states that reuse existing slots when no
 * dedicated image has been uploaded. Exported pure helper so callers (e.g.
 * App.tsx) can apply it before passing `avatars` into CompanionPanel, whose
 * render expression stays the original `avatars[state] || avatars.idle`.
 */
export function withCompanionAvatarFallbacks(
  avatars: Partial<Record<CompanionState, string>> | undefined,
): Partial<Record<CompanionState, string>> | undefined {
  if (!avatars) return avatars;
  return {
    ...avatars,
    writing: avatars.writing ?? avatars.idle ?? avatars.thinking,
    searching: avatars.searching ?? avatars.reading ?? avatars.thinking,
    verifying: avatars.verifying ?? avatars.running_tool ?? avatars.thinking,
  };
}

/** Pure, deterministic label picker: seed omitted => index 0 (stable for old callers). */
export function companionStateLabel(state: CompanionState, seed?: number): string {
  const pool = COMPANION_STATE_PHRASES[state];
  if (!pool || pool.length === 0) return COMPANION_STATE_LABELS[state] || "Idle";
  if (seed === undefined || !Number.isFinite(seed)) return pool[0];
  const idx = ((Math.floor(seed) % pool.length) + pool.length) % pool.length;
  return pool[idx];
}

function formatClock(ts: number): string {
  const date = new Date(ts);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatStepDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
}

/** Step 4.2c-5: Compact whole-second elapsed timer for the header ("15s", "1m 12s"). */
export function formatElapsedSeconds(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec) || sec <= 0) return "";
  const seconds = Math.floor(sec);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

type CompanionPanelProps = {
  state: CompanionState;
  entries: CompanionWorkLogEntry[];
  /** Duration in ms for each entry (usually derived from consecutive timestamps). */
  durations?: Array<number | undefined>;
  isRunning?: boolean;
  assistantName?: string;
  /** Step 4.2c-5: Whole seconds elapsed on the current request; shown top-right while running. */
  elapsedSec?: number;
  /** C-1: Disk-backed avatar data URLs keyed by companion state. */
  avatars?: Partial<Record<CompanionState, string>>;
  /** C-1: Companion display name from disk-backed profile. */
  companionName?: string;
  /** MAC-W2B: Companion Quip Mode — user-selectable commentary verbosity. */
  quipMode?: import("./CompanionSettingsPanel").CompanionQuipMode;
};

export function CompanionPanel({ state, entries, durations, isRunning, assistantName = "Iris", elapsedSec, avatars: rawAvatars, companionName, quipMode }: CompanionPanelProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  // PC-V1-COMPANION-PANEL: writing/searching/verifying reuse the legacy slots.
  // Build a local map with the fallback chain (idle/thinking/reading/running_tool)
  // applied; the render expression below keeps the original
  // `avatars[state] || avatars.idle` shape via this local alias.
  const avatars = withCompanionAvatarFallbacks(rawAvatars);

  // Auto-scroll to the newest step whenever the log grows.
  useEffect(() => {
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [entries.length]);

  return (
    <aside className="companion-panel" aria-label={`${assistantName} activity panel`}>
      <div className="companion-header">
        <div className={`companion-avatar companion-avatar-${state}`} data-state={state} title={companionStateLabel(state)}>
          {/* C-1: Render disk-backed avatar image when available, fall back to CSS orb.
              PC-V1-COMPANION-PANEL: resolvedAvatars maps writing/searching/verifying
              onto legacy slots, so the expression below is unchanged. */}
          {(avatars?.[state] || avatars?.idle) ? (
            <img src={avatars[state] || avatars.idle} alt={`${companionName || assistantName} ${state}`} className="companion-avatar-img" />
          ) : (
            <svg viewBox="0 0 48 48" width="44" height="44" aria-hidden="true">
              <circle cx="24" cy="24" r="20" className="companion-orb" />
              <circle cx="17" cy="21" r="3" className="companion-eye" />
              <circle cx="31" cy="21" r="3" className="companion-eye" />
              <path d="M16 30 Q24 36 32 30" className="companion-mouth" fill="none" />
            </svg>
          )}
        </div>
        <div className="companion-header-text">
          <strong>{assistantName}</strong>
          <span className="companion-state-label">{companionStateLabel(state, entries.length)}</span>
        </div>
        {(isRunning || (elapsedSec ?? 0) > 0) && formatElapsedSeconds(elapsedSec) && (
          <span className="companion-elapsed" title="Elapsed time on this request">{formatElapsedSeconds(elapsedSec)}</span>
        )}
      </div>
      
      {/* MAC-W2B: Companion Quip Mode — display BMO-style commentary below state badge. */}
      {quipMode && quipMode !== "off" && (
        <div className="companion-quip">
          {/* Inline helper call — buildSimpleCompanionQuip is defined in App.tsx scope via import. */}
          {(function() {
            const latestText = entries[entries.length - 1]?.text;
            if (!latestText || !latestText.trim()) return "Just hanging out…";
            
            // Inline pattern matching for BMO-style quips.
            const text = String(latestText).toLowerCase();
            const fileMatch = latestText.match(/\b[\w\-/]+\.(gd|cs|ts|tsx|js|jsx|py|rs|json|md)\b/i);
            const target = fileMatch ? fileMatch[0] : (text.split(/\s+/).filter(w => w.length > 3)[0]?.replace(/[^\w\-]/g, "") || "it");
            
            if (/\b(read|reading|inspect|inspecting|scan(ning)?|search(ing)?|fetch|fetching)\b/i.test(text)) {
              return `Peeking at ${target}…`;
            }
            if (/\b(edit|editing|write|writing|patch|patching|apply|applying|save|saving|update|updating)\b/i.test(text)) {
              return `Patching ${target}…`;
            }
            if (/\b(run(ning)? (a )?tool|exec(ute|uting)?|command|shell|terminal|invoke)\b/i.test(text)) {
              return `Running checks on ${target}…`;
            }
            if (/\b(error|failed|failure|exception|crash(ed)?|panic)\b/i.test(text)) {
              return "Hmm, hit a snag — trying another angle…";
            }
            if (state === "thinking") return "Thinking it through…";
            if (state === "idle") return "Standing by…";
            return `Working on ${target}…`;
          })()}
        </div>
      )}
      
      <div className="companion-list" ref={listRef}>
        {entries.length === 0 && (
          <div className="companion-empty">No activity yet for this turn.</div>
        )}
        {entries.map((entry, idx) => {
          const status = classifyCompanionEntry(entry.text);
          const duration = durations?.[idx];
          return (
            <div key={`${entry.ts}_${idx}`} className={`companion-step companion-step-${status}`}>
              <span className={`companion-dot companion-dot-${status}`} aria-hidden="true" />
              <span className="companion-step-time">{formatClock(entry.ts)}</span>
              {duration !== undefined && Number.isFinite(duration) && (
                <span className="companion-step-duration">{formatStepDuration(duration)}</span>
              )}
              <span className="companion-step-text" title={entry.text}>{entry.text}</span>
            </div>
          );
        })}
      </div>
    </aside>
  );
}

export default CompanionPanel;