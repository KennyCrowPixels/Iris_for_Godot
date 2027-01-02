import { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import ReactMarkdown from 'react-markdown';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { listen } from '@tauri-apps/api/event';
import { currentMonitor, getCurrentWindow, LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import pkg from '../package.json';
import { DragDropContext, Draggable, Droppable } from "@hello-pangea/dnd";
import { Activity, ArrowDown, ArrowRight, ArrowUp, BookOpen, Check, ChevronDown, ChevronRight, ClipboardList, Copy, GripVertical, ListChecks, Mic, PanelRightClose, Pause, Pencil, Play, Plus, RefreshCw, Square, Trash2, VolumeX, X } from "lucide-react";
import irisMark from "../src-tauri/icons/Iris_icon-1024px.png";
import { themeTokens } from "./lib/theme";
import { advanceTaskClock, intervalMilliseconds, nextRecurringRun, parseTaskOutcome, taskIsDue } from "./lib/automation";
import { VoiceRecognizer, speak, cancelSpeech, isSpeechRecognitionSupported, isSpeechSynthesisSupported } from "./lib/voice";
import { WhisperRecorder, WHISPER_SAMPLE_RATE, isMicCaptureSupported } from "./lib/whisperRecorder";
import { normalizeChatFontScale } from "./lib/chatFontScale";
import { computeResizeDimensions, resizeImageDataUrl, VISION_MAX_DIMENSION } from "./lib/imageResize";
import {
  mergeProjectDescriptionDrafts,
  mergeProjectManipulationRootDrafts,
  computeProjectDescriptionDirty,
  applyProjectDraftsToStore,
  projectWouldCycle,
  contributionBadge,
  normalizeAppendedProjectIds,
} from "./lib/projectDrafts";
import "@fontsource-variable/manrope";
import "./App.css";
import type { ChatMessage, Artifact } from "./types/models";
import {
  ensureOllamaServer,
  ensureModel,
} from "./lib/ollama";
import {
  listOpenTabs,
  readTabSnapshot, 
  persistSnapshot,
  migrateOpenTabsToSnapshotFormat,
  sanitizeTabTitles
} from "./state/memory";
import {
  updateMessagesAppendUser,
  insertLLMBubble,
  patchLastLLMBubble,
  clearProvisionalReply,
  reorderTabs,
  extractArtifacts,
} from "./state/tabs";
import useOllamaStream from "./hooks/useOllamaStream";
import OllamaSetupModal from "./components/OllamaSetupModal";
import ServerSettings from "./components/ServerSettings";
import ResearchHistory from "./components/ResearchHistory";
import { DirectModelPanel, DirectModelBindings } from "./components/DirectModelPanel";
import { SidecarSettingsPanel } from "./components/SidecarSettingsPanel";
import { RuntimesPanel } from "./components/RuntimesPanel";
import { RuntimesManagerPanel } from "./components/RuntimesManagerPanel";
import { ModelRecommendationsPanel } from "./components/ModelRecommendationsPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AutoApprovePopover, DEFAULT_AUTO_APPROVE_STATE, autoApproveGrantedCount, permissionModeIsActive, type AutoApproveState } from "./components/AutoApprovePopover";
import { RoleSelectorPopover, toggleSecondaryRole, validateCustomRoleDraft, type RoleDefinition } from "./components/RoleSelectorPopover";
import ToolsCenterPanel from "./components/ToolsCenterPanel";
import { ReasoningDrawer } from "./components/ReasoningDrawer";
import { ThinkingDots } from "./components/ThinkingDots";
import { CompanionPanel, deriveCompanionState } from "./components/CompanionPanel";
import { CompanionSettingsPanel, type CompanionAvatarMap, type CompanionAvatarState, type CompanionQuipMode, loadCompanionQuipMode, saveCompanionQuipMode, buildSimpleCompanionQuip } from "./components/CompanionSettingsPanel";
import TrudgeStatusPanel from "./components/TrudgeStatusPanel";
import { IrisWebInspectorPanel } from "./components/IrisWebInspectorPanel";
import { SuggestedPromptsBar, type SuggestedPromptItem } from "./components/SuggestedPromptsBar";
import { summarizeExchange } from "./lib/summarize";
import { toggleEntryWithDescendants, sanitizeRepoAssistantUrls } from "./lib/repoTreeHelpers";
import { allocateNextTabId, shouldRecallHistoryOnArrow, isDuplicateTabShortcut, buildDuplicatedTabPayload, DEFAULT_DUPLICATE_TAB_CARRY_OVER, type DuplicateTabCarryOver } from "./lib/tabHelpers";
import { startTabEmission, completeTabEmission, clearTabEmission, computeTabEmission, isNonModifierKey, type TabEmissionState } from "./lib/tabActivity";
import { PeerDevicesPanel } from "./components/PeerDevicesPanel";
import type { PeerHeartbeatCard, PeerTrustMode } from "./lib/peerDevices";

function toBackendTrustMode(mode: PeerTrustMode): "trusted" | "verified" | "untrusted" {
  if (mode === "delegated_autopilot") return "trusted";
  if (mode === "ask_locally") return "verified";
  return "untrusted";
}

function fromBackendTrustMode(mode: unknown): PeerTrustMode {
  if (mode === "trusted" || mode === "delegated_autopilot") return "delegated_autopilot";
  if (mode === "verified" || mode === "ask_locally") return "ask_locally";
  return "read_only";
}

function normalizePeerDevicesFromBackend(raw: unknown): Array<{
  id: string;
  displayName: string;
  baseUrl: string;
  trustMode: PeerTrustMode;
  enabled: boolean;
  defaultRoleIds: string[];
}> {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((d: any) => ({
      id: String(d?.id ?? ""),
      displayName: String(d?.displayName ?? d?.display_name ?? ""),
      baseUrl: String(d?.baseUrl ?? d?.base_url ?? ""),
      trustMode: fromBackendTrustMode(d?.trustMode ?? d?.trust_mode),
      enabled: Boolean(d?.enabled ?? true),
      defaultRoleIds: Array.isArray(d?.defaultRoleIds ?? d?.default_role_ids)
        ? (d.defaultRoleIds ?? d.default_role_ids)
        : [],
    }))
    .filter((d) => d.id && d.baseUrl);
}
import {
  SETTINGS_CHILD_TABS,
  WORKSPACE_CHILD_TABS,
  macrotabForChildTab,
  sanitizeChildTabForMacrotab,
  MACROTAB_DEFAULT_SUBTAB,
  prependProject,
  copyCodeBlockToClipboard,
  type MacrotabType,
  type SettingsChildTab,
  type WorkspaceChildTab,
} from "./lib/navigation";

declare global {
  interface Window { __TAURI__?: any }
}


const SUMMARY_MODEL = "iris-summarizer:latest";
const DEBUG_MEMORY = false;
const ENABLE_DEVELOPER_TOOLS = false;

type ModelStatus = "checking" | "ready" | "loading" | "error";

/**
 * Step 1.2: wraps every fenced code block in the chat markdown renderer with a
 * clean container: a slim top header bar showing the language label (when the
 * fence had one, e.g. `rust`, `zsh`, `gdscript`) plus a one-click Copy button
 * on the right. The <pre> body keeps horizontal scrolling so the header (and
 * its Copy button) never scrolls off-screen on wide lines.
 */
function CodeBlockShell({ language, children }: { language?: string; children?: React.ReactNode }) {
  const bodyRef = useRef<HTMLPreElement | null>(null);
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    // textContent of the <code> element is the exact raw source — the language
    // label lives only in the header bar and is never included.
    const text = bodyRef.current?.querySelector("code")?.textContent ?? "";
    await copyCodeBlockToClipboard(
      text,
      () => setCopied(true),
      () => setCopied(false),
      1500,
    );
  }

  return (
    <div className="code-block-wrapper">
      <div className="code-block-header">
        <span className="code-block-lang">{language || "code"}</span>
        <button
          type="button"
          className={`code-copy-btn${copied ? " copied" : ""}`}
          title={copied ? "Copied to clipboard" : "Copy code block"}
          aria-label={copied ? "Copied to clipboard" : "Copy code block"}
          onClick={(e) => { e.stopPropagation(); void handleCopy(); }}
        >
          {copied ? "Copied!" : "Copy"}
        </button>
      </div>
      <pre ref={bodyRef}>{children}</pre>
    </div>
  );
}
type WorkLogEntry = {
  ts: number;
  text: string;
  // How long this step took (time until the next step began). Older logs lack it; it is then
  // derived from consecutive timestamps.
  durationMs?: number;
};

type IrisActionTrace = {
  id: string;
  ts: number;
  action: string;
  reason: string;
  argsSummary: string;
  outcome: string;
};

type IrisMessageThinkingLog = {
  capturedAt: number;
  prompt: string;
  responseModel: string;
  plannerPath: string;
  plannerIntent: string;
  plannerStrategy: string;
  routeSummary: string;
  selectedProfile: string;
  profileReason: string;
  plannerPhase: string;
  plannerResumeHint: string;
  checkpointCount: number;
  suggestedGodotVersion: string;
  runtimePhase: string;
  elapsedMs?: number;
  workLog: WorkLogEntry[];
  actionTrace: IrisActionTrace[];
};

type MessageLogViewerState = {
  title: string;
  timestamp: string;
  log: IrisMessageThinkingLog | null;
};

type Message = { role: "user" | "llm"; text: string; images?: string[]; time?: number; thinkingLog?: unknown };
type AutonomousTaskIntervalUnit = "seconds" | "minutes" | "hours" | "days" | "custom";

type AutonomousTaskDraft = {
  id: string;
  title: string;
  collapsed: boolean;
  prompt: string;
  projectId: string | null;
  networkAllowed: boolean;
  runToCompletion: boolean;
  acceptanceCriteria: string;
  cognitiveDoc: string;
  intervalValue: string;
  intervalUnit: AutonomousTaskIntervalUnit;
  customSchedulePrompt: string;
};

type AutonomousScheduleKind = "none" | "countdown" | "datetime";

type AutonomousRunTelemetry = {
  ts: number;
  trigger: "auto" | "manual";
  pass: number;
  status: "complete" | "blocked" | "incomplete" | "unknown" | "error";
  reason: string;
  latencyMs: number;
  tabId: number;
  projectName: string;
  mcpCount: number;
  sshCount: number;
  actionCount: number;
  workLogCount: number;
  assistantChars: number;
};

type AutonomousTaskRuntime = {
  status: "idle" | "waiting" | "running" | "paused" | "error";
  scheduleKind: AutonomousScheduleKind;
  remainingMs: number;
  nextRunAt: number;
  repeatMs: number;
  lastRunAt: number;
  lastError: string;
  runCount: number;
  completionPasses: number;
  blockerCount: number;
  completionModeLastStatus: "complete" | "blocked" | "incomplete" | "unknown" | "error";
  customLabel: string;
  history: string[];
  telemetry: AutonomousRunTelemetry[];
  linkedTabId: number;
  lastResult: string;
  updatedAt: number;
};

const AUTONOMOUS_PANEL_PREFS_KEY = "iris_autonomous_panel_prefs";
const COMPANION_PANEL_PREFS_KEY = "iris_companion_panel_prefs";
// Step 4.2c-2: raised from 24 so long runs stop cutting off the per-turn
// reasoning log after ~8 tool actions.
const WORK_LOG_RETENTION_CAP = 300;
const AUTONOMOUS_TASKS_KEY = "iris_autonomous_tasks";
const AUTONOMOUS_RUNTIME_KEY = "iris_autonomous_runtime";
const TAB_ID_HWM_STORAGE_KEY = "iris_next_tab_id_hwm";
const DUPLICATE_TAB_CARRY_OVER_KEY = "iris_duplicate_tab_carry_over";

/** MAC-6: read persisted Duplicate Tab carry-over prefs (guarded, defaults to project-only). */
function readDuplicateTabCarryOver(): DuplicateTabCarryOver {
  try {
    const raw = localStorage.getItem(DUPLICATE_TAB_CARRY_OVER_KEY);
    if (!raw) return { ...DEFAULT_DUPLICATE_TAB_CARRY_OVER };
    const parsed = JSON.parse(raw);
    return {
      project: !!parsed?.project,
      overrides: !!parsed?.overrides,
      summary: !!parsed?.summary,
      taskNotes: !!parsed?.taskNotes,
      messages: !!parsed?.messages,
    };
  } catch {
    return { ...DEFAULT_DUPLICATE_TAB_CARRY_OVER };
  }
}

/**
 * MAC-2: Allocate next monotonic tab ID with localStorage-backed high-water mark.
 * Prevents recycling closed tab IDs that could collide with stale tab_N.json files on disk.
 */
function nextTabId(currentTabs: Tab[]): number {
  const existingIds = currentTabs.map((t) => t.id);
  let persistedHighWater = 0;
  
  try {
    const raw = localStorage.getItem(TAB_ID_HWM_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (!isNaN(parsed) && parsed > 0) {
        persistedHighWater = Math.floor(parsed);
      }
    }
  } catch {
    // localStorage unavailable or corrupted - fall back to in-memory only
  }

  const nextId = allocateNextTabId(existingIds, persistedHighWater);

  // Persist the new high-water mark
  try {
    localStorage.setItem(TAB_ID_HWM_STORAGE_KEY, String(nextId));
  } catch {
    // localStorage unavailable - tab IDs still work in-memory for this session
  }

  return nextId;
}

function createBlankAutonomousTask(): AutonomousTaskDraft {
  return {
    id: makeId("auto_task"),
    title: "New Task",
    collapsed: false,
    prompt: "",
    projectId: null,
    networkAllowed: false,
    runToCompletion: false,
    acceptanceCriteria: "",
    cognitiveDoc: "",
    intervalValue: "30",
    intervalUnit: "minutes",
    customSchedulePrompt: "",
  };
}

function readAutonomousPanelPrefs(): { enabled: boolean; collapsed: boolean } {
  try {
    const raw = localStorage.getItem(AUTONOMOUS_PANEL_PREFS_KEY);
    if (!raw) return { enabled: false, collapsed: false };
    const parsed = JSON.parse(raw);
    return {
      enabled: !!parsed?.enabled,
      collapsed: !!parsed?.collapsed,
    };
  } catch {
    return { enabled: false, collapsed: false };
  }
}

function readCompanionPanelPrefs(): { enabled: boolean; collapsed: boolean } {
  try {
    const raw = localStorage.getItem(COMPANION_PANEL_PREFS_KEY);
    if (!raw) return { enabled: true, collapsed: false }; // Default ON first launch only
    const parsed = JSON.parse(raw);
    return {
      enabled: !!parsed?.enabled,
      collapsed: !!parsed?.collapsed,
    };
  } catch {
    return { enabled: true, collapsed: false };
  }
}

function normalizeAutonomousTask(raw: any): AutonomousTaskDraft {
  const intervalUnit = String(raw?.intervalUnit || "minutes").toLowerCase();
  const allowedUnits: AutonomousTaskIntervalUnit[] = ["seconds", "minutes", "hours", "days", "custom"];
  return {
    id: String(raw?.id || makeId("auto_task")),
    title: String(raw?.title || "New Task"),
    collapsed: !!raw?.collapsed,
    prompt: String(raw?.prompt || ""),
    projectId: raw?.projectId ? String(raw.projectId) : null,
    networkAllowed: !!raw?.networkAllowed,
    runToCompletion: !!raw?.runToCompletion,
    acceptanceCriteria: String(raw?.acceptanceCriteria || ""),
    cognitiveDoc: String(raw?.cognitiveDoc || ""),
    intervalValue: String(raw?.intervalValue || ""),
    intervalUnit: allowedUnits.includes(intervalUnit as AutonomousTaskIntervalUnit)
      ? (intervalUnit as AutonomousTaskIntervalUnit)
      : "minutes",
    customSchedulePrompt: String(raw?.customSchedulePrompt || ""),
  };
}

function readAutonomousTasksFromStorage(): AutonomousTaskDraft[] {
  try {
    const raw = localStorage.getItem(AUTONOMOUS_TASKS_KEY);
    if (!raw) return [createBlankAutonomousTask()];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed.map(normalizeAutonomousTask) : [];
    return list.length ? list : [createBlankAutonomousTask()];
  } catch {
    return [createBlankAutonomousTask()];
  }
}

function createIdleAutonomousRuntime(): AutonomousTaskRuntime {
  return {
    status: "idle",
    scheduleKind: "none",
    remainingMs: 0,
    nextRunAt: 0,
    repeatMs: 0,
    lastRunAt: 0,
    lastError: "",
    runCount: 0,
    completionPasses: 0,
    blockerCount: 0,
    completionModeLastStatus: "unknown",
    customLabel: "",
    history: [],
    telemetry: [],
    linkedTabId: 0,
    lastResult: "",
    updatedAt: Date.now(),
  };
}

function parseIntervalValueToMs(value: string, unit: Exclude<AutonomousTaskIntervalUnit, "custom">): number {
  return intervalMilliseconds(value, unit);
}

function nextWeekdayTimestamp(dayIdx: number, fromTs: number): number {
  const now = new Date(fromTs);
  const target = new Date(fromTs);
  const today = now.getDay();
  let delta = dayIdx - today;
  if (delta <= 0) delta += 7;
  target.setDate(now.getDate() + delta);
  target.setHours(now.getHours(), now.getMinutes(), 0, 0);
  return target.getTime();
}

function parseCustomSchedulePrompt(raw: string): { kind: AutonomousScheduleKind; nextRunAt: number; repeatMs: number; label: string } {
  const prompt = String(raw || "").trim();
  if (!prompt) return { kind: "none", nextRunAt: 0, repeatMs: 0, label: "" };
  const parsedDate = Date.parse(prompt);
  if (Number.isFinite(parsedDate)) {
    return {
      kind: "datetime",
      nextRunAt: parsedDate,
      repeatMs: 0,
      label: `datetime: ${new Date(parsedDate).toLocaleString()}`,
    };
  }

  const everyMatch = prompt.match(/every\s+(\d+)\s*(second|seconds|minute|minutes|hour|hours|day|days)\b/i);
  if (everyMatch) {
    const n = Math.max(1, Number(everyMatch[1]));
    const unit = everyMatch[2].toLowerCase();
    const unitSec = unit.startsWith("second") ? 1 : unit.startsWith("minute") ? 60 : unit.startsWith("hour") ? 3600 : 86400;
    const repeatMs = n * unitSec * 1000;
    return {
      kind: "countdown",
      nextRunAt: 0,
      repeatMs,
      label: `every ${n} ${unit}`,
    };
  }

  const weekdays: Record<string, number> = {
    sunday: 0,
    monday: 1,
    tuesday: 2,
    wednesday: 3,
    thursday: 4,
    friday: 5,
    saturday: 6,
  };
  const weekdayMatch = prompt.match(/every\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i);
  if (weekdayMatch) {
    const idx = weekdays[weekdayMatch[1].toLowerCase()];
    const nextRunAt = nextWeekdayTimestamp(idx, Date.now());
    return {
      kind: "datetime",
      nextRunAt,
      repeatMs: 7 * 24 * 3600 * 1000,
      label: `weekly: ${weekdayMatch[1]}`,
    };
  }

  return { kind: "none", nextRunAt: 0, repeatMs: 0, label: "custom schedule stored" };
}

function buildRuntimeFromTaskDraft(task: AutonomousTaskDraft, existing?: AutonomousTaskRuntime): AutonomousTaskRuntime {
  const base = existing ? { ...existing } : createIdleAutonomousRuntime();
  const waitingStatus = base.status === "running" ? "running"
    : base.status === "paused" || base.status === "error" || base.status === "idle" ? base.status : "waiting";

  if (task.runToCompletion) {
    return { ...base, status: waitingStatus, scheduleKind: "countdown", repeatMs: 15000,
      remainingMs: base.scheduleKind === "countdown" ? base.remainingMs : 0,
      nextRunAt: base.nextRunAt || Date.now(), customLabel: "ongoing", updatedAt: Date.now() };
  }

  if (task.intervalUnit !== "custom") {
    const intervalMs = parseIntervalValueToMs(task.intervalValue, task.intervalUnit);
    if (intervalMs <= 0) {
      return {
        ...base,
        status: base.status === "paused" ? "paused" : "idle",
        scheduleKind: "none",
        remainingMs: 0,
        nextRunAt: 0,
        repeatMs: 0,
        customLabel: "",
        updatedAt: base.updatedAt || Date.now(),
      };
    }
    return {
      ...base,
      status: waitingStatus,
      scheduleKind: "countdown",
      remainingMs: base.scheduleKind === "countdown" && base.remainingMs > 0 ? base.remainingMs : intervalMs,
      nextRunAt: base.repeatMs === intervalMs ? base.nextRunAt : Date.now() + intervalMs,
      repeatMs: intervalMs,
      customLabel: `every ${task.intervalValue || "?"} ${task.intervalUnit}`,
      updatedAt: base.updatedAt || Date.now(),
    };
  }

  const parsed = parseCustomSchedulePrompt(task.customSchedulePrompt);
  if (parsed.kind === "countdown") {
    return {
      ...base,
      status: waitingStatus,
      scheduleKind: "countdown",
      remainingMs: base.scheduleKind === "countdown" && base.remainingMs > 0 ? base.remainingMs : parsed.repeatMs,
      nextRunAt: base.repeatMs === parsed.repeatMs ? base.nextRunAt : Date.now() + parsed.repeatMs,
      repeatMs: parsed.repeatMs,
      customLabel: parsed.label,
      updatedAt: base.updatedAt || Date.now(),
    };
  }
  if (parsed.kind === "datetime") {
    const nextRunAt = base.scheduleKind === "datetime" && base.nextRunAt > 0 ? base.nextRunAt : parsed.nextRunAt;
    return {
      ...base,
      status: waitingStatus,
      scheduleKind: "datetime",
      remainingMs: 0,
      nextRunAt,
      repeatMs: parsed.repeatMs,
      customLabel: parsed.label,
      updatedAt: base.updatedAt || Date.now(),
    };
  }

  return {
    ...base,
    status: base.status === "paused" ? "paused" : "idle",
    scheduleKind: "none",
    remainingMs: 0,
    nextRunAt: 0,
    repeatMs: 0,
    customLabel: parsed.label,
    updatedAt: base.updatedAt || Date.now(),
  };
}

function readAutonomousRuntimeFromStorage(): Record<string, AutonomousTaskRuntime> {
  try {
    const raw = localStorage.getItem(AUTONOMOUS_RUNTIME_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, AutonomousTaskRuntime> = {};
    for (const [taskId, value] of Object.entries(parsed as Record<string, any>)) {
      const v = value || {};
      out[String(taskId)] = {
        status: v.status === "running" ? "paused" : ["idle", "waiting", "paused", "error"].includes(String(v.status)) ? String(v.status) as any : "idle",
        scheduleKind: ["none", "countdown", "datetime"].includes(String(v.scheduleKind)) ? String(v.scheduleKind) as any : "none",
        remainingMs: Math.max(0, Number(v.remainingMs) || 0),
        nextRunAt: Math.max(0, Number(v.nextRunAt) || 0),
        repeatMs: Math.max(0, Number(v.repeatMs) || 0),
        lastRunAt: Math.max(0, Number(v.lastRunAt) || 0),
        lastError: String(v.lastError || ""),
        runCount: Math.max(0, Number(v.runCount) || 0),
        completionPasses: Math.max(0, Number(v.completionPasses) || 0),
        blockerCount: Math.max(0, Number(v.blockerCount) || 0),
        completionModeLastStatus: ["complete", "blocked", "incomplete", "unknown", "error"].includes(String(v.completionModeLastStatus))
          ? String(v.completionModeLastStatus) as any
          : "unknown",
        customLabel: String(v.customLabel || ""),
        history: Array.isArray(v.history) ? v.history.map((x: any) => String(x)).slice(-60) : [],
        telemetry: Array.isArray(v.telemetry)
          ? v.telemetry.map((entry: any) => ({
              ts: Math.max(0, Number(entry?.ts) || 0),
              trigger: entry?.trigger === "auto" ? "auto" : "manual",
              pass: Math.max(1, Number(entry?.pass) || 1),
              status: ["complete", "blocked", "incomplete", "unknown", "error"].includes(String(entry?.status))
                ? String(entry.status) as any
                : "unknown",
              reason: String(entry?.reason || ""),
              latencyMs: Math.max(0, Number(entry?.latencyMs) || 0),
              tabId: Math.max(0, Number(entry?.tabId) || 0),
              projectName: String(entry?.projectName || ""),
              mcpCount: Math.max(0, Number(entry?.mcpCount) || 0),
              sshCount: Math.max(0, Number(entry?.sshCount) || 0),
              actionCount: Math.max(0, Number(entry?.actionCount) || 0),
              workLogCount: Math.max(0, Number(entry?.workLogCount) || 0),
              assistantChars: Math.max(0, Number(entry?.assistantChars) || 0),
            })).slice(-30)
          : [],
        linkedTabId: Math.max(0, Number(v.linkedTabId) || 0),
        lastResult: String(v.lastResult || "").slice(-6000),
        updatedAt: Math.max(0, Number(v.updatedAt) || Date.now()),
      };
    }
    return out;
  } catch {
    return {};
  }
}

function formatAutonomousRemaining(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(safe / 86400);
  const hours = Math.floor((safe % 86400) / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function autonomousCognitiveDocTemplate(runToCompletion: boolean): string {
  // MAC-R1B: concise structured sections keep Task Notes readable for the user
  // and for Iris's next pass.
  const lines = [
    runToCompletion ? "# Completion Mode — Structured Task Notes" : "# Recurring Mode — Structured Task Notes",
    "",
    "## Objective",
    "- ",
    "",
    "## Confirmed Decisions / Key Facts",
    "- ",
    "",
    "## Checklist",
    "- [ ] ",
    "",
    "## Next Step",
    "- ",
  ];
  return lines.join("\n");
}

// MAC-R1B: compact bullet summary for Task Notes turn entries — never copy a raw
// full bubble; cap each entry at ~400 chars so the doc stays readable across passes.
const AUTONOMOUS_NOTES_ENTRY_MAX_CHARS = 400;

function summarizeAutonomousNotesEntry(text: string): string {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  let summary = cleaned.length > AUTONOMOUS_NOTES_ENTRY_MAX_CHARS
    ? `${cleaned.slice(0, AUTONOMOUS_NOTES_ENTRY_MAX_CHARS - 1).trimEnd()}…`
    : cleaned;
  const bulletLines = summary.split("\n").map((line) => line.trim()).filter(Boolean);
  if (bulletLines.length > 3) {
    summary = `${bulletLines.slice(0, 3).join(" ")} (+${bulletLines.length - 3} more)`;
  }
  return `- ${summary}`.slice(0, AUTONOMOUS_NOTES_ENTRY_MAX_CHARS);
}
type StartupStatus = {
  active: boolean;
  step: string;
  progress: number;
};

type SetupChecklistItem = {
  id: string;
  label: string;
  done: boolean;
  hint: string;
};

type CenterDialogState = {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
};

type PermissionMode = "balanced" | "always_ask" | "testing";
type ActionRisk = "low" | "medium" | "high";

type PermissionSettings = {
  mode: PermissionMode;
  alwaysAllowLowRisk: boolean;
  allowIterationWithoutPrompt: boolean;
  testingConfidenceThreshold: number;
  /** Master Autopilot toggle, synced with the Rust autoApproveEnabled setup flag. */
  autoApproveEnabled: boolean;
  /** Per-category auto-approve grants, synced with the Rust autoApproveCategories flag. */
  autoApproveCategories: AutoApproveState["categories"];
  /** Step 1.3: auto-approve prefixes for the scoped local terminal tool (run_command). */
  terminalAutoApprovePrefixes: string[];
  /** Step 4.2c-7: automatically recover from loop guards up to 3 times per turn. */
  autoRecoverLoopGuard: boolean;
};

type InlinePermissionRequest = {
  id: string;
  title: string;
  message: string;
  actionKey: string;
  risk: ActionRisk;
  confidence: number;
};

type AgentProficiency = {
  id: string;
  name: string;
  score: number;
};

type UserTurnPayload = {
  tab_id: number;
  input_text: string;
  images: string[];
  associated_project_id?: string | null;
  network_allowed?: boolean;
  resume_task?: boolean;
  primary_role_id?: string;
  secondary_role_ids?: string[];
};

type AgentTaskProgress = {
  taskId?: string;
  status: "running" | "paused" | "blocked" | "completed" | "cancelled";
  model: string;
  actions?: number;
  completedSteps?: number;
  totalSteps?: number;
  currentStep?: string | null;
  review?: string;
  contextTokens?: number;
  lastMessage?: string;
};

type ResolvePermissionPayload = {
  req_id: string;
  approved: boolean;
};

type IrisEvent =
  | { type: "Status"; payload: string }
  | { type: "AgentProgress"; payload: AgentTaskProgress }
  | { type: "Reasoning"; payload: string }
  | { type: "Delta"; payload: string }
  | { type: "ResetAnswer" }
  | { type: "GodotError"; payload: string }
  | {
      type: "PermissionRequest";
      payload: {
        req_id: string;
        action: string;
        target: string;
        risk_level: "safe" | "warn" | "critical";
      };
    }
  | { type: "ToolResult"; payload: { tool_name: string; status: string } }
  | { type: "Error"; payload: string }
  | { type: "Done"; payload: null };

type CognitiveRuntimePhase =
  | "idle"
  | "planning"
  | "executing"
  | "qa"
  | "paused"
  | "completed"
  | "failed";

type CognitiveRuntimeStatePayload = {
  phase: CognitiveRuntimePhase;
  resumePhase?: CognitiveRuntimePhase | null;
  goalId: string;
  goalLabel: string;
  currentStep: string;
  activeModel: string;
  lastTransitionAction: string;
  lastTransitionAt: number;
  startedAt: number;
  completedAt: number;
  failedAt: number;
  pausedAt: number;
  pauseReason: string;
  failureReason: string;
  iterationCount: number;
};

type RuntimeNotificationPrefs = {
  miniPlayerEnabled: boolean;
  notifyMilestones: boolean;
  notifyCompletion: boolean;
  notifyBlockers: boolean;
  quietMode: boolean;
};

type CognitiveDocVersionPayload = {
  goalId: string;
  docType: string;
  version: number;
  ts: number;
  author: string;
  content: string;
  metadata?: unknown;
};

type CognitiveDocNodePayload = {
  goalId: string;
  docType: string;
  latestVersion: number;
  latestTs: number;
};

function readRuntimeNotificationPrefs(): RuntimeNotificationPrefs {
  try {
    const raw = localStorage.getItem("iris_runtime_notification_prefs");
    if (!raw) {
      return {
        miniPlayerEnabled: true,
        notifyMilestones: true,
        notifyCompletion: true,
        notifyBlockers: true,
        quietMode: false,
      };
    }
    const parsed = JSON.parse(raw);
    return {
      miniPlayerEnabled: !!parsed?.miniPlayerEnabled,
      notifyMilestones: !!parsed?.notifyMilestones,
      notifyCompletion: !!parsed?.notifyCompletion,
      notifyBlockers: !!parsed?.notifyBlockers,
      quietMode: !!parsed?.quietMode,
    };
  } catch {
    return {
      miniPlayerEnabled: true,
      notifyMilestones: true,
      notifyCompletion: true,
      notifyBlockers: true,
      quietMode: false,
    };
  }
}

function parseRuntimeTabId(goalId: string): number | null {
  const m = String(goalId || "").match(/^tab(\d+)_/i);
  if (!m) return null;
  const parsed = Number(m[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatRuntimePhaseLabel(phase: CognitiveRuntimePhase): string {
  const raw = String(phase || "").replace(/_/g, " ").trim();
  if (!raw) return "idle";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

// Human-readable "time to answer" for a reasoning log; empty when unknown.
function formatThinkingDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

// Each reasoning step's own duration: the stored value, else the time until the next step began.
// The last step of a log has none (it is either the closing note or still running).
function workLogDurations(entries: WorkLogEntry[]): Array<number | undefined> {
  return entries.map((entry, index) => {
    if (typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)) return entry.durationMs;
    const next = entries[index + 1];
    return next && Number.isFinite(next.ts) && Number.isFinite(entry.ts) ? Math.max(0, next.ts - entry.ts) : undefined;
  });
}

function formatStepDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 100) return "<0.1s";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return formatThinkingDuration(ms);
}

// "5:55:44 PM |  27.0s | Assessing the request" lines for the log viewer and clipboard copies.
function formatWorkLogLines(entries: WorkLogEntry[] | undefined): string {
  if (!entries?.length) return "(empty)";
  const durations = workLogDurations(entries);
  return entries
    .map((entry, index) => `${new Date(entry.ts).toLocaleTimeString()} | ${formatStepDuration(durations[index]).padStart(6)} | ${entry.text}`)
    .join("\n");
}

function normalizeMessages(raw: any[] | undefined): Message[] {
  const out: Message[] = [];
  for (const m of raw || []) {
    const role = (m.role || "").toLowerCase();
    const text = String(m.text ?? "");
    if (role === "user" || role === "llm") {
      const images = Array.isArray((m as any).images)
        ? (m as any).images.filter((v: any) => typeof v === "string")
        : undefined;
      const time = Number.isFinite((m as any).time) ? Number((m as any).time) : undefined;
      const thinkingLog = (m as any).thinkingLog && typeof (m as any).thinkingLog === "object"
        ? ((m as any).thinkingLog as IrisMessageThinkingLog)
        : null;
      out.push({
        role,
        text,
        ...(images && images.length ? { images } : {}),
        ...(time ? { time } : {}),
        ...(thinkingLog ? { thinkingLog } : {}),
      });
      continue;
    }
    // Legacy transcript that merges both speakers into one block:
    const re = /^User:\s*([\s\S]*?)\nIris:\s*([\s\S]*)$/i;
    const match = text.match(re);
    if (match) {
      const u = match[1].trim();
      const a = match[2].trim();
      if (u) out.push({ role: "user", text: u });
      if (a) out.push({ role: "llm", text: a });
    } else {
      // Fallback: treat as LLM message to keep render safe
      out.push({ role: "llm", text });
    }
  }
  return out;
}

function buildConversationMessages(
  chatHistory: Message[] | undefined,
  systemPrompt: string,
  currentUserMessage: string
): Array<{ role: "user" | "assistant"; content: string }> {
  const result: Array<{ role: "user" | "assistant"; content: string }> = [];
  
  // Add system prompt as first message if provided
  if (systemPrompt && systemPrompt.trim()) {
    result.push({ role: "user", content: systemPrompt });
    result.push({ role: "assistant", content: "Understood. I'm ready to assist with your request." });
  }
  
  // Add chat history, converting "user"/"llm" to "user"/"assistant"
  if (Array.isArray(chatHistory)) {
    for (const msg of chatHistory) {
      if (msg.role === "user") {
        result.push({ role: "user", content: msg.text });
      } else if (msg.role === "llm") {
        result.push({ role: "assistant", content: msg.text });
      }
    }
  }
  
  // Add current user message
  if (currentUserMessage && currentUserMessage.trim()) {
    result.push({ role: "user", content: currentUserMessage });
  }
  
  // Diagnostic logging
  if (result.length > 0) {
    const summary = result
      .slice(0, 6)
      .map((m, i) => `${i + 1}. [${m.role.toUpperCase()}]: ${m.content.substring(0, 80)}${m.content.length > 80 ? "..." : ""}`)
      .join("\n");
    console.log(`[Iris Memory] Conversation context (${result.length} total messages):\n${summary}${result.length > 6 ? `\n... and ${result.length - 6} more` : ""}`);
  }
  
  return result;
}

// Top-level macrotabs (Step 1.2) — SETTINGS_CHILD_TABS, WORKSPACE_CHILD_TABS,
// macrotabForChildTab, and sanitizeChildTabForMacrotab live in
// ./lib/navigation so they are unit-testable outside the bundler.

type Tab = {
  id: number;
  title: string;
  type: "chat" | "settings" | "workspace" | "runtimes" | "tools" | "agent-stats" | "companion";
  messages?: Message[];
  promptHistory?: string[];
};

/** Step 1.3: default safe read/verify prefixes for the scoped local terminal tool. */
const DEFAULT_TERMINAL_AUTO_APPROVE_PREFIXES = [
  "cargo check",
  "cargo test",
  "npm run check",
  "node --test",
  "git status",
  "git diff",
  "git log",
  "ls",
  "pwd",
  "which",
];

const DEFAULT_PERMISSION_SETTINGS: PermissionSettings = {
  mode: "balanced",
  alwaysAllowLowRisk: true,
  allowIterationWithoutPrompt: false,
  testingConfidenceThreshold: 50,
  autoApproveEnabled: false,
  autoApproveCategories: { ...DEFAULT_AUTO_APPROVE_STATE.categories },
  terminalAutoApprovePrefixes: [...DEFAULT_TERMINAL_AUTO_APPROVE_PREFIXES],
  autoRecoverLoopGuard: false,
};

const DEFAULT_AGENT_PROFICIENCIES: AgentProficiency[] = [
  { id: "prof_filesystem", name: "Filesystem", score: 82 },
  { id: "prof_mcp", name: "MCP Bridges", score: 70 },
  { id: "prof_ssh", name: "SSH Bridges", score: 68 },
  { id: "prof_desktop", name: "Desktop Tools", score: 58 },
  { id: "prof_memory", name: "Project Memory", score: 76 },
  { id: "prof_network", name: "Network Lookup", score: 72 },
  { id: "prof_coding", name: "Coding", score: 80 },
  { id: "prof_planning", name: "Planning", score: 78 },
  { id: "prof_debugging", name: "Debugging", score: 77 },
  { id: "prof_modeling", name: "3D Modeling", score: 42 },
];
type TestModelResult = { ok: boolean; error: string | null; response?: string };
type Snapshot = {
  tab_id?: number;
  title: string;
  messages: { role: "user" | "llm"; text: string }[];
  associatedProjectId?: string | null;
  microSummary: string;
  dialogueBullets: string;
  summary: string;
  artifacts: any[];
  promptHistory?: string[];
  last_updated?: number;
};

type RepoEntry = {
  id: string;
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
};

type RepoFolder = {
  id: string;
  name: string;
  path: string;
  enabled: boolean;
  entries: RepoEntry[];
  selectedEntryIds: string[];
  /** Per-repo Dataweb toggle (4th "repo" layer). Defaults to ON. */
  datawebEnabled?: boolean;
};

type McpConnection = {
  id: string;
  name: string;
  target: string;        // URL (http://...) or stdio command string or JSON
  enabled: boolean;
  notes: string;
  // optional parsed metadata (populated on save)
  connectionType?: "url" | "stdio";
  launchCommand?: string;
  launchArgs?: string[];
};

type SshConnection = {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  privateKeyPath: string;
  knownHostsPath: string;
  remoteRoot: string;
  strictHostKeyChecking: boolean;
  extraArgs: string[];
  enabled: boolean;
  notes: string;
};

type WindowInfo = { id: number; title: string; processName: string };

type RoutineStepType = "screenshot" | "vision" | "coder" | "llm_reply";
type RoutineStepStatus = "pending" | "running" | "done" | "error" | "skipped";
type RoutineStep = {
  id: string;
  type: RoutineStepType;
  label: string;
  status: RoutineStepStatus;
  result?: string;
  imageData?: string;
  error?: string;
};
type ActiveRoutine = {
  id: string;
  goal: string;
  steps: RoutineStep[];
  isLongRunning: boolean;
  status: "pending_confirm" | "running" | "paused" | "done" | "cancelled" | "error";
};

type McpToolDescriptor = {
  mcpId: string;
  mcpName: string;
  connectionType: "url" | "stdio";
  target: string;
  command?: string;
  args?: string[];
  toolName: string;
  description: string;
  inputSchema?: any;
};

type BridgeCapability = {
  mcpId: string;
  mcpName: string;
  connected: boolean;
  toolCount: number;
  tools: string[];
  tags: string[];
  errors: string[];
};

type BridgeCapabilitySnapshot = {
  projectId: string;
  projectName: string;
  generatedAt: number;
  bridgeCapabilities: BridgeCapability[];
};

type ParsedExplicitMcpCall = {
  toolName: string;
  args: Record<string, any>;
};

type ParsedExplicitFsCall = {
  action: "list" | "read" | "write" | "delete" | "move" | "mkdir";
  args: Record<string, any>;
};

type ParsedExplicitSshCall = {
  action: "list" | "read" | "write" | "delete" | "move" | "mkdir" | "exec";
  args: Record<string, any>;
};

type ParsedExplicitDesktopCall = {
  action: "list" | "read" | "write" | "delete" | "move" | "mkdir";
  args: Record<string, any>;
};

type ParsedExplicitProjectCall = {
  action: "checkpoint" | "checkpoints" | "restore";
  args: Record<string, any>;
};

type InferredActions = {
  fs: ParsedExplicitFsCall | null;
  ssh: ParsedExplicitSshCall | null;
  desktop: ParsedExplicitDesktopCall | null;
  mcp: ParsedExplicitMcpCall | null;
  project: ParsedExplicitProjectCall | null;
};

type IrisToolScope = "internal" | "custom";

type IrisToolDef = {
  id: string;
  name: string;
  description: string;
  instructions: string;
  enabled: boolean;
  scope: IrisToolScope;
};

const INTERNAL_IRIS_TOOLS: IrisToolDef[] = [
  {
    id: "tool_filesystem",
    name: "Filesystem",
    description: "Direct local project file operations through the manipulation root.",
    instructions: "Use fs_list_dir, fs_read_text, fs_write_text, fs_move_path, fs_delete_path, and fs_make_dir for concrete local edits. Prefer this route when the target file path is known and the task is a straightforward local project change.",
    enabled: true,
    scope: "internal",
  },
  {
    id: "tool_mcp",
    name: "MCP Bridges",
    description: "Project-specific external tools exposed by connected MCP servers.",
    instructions: "Use connect_mcp_server, mcp_list_tools, and mcp_call_tool when the task benefits from engine-aware or integration-specific operations, or when the bridge clearly provides the best source of truth.",
    enabled: true,
    scope: "internal",
  },
  {
    id: "tool_ssh",
    name: "SSH Bridges",
    description: "Remote project access and execution on connected SSH targets.",
    instructions: "Use ssh_tool_call when the project lives on a remote host or the task is more efficient to run on the remote machine than locally.",
    enabled: true,
    scope: "internal",
  },
  {
    id: "tool_desktop",
    name: "Desktop Tools",
    description: "Local desktop inspection and interaction, including screenshots and window data.",
    instructions: "Use desktop capture and window tools only when visual confirmation or local desktop control is needed.",
    enabled: true,
    scope: "internal",
  },
  {
    id: "tool_memory",
    name: "Project Memory",
    description: "Project dataweb, universal dataweb, and chat transcript context.",
    instructions: "Use cached project notes and memory first, refresh them when a bridge opens or the user asks for a fresh project pull, and avoid re-fetching full project state unless necessary.",
    enabled: true,
    scope: "internal",
  },
  {
    id: "tool_network",
    name: "Network Lookup",
    description: "Optional network search and weather/UV lookups.",
    instructions: "Use network_search, weather_lookup, and related lookups only when the task clearly benefits from internet freshness or live information.",
    enabled: true,
    scope: "internal",
  },
];

function createBlankCustomTool(): IrisToolDef {
  return {
    id: makeId("tool"),
    name: "New Instruction Tool",
    description: "Guidance-only tool that tells Iris how to use its existing capabilities.",
    instructions: "Describe the decision procedure Iris should follow, the tools it should prefer, and any project-specific guardrails. Do not ask Iris to add code or new runtime functions.",
    enabled: true,
    scope: "custom",
  };
}

function normalizeToolDef(raw: any, fallbackName = "Instruction Tool"): IrisToolDef {
  return {
    id: String(raw?.id ?? makeId("tool")),
    name: String(raw?.name ?? fallbackName).trim() || fallbackName,
    description: String(raw?.description ?? raw?.summary ?? "").trim(),
    instructions: String(raw?.instructions ?? raw?.howItWorks ?? raw?.notes ?? "").trim(),
    enabled: raw?.enabled == null ? true : !!raw.enabled,
    scope: raw?.scope === "internal" ? "internal" : "custom",
  };
}

function buildToolCatalogPrompt(customTools: IrisToolDef[]): string {
  const enabledCustomTools = (Array.isArray(customTools) ? customTools : [])
    .filter((tool) => tool.enabled)
    .map((tool) => `- ${tool.name}: ${tool.description || "(no description)"}\n  How it works: ${tool.instructions || "(no instructions)"}`);
  const internalBlocks = INTERNAL_IRIS_TOOLS.map((tool) => `- ${tool.name}: ${tool.description}\n  How it works: ${tool.instructions}`);
  return [
    "Iris tool catalog:",
    "- The tool catalog is a planning aid, not a keyword trigger list.",
    "- Choose the cheapest correct route for the task.",
    "- Default to local filesystem for direct project edits when the path is known and the task is simple.",
    "- Prefer MCP, SSH, or Desktop only when they are the better source of truth or clearly more efficient.",
    "- Custom tools are instruction-only; they do not add new runtime code or new functions.",
    "",
    "Built-in tools:",
    ...internalBlocks,
    enabledCustomTools.length ? ["", "Enabled custom instructional tools:", ...enabledCustomTools] : ["", "Enabled custom instructional tools: (none)"]
  ].join("\n");
}

const IRIS_ACTION_REPOSITORY = [
  "filesystem.list/read/write/delete/move/mkdir",
  "ssh.list/read/write/delete/move/mkdir/exec",
  "desktop.list/read/write/delete/move/mkdir",
  "mcp.connect/list_tools/call_tool",
  "project.checkpoint/checkpoints/restore",
  "network.search/weather",
] as const;

function parseExplicitMcpCall(text: string): ParsedExplicitMcpCall | null {
  const t = text.trim();
  const slash = t.match(/^\/mcp\s+([A-Za-z0-9_.:-]+)(?:\s+(\{[\s\S]*\}))?$/i);
  const verbose = t.match(/(?:^|\n)\s*(?:use\s+)?mcp\s+tool\s+([A-Za-z0-9_.:-]+)(?:\s+(\{[\s\S]*\}))?\s*$/i);
  const m = slash || verbose;
  if (!m) return null;
  const toolName = String(m[1] || "").trim();
  if (!toolName) return null;
  const rawArgs = String(m[2] || "").trim();
  if (!rawArgs) return { toolName, args: {} };
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { toolName, args: parsed as Record<string, any> };
    }
  } catch {}
  return { toolName, args: {} };
}

function parseToolCallsFromText(text: string): Array<{ toolName: string; args: Record<string, unknown> }> {
  const calls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
  const lines = String(text || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!/^TOOL_CALL\s*:/i.test(line)) continue;
    const payload = line.replace(/^TOOL_CALL\s*:\s*/i, "").trim();
    if (!payload.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(payload);
      const toolName = String(parsed?.tool || parsed?.toolName || "").trim();
      const args = parsed?.args || parsed?.arguments || {};
      if (!toolName) continue;
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        calls.push({ toolName, args: {} });
      } else {
        calls.push({ toolName, args: args as Record<string, unknown> });
      }
    } catch {
      // Ignore malformed lines and keep scanning.
    }
  }
  return calls;
}

function resolveMcpToolMatch(catalog: McpToolDescriptor[], requestedToolName: string): McpToolDescriptor | null {
  const raw = String(requestedToolName || "").trim().toLowerCase();
  if (!raw) return null;
  const exact = catalog.find((t) => t.toolName.toLowerCase() === raw);
  if (exact) return exact;
  const withMcpName = catalog.find((t) => `${t.mcpName}.${t.toolName}`.toLowerCase() === raw);
  if (withMcpName) return withMcpName;
  const withMcpId = catalog.find((t) => `${t.mcpId}.${t.toolName}`.toLowerCase() === raw);
  if (withMcpId) return withMcpId;
  const suffix = catalog.find((t) => raw.endsWith(`.${t.toolName.toLowerCase()}`));
  return suffix || null;
}

function parseExplicitFsCall(text: string): ParsedExplicitFsCall | null {
  const t = text.trim();
  const slash = t.match(/^\/fs\s+(list|read|write|delete|move|mkdir)(?:\s+(\{[\s\S]*\}))?$/i);
  const verbose = t.match(/(?:^|\n)\s*fs\s+(list|read|write|delete|move|mkdir)(?:\s+(\{[\s\S]*\}))?\s*$/i);
  const m = slash || verbose;
  if (!m) return null;
  const action = String(m[1] || "").toLowerCase() as ParsedExplicitFsCall["action"];
  const rawArgs = String(m[2] || "").trim();
  if (!rawArgs) return { action, args: {} };
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { action, args: parsed as Record<string, any> };
    }
  } catch {}
  return { action, args: {} };
}

function parseExplicitSshCall(text: string): ParsedExplicitSshCall | null {
  const t = text.trim();
  const slash = t.match(/^\/ssh\s+(list|read|write|delete|move|mkdir|exec)(?:\s+(\{[\s\S]*\}))?$/i);
  const verbose = t.match(/(?:^|\n)\s*ssh\s+(list|read|write|delete|move|mkdir|exec)(?:\s+(\{[\s\S]*\}))?\s*$/i);
  const m = slash || verbose;
  if (!m) return null;
  const action = String(m[1] || "").toLowerCase() as ParsedExplicitSshCall["action"];
  const rawArgs = String(m[2] || "").trim();
  if (!rawArgs) return { action, args: {} };
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { action, args: parsed as Record<string, any> };
    }
  } catch {}
  return { action, args: {} };
}

function parseExplicitDesktopCall(text: string): ParsedExplicitDesktopCall | null {
  const t = text.trim();
  const slash = t.match(/^\/desktop\s+(list|read|write|delete|move|mkdir)(?:\s+(\{[\s\S]*\}))?$/i);
  const verbose = t.match(/(?:^|\n)\s*desktop\s+(list|read|write|delete|move|mkdir)(?:\s+(\{[\s\S]*\}))?\s*$/i);
  const m = slash || verbose;
  if (!m) return null;
  const action = String(m[1] || "").toLowerCase() as ParsedExplicitDesktopCall["action"];
  const rawArgs = String(m[2] || "").trim();
  if (!rawArgs) return { action, args: {} };
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { action, args: parsed as Record<string, any> };
    }
  } catch {}
  return { action, args: {} };
}

function parseExplicitProjectCall(text: string): ParsedExplicitProjectCall | null {
  const t = text.trim();
  const slash = t.match(/^\/project\s+(checkpoint|checkpoints|restore)(?:\s+(\{[\s\S]*\}))?$/i);
  const verbose = t.match(/(?:^|\n)\s*project\s+(checkpoint|checkpoints|restore)(?:\s+(\{[\s\S]*\}))?\s*$/i);
  const m = slash || verbose;
  if (m) {
    const action = String(m[1] || "").toLowerCase() as ParsedExplicitProjectCall["action"];
    const rawArgs = String(m[2] || "").trim();
    if (!rawArgs) return { action, args: {} };
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { action, args: parsed as Record<string, any> };
      }
    } catch {}
    return { action, args: {} };
  }

  const lower = t.toLowerCase();
  if (/\brestore\b/.test(lower) && /\b(previous|prior|last|checkpoint|state)\b/.test(lower)) {
    return { action: "restore", args: {} };
  }
  if (/\b(checkpoint)\b/.test(lower) && /\b(save|create|capture|take|make)\b/.test(lower)) {
    return { action: "checkpoint", args: {} };
  }
  if (/\b(checkpoints?)\b/.test(lower) && /\b(list|show|view|what|which)\b/.test(lower)) {
    return { action: "checkpoints", args: {} };
  }
  return null;
}

function inferConversationalActions(text: string): InferredActions {
  const lower = text.toLowerCase();
  const jsonPayload = (() => {
    const m = text.match(/(\{[\s\S]*\})/);
    if (!m) return {} as Record<string, any>;
    try {
      const parsed = JSON.parse(m[1]);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, any>
        : {};
    } catch {
      return {} as Record<string, any>;
    }
  })();
  const guessPath = (() => {
    const m = text.match(/(?:file|path|folder|directory)\s+([A-Za-z0-9_./\\:-]+)/i);
    return m ? m[1] : "";
  })();

  const project = parseExplicitProjectCall(text);

  let fs: ParsedExplicitFsCall | null = null;
  if (!fs && /(list|show).*(files|folders|directory)|what.*files/i.test(lower)) {
    fs = { action: "list", args: { path: guessPath || "." } };
  } else if (!fs && /(read|open|show).*(file|contents?)/i.test(lower)) {
    fs = { action: "read", args: { path: guessPath } };
  } else if (!fs && /(create|make).*(folder|directory)/i.test(lower)) {
    fs = { action: "mkdir", args: { path: guessPath } };
  } else if (!fs && /(delete|remove).*(file|folder|directory)/i.test(lower)) {
    fs = { action: "delete", args: { path: guessPath, recursive: true } };
  } else if (!fs && /(write|update|edit).*(file|contents?)/i.test(lower) && guessPath) {
    fs = { action: "write", args: { path: guessPath, content: String((jsonPayload as any).content || "") } };
  }

  let ssh: ParsedExplicitSshCall | null = null;
  if (/(ssh|remote server|raspberry pi|remote machine)/i.test(lower)) {
    if (/(run|execute|exec|command)/i.test(lower)) {
      ssh = { action: "exec", args: jsonPayload };
    } else if (/(list|show).*(files|folders|directory)/i.test(lower)) {
      ssh = { action: "list", args: { path: guessPath || ".", ...jsonPayload } };
    } else if (/(read|open|show).*(file|contents?)/i.test(lower)) {
      ssh = { action: "read", args: { path: guessPath, ...jsonPayload } };
    }
  }

  let desktop: ParsedExplicitDesktopCall | null = null;
  if (/(desktop|this computer|local machine|on my pc)/i.test(lower)) {
    if (/(list|show).*(files|folders|directory)/i.test(lower)) {
      desktop = { action: "list", args: { path: guessPath || ".", ...jsonPayload } };
    } else if (/(read|open|show).*(file|contents?)/i.test(lower)) {
      desktop = { action: "read", args: { path: guessPath, ...jsonPayload } };
    } else if (/(create|make).*(folder|directory)/i.test(lower)) {
      desktop = { action: "mkdir", args: { path: guessPath, ...jsonPayload } };
    }
  }

  let mcp: ParsedExplicitMcpCall | null = null;
  const toolMatch = text.match(/(?:mcp\s+tool|tool)\s+([A-Za-z0-9_.:-]+)/i);
  if (toolMatch && /(mcp|godot|bridge|server tool)/i.test(lower)) {
    mcp = {
      toolName: String(toolMatch[1] || "").trim(),
      args: jsonPayload,
    };
  }

  return { fs, ssh, desktop, mcp, project };
}

function detectFlowAdjustmentNote(text: string): string | null {
  const lower = text.toLowerCase();
  if (/(too long|be concise|shorter|brief)/i.test(lower)) return "Prefer concise responses unless deeper detail is requested.";
  if (/(more detail|go deeper|more thorough|expand)/i.test(lower)) return "Provide deeper, stepwise detail by default.";
  if (/(ask me before|don't do that automatically|confirm first)/i.test(lower)) return "Ask for explicit confirmation before performing impactful actions.";
  if (/(stop using slash commands|no slash commands|conversational only)/i.test(lower)) return "Infer actions from conversational language; do not require slash commands.";
  return null;
}

function isActionWhyQuestion(text: string): boolean {
  const lower = text.toLowerCase();
  return /(why did you|why were you|what did you do|what steps did you take|why that step|explain your steps)/i.test(lower);
}

function isSimpleCasualRequest(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length > 18) return false;
  const casual = [
    "joke", "random number", "flip a coin", "coin flip", "hello", "hi", "hey",
    "how are you", "thanks", "thank you", "good morning", "good night"
  ];
  const codey = ["function", "class", "script", "bug", "error", "compile", "mcp", "bridge", "repo", "project", "godot", "file", "path"];
  if (codey.some((k) => t.includes(k))) return false;
  return casual.some((k) => t.includes(k));
}

function isReferentialFollowup(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  const patterns = [
    /\bthat\b/, /\bit\b/, /\bthis\b/, /\bthose\b/, /\bthese\b/, /\bprevious\b/, /\babove\b/,
    /\byou said\b/, /\bearlier\b/, /\bcontinue\b/, /\bgo on\b/, /\bkeep going\b/, /\bmore\b/,
    /\belaborate\b/, /\bdeeper\b/, /\bexpand\b/, /\bwhat did you mean\b/, /\bwhy\b/,
    /\bwhat joke\b/, /\byou just told me\b/, /\bjust said\b/
  ];
  if (patterns.some((rx) => rx.test(t))) return true;
  if (/^(and|also|plus|then)\b/.test(t)) return true;
  return false;
}

function normalizeConversationalQuery(text: string): string {
  return text
    .replace(/\?+$/g, "")
    .replace(/^\s*(?:hey|hi|hello)\s+[a-z]+,?\s*/i, "")
    .replace(/^\s*(?:can you|could you|would you|please|pls|tell me|show me|give me)\b\s*/i, "")
    .replace(/^\s*(?:what(?:'s| is)?|how(?:'s| is)?)\s+/i, "")
    .replace(/^\s*(?:for me|about)\s+/i, "")
    .replace(/\b(?:thanks|thank you)\b\s*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function referencesPastSessionMemory(text: string): boolean {
  const t = text.toLowerCase();
  return [
    "earlier in our chats",
    "earlier chat",
    "past session",
    "last session",
    "our notes",
    "project notes",
    "from memory",
    "what did we decide",
    "where did we leave off",
  ].some((k) => t.includes(k));
}

function buildTranscriptTailFromSnapshot(snapshot: Snapshot | null, maxTurns = 16): string {
  if (!snapshot?.messages?.length) return "";
  return snapshot.messages
    .slice(-maxTurns)
    .map((m: any) => `${m.role === "user" ? "User" : "Iris"}: ${String(m.text ?? "")}`)
    .join("\n")
    .trim();
}

function transcriptSeemsInsufficient(userText: string, transcript: string): boolean {
  const transcriptChars = transcript.trim().length;
  if (transcriptChars < 180) return true;

  const lower = userText.toLowerCase();
  const recallish = /(what did we|where did we|continue from|as discussed|from earlier|status|todo|next steps|project overview|summary)/i.test(lower);
  if (recallish && transcriptChars < 520) return true;
  return false;
}

function shouldUseLongTermDataweb(userText: string, transcript: string): boolean {
  if (referencesPastSessionMemory(userText)) return true;
  return transcriptSeemsInsufficient(userText, transcript);
}

type SceneDraftIntent = {
  shape: string;
  filenameStem: string;
  sphereRadius: number | null;
  cubeSize: [number, number, number] | null;
  cloudPieceCount?: number;
  cloudScale?: number;
  skyscraperFloors?: number;
  windowColumns?: number;
};

type SceneEditIntent = {
  shape: string;
  cubeSize: [number, number, number] | null;
  relPathHint: string | null;
  targetAxis: "x" | "y" | "z" | null;
  scaleFactor: number | null;
};

type RecentSceneFact = {
  path: string;
  rootPath: string;
  note: string;
  turn: number;
  expiresAtTurn: number;
};

function extractScenePathHint(text: string): string | null {
  const source = String(text || "");

  const strict = Array.from(source.matchAll(/(?:res:\/\/|user:\/\/)?[A-Za-z0-9_.\-\/\\]+\.tscn/gi))
    .map((m) => String(m[0] || "").trim())
    .filter(Boolean);
  if (strict.length) {
    return sanitizeGeneratedSceneRelativePath(strict[strict.length - 1], "Scene.tscn");
  }

  const quoted = source.match(/["']([^"'\n\r]+\.tscn)["']/i)?.[1];
  if (quoted) {
    return sanitizeGeneratedSceneRelativePath(quoted, "Scene.tscn");
  }

  const relaxed = Array.from(source.matchAll(/(?:res:\/\/|user:\/\/)?[a-z0-9_\-./\\ ]+\.tscn/gi))
    .map((m) => String(m[0] || "").trim())
    .filter(Boolean);
  if (!relaxed.length) return null;

  const scored = relaxed
    .map((raw) => {
      const value = raw.replace(/^\s*(?:the\s+)?(?:location|name|path|file)\s*(?:\/\s*name)?\s*(?:is|=|:)\s*/i, "").trim();
      const hasSlash = /[\\/]/.test(value);
      const hasSpace = /\s/.test(value);
      const rooted = /^(assets|scenes|levels|world)\//i.test(value);
      let score = 0;
      if (hasSlash) score += 2;
      if (rooted) score += 2;
      if (hasSpace) score -= 2;
      if (value.length > 90) score -= 3;
      return { value, score };
    })
    .sort((a, b) => b.score - a.score);

  return scored.length ? sanitizeGeneratedSceneRelativePath(scored[0].value, "Scene.tscn") : null;
}

function parseSceneDraftIntent(text: string): SceneDraftIntent | null {
  const lower = text.toLowerCase();
  if (!/(create|add|build|make|making|generate|draft|construct|whitebox)\b/.test(lower)) return null;
  if (!/(scene|godot|mesh|shape|cube|box|sphere|cloud|building|tower|house|shop|garage|store|skyscraper|high[\s-]*rise)/.test(lower)) return null;

  let rawShape = "shape";
  if (/\b(skyscraper|high[\s-]*rise|highrise)\b/.test(lower)) {
    rawShape = "skyscraper";
  } else if (/\b(garage|shop|storefront|store)\b/.test(lower)) {
    rawShape = "shop";
  } else {
    const shapeMatch = lower.match(/\b(cube|box|sphere|cloud|building|tower|house|shop|garage|store|capsule|cylinder|cone|plane)\b/);
    rawShape = shapeMatch?.[1] || "shape";
  }
  const shape = rawShape === "box" ? "cube" : (rawShape === "garage" || rawShape === "store" ? "shop" : rawShape);
  const filenameStem = `${shape}_${Date.now().toString().slice(-6)}`;

  let sphereRadius: number | null = null;
  const radiusMatch = lower.match(/\bradius\s*(?:of|=)?\s*(\d+(?:\.\d+)?)/i);
  if (radiusMatch?.[1]) {
    const n = Number(radiusMatch[1]);
    if (Number.isFinite(n) && n > 0) sphereRadius = n;
  }

  let cubeSize: [number, number, number] | null = null;
  const tripleSize = lower.match(/\b(\d+(?:\.\d+)?)\s*[xX]\s*(\d+(?:\.\d+)?)\s*[xX]\s*(\d+(?:\.\d+)?)/);
  if (tripleSize?.[1] && tripleSize?.[2] && tripleSize?.[3]) {
    const sx = Number(tripleSize[1]);
    const sy = Number(tripleSize[2]);
    const sz = Number(tripleSize[3]);
    if ([sx, sy, sz].every((v) => Number.isFinite(v) && v > 0)) {
      cubeSize = [sx, sy, sz];
    }
  }

  const asksBiggerCloud = /\b(more volume|more cloud pieces|more pieces|bigger|larger|fuller|denser)\b/.test(lower);
  let cloudPieceCount: number | undefined = undefined;
  let cloudScale: number | undefined = undefined;
  if (shape === "cloud") {
    if (cubeSize) {
      const maxDim = Math.max(cubeSize[0], cubeSize[1], cubeSize[2]);
      cloudPieceCount = Math.min(Math.ceil(maxDim * maxDim / 2), 16);
      cloudScale = maxDim / 2;
    } else {
      cloudPieceCount = asksBiggerCloud ? 7 : 4;
      cloudScale = asksBiggerCloud ? 1.55 : 1.0;
    }
  }

  const floorsMatch = lower.match(/\b(\d{1,2})\s*(?:floors?|stories?)\b/i);
  const inferredFloors = floorsMatch?.[1] ? Number(floorsMatch[1]) : (shape === "skyscraper" ? 18 : (shape === "building" ? 10 : undefined));
  const skyscraperFloors = typeof inferredFloors === "number" ? Math.max(6, Math.min(40, inferredFloors)) : undefined;
  const windowColumns = shape === "skyscraper" || shape === "building" ? 4 : undefined;

  return { shape, filenameStem, sphereRadius, cubeSize, cloudPieceCount, cloudScale, skyscraperFloors, windowColumns };
}

function parseSceneEditIntent(text: string): SceneEditIntent | null {
  const lower = text.toLowerCase();
  if (!/(edit|modify|change|resize|scale|expand|stretch|enlarge|shrink|adjust|update|fix|redo|remake|rework)\b/.test(lower)) return null;
  if (!/(scene|godot|cube|box|sphere|mesh|node3d|meshinstance|building|tower|skyscraper|shop|garage|store)/.test(lower)) return null;

  const shapeMatch = lower.match(/\b(cube|box|sphere|capsule|cylinder|cone|plane|building|tower|skyscraper|shop|garage|store)\b/);
  const shape = shapeMatch?.[1] === "box" ? "cube" : (shapeMatch?.[1] || "cube");

  let cubeSize: [number, number, number] | null = null;
  const tripleSize = lower.match(/\b(\d+(?:\.\d+)?)\s*[xX]\s*(\d+(?:\.\d+)?)\s*[xX]\s*(\d+(?:\.\d+)?)/);
  if (tripleSize?.[1] && tripleSize?.[2] && tripleSize?.[3]) {
    const sx = Number(tripleSize[1]);
    const sy = Number(tripleSize[2]);
    const sz = Number(tripleSize[3]);
    if ([sx, sy, sz].every((v) => Number.isFinite(v) && v > 0)) {
      cubeSize = [sx, sy, sz];
    }
  }

  let targetAxis: "x" | "y" | "z" | null = null;
  if (/\b(height|tall|taller|shorter|vertical|y\b)\b/.test(lower)) targetAxis = "y";
  else if (/\b(width|wider|narrow|x\b)\b/.test(lower)) targetAxis = "x";
  else if (/\b(depth|deeper|shallow|z\b)\b/.test(lower)) targetAxis = "z";

  let scaleFactor: number | null = null;
  if (/\bhalf\b|50\s*%/.test(lower)) scaleFactor = 0.5;
  else if (/\bdouble\b|twice|2x|200\s*%/.test(lower)) scaleFactor = 2;
  else {
    const percentMatch = lower.match(/\b(\d{1,3})\s*%/);
    if (percentMatch?.[1]) {
      const pct = Number(percentMatch[1]);
      if (Number.isFinite(pct) && pct > 0) scaleFactor = pct / 100;
    }
  }

  const pathHint = extractScenePathHint(text);
  return {
    shape,
    cubeSize,
    relPathHint: pathHint,
    targetAxis,
    scaleFactor,
  };
}

function isSceneRetryRequest(text: string): boolean {
  const t = normalizeConversationalQuery(text).toLowerCase();
  if (!t) return false;
  return /\b(try again|retry|again|recreate|re-create|rebuild|please try again|please retry|another one|make another|one more)\b/.test(t);
}

function recoverRecentSceneIntent(messages: Message[] | undefined, currentUserText: string): SceneDraftIntent | null {
  if (!Array.isArray(messages) || !messages.length) return null;
  const current = normalizeConversationalQuery(currentUserText).trim().toLowerCase();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const candidate = normalizeConversationalQuery(String(m.text || "")).trim();
    if (!candidate) continue;
    if (candidate.toLowerCase() === current) continue;
    const parsed = parseSceneDraftIntent(candidate);
    if (parsed) return parsed;
  }
  return null;
}

function recoverLastScenePathFromMessages(messages: Message[] | undefined): string | null {
  if (!Array.isArray(messages) || !messages.length) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "llm") continue;
    const t = String(m.text || "");
    const savedMatch = t.match(/Scene saved as\s+([^\s]+\.tscn)\s+in your project/i);
    if (savedMatch?.[1]) {
      const p = sanitizeGeneratedSceneRelativePath(savedMatch[1], "Scene.tscn");
      if (p) return p;
    }
    const wroteMatch = t.match(/Wrote\s+.+?[\\/](?:\?\\)?(.+?\.tscn)/i);
    if (wroteMatch?.[1]) {
      const p = sanitizeGeneratedSceneRelativePath(wroteMatch[1], "Scene.tscn");
      if (p) return p;
    }
  }
  return null;
}

function parseLastScenePathFromProjectDataweb(text: string): string | null {
  const t = String(text || "");
  const match = t.match(/-\s*Last scene path:\s*(.+)$/im);
  if (match?.[1]) {
    const cleaned = sanitizeGeneratedSceneRelativePath(match[1], "Scene.tscn");
    return cleaned || null;
  }
  return null;
}

function buildSceneEditCandidatePaths(intent: SceneEditIntent, cachedLastScenePath?: string | null, recentPaths?: string[]): string[] {
  const explicit = intent.relPathHint ? sanitizeGeneratedSceneRelativePath(intent.relPathHint, "Scene.tscn") : null;
  const inferred = cachedLastScenePath ? sanitizeGeneratedSceneRelativePath(cachedLastScenePath, "Scene.tscn") : null;
  const recent = (recentPaths || [])
    .map((p) => sanitizeGeneratedSceneRelativePath(p, "Scene.tscn"))
    .filter(Boolean);
  const basename = (explicit || inferred || "CubeScene.tscn").split("/").pop() || "CubeScene.tscn";
  const preferredRoots = ["", "Assets", "assets", "Scenes", "scenes", "Levels", "levels"];
  const candidates = [
    explicit,
    inferred,
    ...recent,
    basename,
    ...preferredRoots.map((root) => (root ? `${root}/${basename}` : basename)),
    "Assets/CubeScene.tscn",
    "Scenes/CubeScene.tscn",
    "CubeScene.tscn",
  ].filter(Boolean) as string[];
  return Array.from(new Set(candidates.map((p) => p.replace(/^\/+/, ""))));
}

function parseSceneRepairIntent(text: string): { relPathHint: string } | null {
  const lower = text.toLowerCase();
  if (!/(fix|repair|correct|cleanup|clean up|parse error|won't open|cannot open|can't open|invalid)/.test(lower)) return null;
  const pathHint = extractScenePathHint(text);
  if (!pathHint) return null;
  return {
    relPathHint: sanitizeGeneratedSceneRelativePath(pathHint, "Scene.tscn"),
  };
}

function extractFirstCodeFence(text: string): string | null {
  const match = text.match(/```(?:tscn|ini|text|gdscript|\w+)?\s*\n([\s\S]*?)```/i);
  if (!match?.[1]) return null;
  return match[1].trim();
}

function extractScenePathFromModelResponse(raw: string, fallbackFile: string): string {
  const text = String(raw || "");
  const pathMatch = text.match(/^PATH:\s*(.+)$/im);
  const hinted = pathMatch?.[1] || extractScenePathHint(text) || fallbackFile;
  return sanitizeGeneratedSceneRelativePath(String(hinted || fallbackFile).trim(), fallbackFile);
}

function extractSceneContentFromModelResponse(raw: string): string | null {
  const text = String(raw || "").trim();
  if (!text) return null;

  const fenced = extractFirstCodeFence(text);
  if (fenced && /\[gd_scene\b/i.test(fenced)) {
    return normalizeSceneText(fenced);
  }

  const gdStart = text.search(/\[gd_scene\b/i);
  if (gdStart >= 0) {
    const tail = text.slice(gdStart);
    const withoutTrailingFence = tail.replace(/\n```[\s\S]*$/m, "").trim();
    if (withoutTrailingFence) {
      return normalizeSceneText(withoutTrailingFence);
    }
  }

  return null;
}

function sanitizeGeneratedSceneRelativePath(rawPath: string, fallbackFile: string): string {
  let p = String(rawPath || "").trim();
  if (!p) return fallbackFile;

  // Strip Godot URI prefixes and quotes often produced by model output.
  p = p.replace(/^['"]+|['"]+$/g, "");
  p = p.replace(/^res:\/\//i, "").replace(/^user:\/\//i, "");

  // Normalize separators and remove obvious traversal/absolute roots.
  p = p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\.\.+/g, "");

  // Remove Windows-invalid characters and control chars from each segment.
  const cleaned = p
    .split("/")
    .map((seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, "").trim())
    .filter(Boolean)
    .join("/");

  const safe = cleaned || fallbackFile;
  if (/\.(tscn)$/i.test(safe)) return safe;
  return `${safe}.tscn`;
}

function pickSceneDestinationPath(rootEntries: RepoEntry[], proposedFile: string): string {
  const dirs = new Set(
    (rootEntries || [])
      .filter((e) => e.isDir)
      .map((e) => String(e.name || e.path || "").toLowerCase())
  );
  const preferred = ["scenes", "scene", "levels", "maps", "world", "environment"];
  const folder = preferred.find((k) => dirs.has(k));
  return folder ? `${folder}/${proposedFile}` : proposedFile;
}

function normalizeSceneText(content: string): string {
  return String(content || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function looksLikeGodotScene(content: string): boolean {
  const c = normalizeSceneText(content);
  if (!c.startsWith("[gd_scene")) return false;
  if (!/\n\[node\s+name=/i.test(c)) return false;
  if (/```/.test(c)) return false;
  const lines = c.split("\n");
  const sectionHeaders = lines.filter((line) => line.trim().startsWith("["));
  if (sectionHeaders.some((line) => !line.includes("]"))) return false;

  // Godot section headers must not be indented.
  if (sectionHeaders.some((line) => /^\s+\[/.test(line))) return false;

  const nodeHeaders = lines
    .map((line) => line.trim())
    .filter((line) => /^\[node\s+/i.test(line));
  if (!nodeHeaders.length) return false;

  // Reject Godot 3-style root types in a Godot 4 scene and require child parent links.
  if (/\btype="Spatial"\b/i.test(nodeHeaders[0])) return false;
  for (let i = 0; i < nodeHeaders.length; i++) {
    const header = nodeHeaders[i];
    if (!/\bname="[^"]+"/i.test(header)) return false;
    if (!/\btype="[^"]+"/i.test(header)) return false;
    if (i > 0 && !/\bparent="[^"]+"/i.test(header)) return false;
  }

  const subIds = new Set(
    lines
      .map((line) => line.trim().match(/^\[sub_resource\b[\s\S]*\bid="([^"]+)"\]/i)?.[1])
      .filter((v): v is string => !!v)
  );
  const refs = Array.from(c.matchAll(/SubResource\(([^\)]+)\)/g));
  for (const ref of refs) {
    const raw = String(ref[1] || "").trim();
    if (!raw) return false;
    if (/^\d+$/.test(raw)) return false;
    const quoted = raw.match(/^"([^"]+)"$/)?.[1] || "";
    if (quoted && subIds.size && !subIds.has(quoted)) return false;
  }

  // Resource properties cannot use scene-tree shortcuts like $NodePath.
  if (/\b(?:mesh|material_override|shape)\s*=\s*\$/i.test(c)) return false;

  return true;
}

function inferShapeFromScenePath(path: string): string {
  const p = String(path || "").toLowerCase();
  const shapes = ["skyscraper", "building", "tower", "cube", "box", "sphere", "cloud", "capsule", "cylinder", "cone", "plane"];
  const found = shapes.find((shape) => p.includes(shape));
  if (!found) return "cube";
  return found === "box" ? "cube" : found;
}

function buildMinimalValidGodotScene(shape: string): string {
  const normalized = (shape || "cube").toLowerCase() === "box" ? "cube" : (shape || "cube").toLowerCase();
  const normalized2 = normalized === "garage" || normalized === "store" ? "shop" : normalized;
  
  if (normalized2 === "shop") {
    return `[gd_scene format=3]

[sub_resource type="BoxMesh" id="WallMesh_1"]
size = Vector3(8, 6, 0.5)

[sub_resource type="BoxMesh" id="RoofMesh_1"]
size = Vector3(8.5, 0.5, 8.5)

[node name="ShopScene" type="Node3D"]

[node name="LeftWall" type="MeshInstance3D" parent="."]
mesh = SubResource("WallMesh_1")
position = Vector3(-4, 0, 0)

[node name="RightWall" type="MeshInstance3D" parent="."]
mesh = SubResource("WallMesh_1")
position = Vector3(4, 0, 0)

[node name="BackWall" type="MeshInstance3D" parent="."]
mesh = SubResource("WallMesh_1")
position = Vector3(0, 0, 4)

[node name="Roof" type="MeshInstance3D" parent="."]
mesh = SubResource("RoofMesh_1")
position = Vector3(0, 6, 0)`;
  }

  if (normalized2 === "skyscraper" || normalized2 === "building" || normalized2 === "tower") {
    return `[gd_scene format=3]

[sub_resource type="BoxMesh" id="BuildingBodyMesh_1"]
size = Vector3(10, 20, 12)

[sub_resource type="BoxMesh" id="WindowMesh_1"]
size = Vector3(0.8, 0.55, 0.2)

[node name="SkyscraperScene" type="Node3D"]

[node name="BuildingBody" type="MeshInstance3D" parent="."]
mesh = SubResource("BuildingBodyMesh_1")
position = Vector3(0, 10, 0)

[node name="Window_1" type="MeshInstance3D" parent="."]
mesh = SubResource("WindowMesh_1")
position = Vector3(-3, 8, 6.2)

[node name="Window_2" type="MeshInstance3D" parent="."]
mesh = SubResource("WindowMesh_1")
position = Vector3(0, 8, 6.2)

[node name="Window_3" type="MeshInstance3D" parent="."]
mesh = SubResource("WindowMesh_1")
position = Vector3(3, 8, 6.2)`;
  }

  const meshTypeByShape: Record<string, string> = {
    cube: "BoxMesh",
    sphere: "SphereMesh",
    capsule: "CapsuleMesh",
    cylinder: "CylinderMesh",
    cone: "CylinderMesh",
    plane: "PlaneMesh",
    cloud: "BoxMesh",
  };
  const meshType = meshTypeByShape[normalized2] || "BoxMesh";
  const shapeLabel = normalized2.charAt(0).toUpperCase() + normalized2.slice(1);
  const sizeParam = normalized2 === "sphere" ? "radius = 1.0" : (normalized2 === "cube" ? "size = Vector3(1, 1, 1)" : "");
  
  const lines = [
    "[gd_scene format=3]",
    "",
    `[sub_resource type=\"${meshType}\" id=\"${shapeLabel}Mesh_1\"]`,
  ];
  if (sizeParam) lines.push(sizeParam);
  lines.push(
    "",
    `[node name=\"${shapeLabel}Scene\" type=\"Node3D\"]`,
    "",
    `[node name=\"${shapeLabel}\" type=\"MeshInstance3D\" parent=\".\"]`,
    `mesh = SubResource(\"${shapeLabel}Mesh_1\")`
  );
  
  return lines.join("\n");
}

function buildPrimitiveSceneFallback(shape: string): string {
  return buildMinimalValidGodotScene(shape);
}

function buildPrimitiveSceneFromIntent(intent: SceneDraftIntent): string {
  const shape = intent.shape || "cube";
  const normalized = shape.toLowerCase() === "box" ? "cube" : shape.toLowerCase();
  const shapeLabel = normalized.charAt(0).toUpperCase() + normalized.slice(1);
  if (normalized === "sphere") {
    const r = Number.isFinite(intent.sphereRadius as number) && (intent.sphereRadius as number) > 0
      ? Number(intent.sphereRadius)
      : 1;
    return [
      "[gd_scene format=3]",
      "",
      `[sub_resource type=\"SphereMesh\" id=\"${shapeLabel}Mesh_1\"]`,
      `radius = ${r}`,
      "",
      `[node name=\"${shapeLabel}Scene\" type=\"Node3D\"]`,
      "",
      `[node name=\"${shapeLabel}\" type=\"MeshInstance3D\" parent=\".\"]`,
      `mesh = SubResource(\"${shapeLabel}Mesh_1\")`,
    ].join("\n");
  }
  if (normalized === "cube") {
    const size = intent.cubeSize && intent.cubeSize.every((v) => Number.isFinite(v) && v > 0)
      ? intent.cubeSize
      : [1, 1, 1] as [number, number, number];
    return [
      "[gd_scene format=3]",
      "",
      `[sub_resource type=\"BoxMesh\" id=\"${shapeLabel}Mesh_1\"]`,
      `size = Vector3(${size[0]}, ${size[1]}, ${size[2]})`,
      "",
      `[node name=\"${shapeLabel}Scene\" type=\"Node3D\"]`,
      "",
      `[node name=\"${shapeLabel}\" type=\"MeshInstance3D\" parent=\".\"]`,
      `mesh = SubResource(\"${shapeLabel}Mesh_1\")`,
    ].join("\n");
  }
  if (normalized === "cloud") {
    const pieceCount = Math.max(4, Math.min(10, Math.round(intent.cloudPieceCount || 4)));
    const scale = Math.max(0.7, Math.min(2.2, Number(intent.cloudScale || 1)));
    const baseSizes: Array<[number, number, number]> = [
      [1.6, 0.7, 1.0],
      [1.0, 0.5, 0.8],
      [0.9, 0.4, 0.9],
      [1.2, 0.55, 0.85],
      [1.4, 0.6, 0.95],
      [1.1, 0.45, 0.8],
      [0.95, 0.42, 0.75],
      [1.5, 0.65, 1.05],
      [1.2, 0.5, 0.9],
      [1.0, 0.45, 0.72],
    ];
    const positions: Array<[number, number, number]> = [
      [0, 0, 0],
      [-0.9, 0.1, -0.2],
      [0.85, 0.12, 0.1],
      [0.2, 0.2, -0.35],
      [-0.15, 0.16, 0.32],
      [1.2, 0.09, -0.1],
      [-1.15, 0.08, 0.15],
      [0.45, 0.24, 0.38],
      [-0.55, 0.2, -0.42],
      [1.45, 0.06, 0.18],
    ];
    const lines: string[] = [
      "[gd_scene format=3]",
      "",
      "[sub_resource type=\"StandardMaterial3D\" id=\"CloudMat_1\"]",
      "albedo_color = Color(1, 1, 1, 0.5)",
      "transparency = 1",
    ];

    for (let i = 0; i < pieceCount; i++) {
      const mId = `CloudMesh_${i + 1}`;
      const raw = baseSizes[i] || baseSizes[baseSizes.length - 1];
      const sx = (raw[0] * scale).toFixed(3).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
      const sy = (raw[1] * scale).toFixed(3).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
      const sz = (raw[2] * scale).toFixed(3).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
      lines.push("", `[sub_resource type=\"BoxMesh\" id=\"${mId}\"]`, `size = Vector3(${sx}, ${sy}, ${sz})`);
    }

    lines.push("", "[node name=\"CloudScene\" type=\"Node3D\"]");
    for (let i = 0; i < pieceCount; i++) {
      const pos = positions[i] || positions[positions.length - 1];
      lines.push(
        "",
        `[node name=\"CloudPart_${i + 1}\" type=\"MeshInstance3D\" parent=\".\"]`,
        `mesh = SubResource(\"CloudMesh_${i + 1}\")`,
        "material_override = SubResource(\"CloudMat_1\")",
        `position = Vector3(${pos[0]}, ${pos[1]}, ${pos[2]})`
      );
    }
    return lines.join("\n");
  }
  if (normalized === "building" || normalized === "skyscraper" || normalized === "tower") {
    const floors = Math.max(6, Math.min(40, Math.round(intent.skyscraperFloors || (normalized === "building" ? 10 : 18))));
    const cols = Math.max(2, Math.min(8, Math.round(intent.windowColumns || 4)));
    const height = Math.max(10, floors * 1.8);
    const bodyWidth = normalized === "building" ? 8 : 10;
    const bodyDepth = normalized === "building" ? 8 : 12;
    const bodyY = Number((height / 2).toFixed(2));
    const windowRows = Math.max(4, Math.min(24, floors - 2));

    const lines: string[] = [
      "[gd_scene format=3]",
      "",
      "[sub_resource type=\"StandardMaterial3D\" id=\"BuildingMat_1\"]",
      "albedo_color = Color(0.82, 0.84, 0.9, 1)",
      "",
      "[sub_resource type=\"StandardMaterial3D\" id=\"WindowMat_1\"]",
      "albedo_color = Color(0.65, 0.78, 0.95, 1)",
      "emission_enabled = true",
      "emission = Color(0.18, 0.24, 0.3, 1)",
      "",
      "[sub_resource type=\"BoxMesh\" id=\"BuildingBodyMesh_1\"]",
      `size = Vector3(${bodyWidth}, ${height}, ${bodyDepth})`,
      "",
      "[sub_resource type=\"BoxMesh\" id=\"WindowMesh_1\"]",
      "size = Vector3(0.8, 0.55, 0.2)",
      "",
      "[node name=\"SkyscraperScene\" type=\"Node3D\"]",
      "",
      "[node name=\"BuildingBody\" type=\"MeshInstance3D\" parent=\".\"]",
      "mesh = SubResource(\"BuildingBodyMesh_1\")",
      "material_override = SubResource(\"BuildingMat_1\")",
      `position = Vector3(0, ${bodyY}, 0)`,
    ];

    const startY = 2.2;
    const rowGap = Math.max(0.9, (height - 4) / windowRows);
    const colGap = bodyWidth / (cols + 1);
    let windowIdx = 1;
    for (let r = 0; r < windowRows; r++) {
      const y = Number((startY + r * rowGap).toFixed(2));
      for (let c = 0; c < cols; c++) {
        const x = Number((-bodyWidth / 2 + colGap * (c + 1)).toFixed(2));
        const zFront = Number((bodyDepth / 2 + 0.12).toFixed(2));
        const zBack = Number((-bodyDepth / 2 - 0.12).toFixed(2));
        lines.push(
          "",
          `[node name=\"Window_${windowIdx}\" type=\"MeshInstance3D\" parent=\".\"]`,
          "mesh = SubResource(\"WindowMesh_1\")",
          "material_override = SubResource(\"WindowMat_1\")",
          `position = Vector3(${x}, ${y}, ${zFront})`
        );
        windowIdx++;
        lines.push(
          "",
          `[node name=\"Window_${windowIdx}\" type=\"MeshInstance3D\" parent=\".\"]`,
          "mesh = SubResource(\"WindowMesh_1\")",
          "material_override = SubResource(\"WindowMat_1\")",
          `position = Vector3(${x}, ${y}, ${zBack})`
        );
        windowIdx++;
      }
    }

    return lines.join("\n");
  }
  return buildPrimitiveSceneFallback(normalized);
}

function buildSceneRepairCandidatePaths(pathHint: string): string[] {
  const normalized = sanitizeGeneratedSceneRelativePath(pathHint, "Scene.tscn");
  const basename = normalized.split("/").pop() || normalized;
  const preferredRoots = ["", "Assets", "assets", "Scenes", "scenes", "Levels", "levels", "World", "world"];
  const out = [normalized, basename, ...preferredRoots.map((root) => (root ? `${root}/${basename}` : basename))];
  return Array.from(new Set(out.map((p) => p.replace(/^\/+/, "")))).filter(Boolean);
}

function parseGodotVersionFromProjectFile(text: string): string | null {
  const t = String(text || "");
  if (!t.trim()) return null;
  const section = t.match(/^\[application\][\s\S]*?(?=^\[[^\]]+\]|\Z)/m)?.[0] || "";
  const valueMatch = section.match(/config\/features\s*=\s*PackedStringArray\(([^\)]*)\)/i);
  const payload = valueMatch?.[1] || t;
  const versionMatch = payload.match(/\b(\d+\.\d+(?:\.\d+)?(?:\.[a-z0-9_]+)?(?:\.[a-z0-9_]+)?)\b/i);
  return versionMatch?.[1] || null;
}

function extractGodotVersionFromUnknown(payload: any): string | null {
  if (payload == null) return null;
  if (typeof payload === "string") {
    const m = payload.match(/\bgodot\s*(?:engine)?\s*(?:version)?\s*[:=]?\s*(\d+\.\d+(?:\.\d+)?(?:\.[a-z0-9_]+)?)/i)
      || payload.match(/\b(\d+\.\d+(?:\.\d+)?(?:\.[a-z0-9_]+)?)\b/i);
    return m?.[1] || null;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = extractGodotVersionFromUnknown(item);
      if (found) return found;
    }
    return null;
  }
  if (typeof payload === "object") {
    const directCandidates = [
      payload.godotVersion,
      payload.godot_version,
      payload.engineVersion,
      payload.engine_version,
      payload.version,
      payload.projectVersion,
      payload.project_version,
      payload.content,
      payload.text,
      payload.result,
      payload.data,
      payload.metadata,
    ];
    for (const candidate of directCandidates) {
      const found = extractGodotVersionFromUnknown(candidate);
      if (found) return found;
    }
    for (const v of Object.values(payload)) {
      const found = extractGodotVersionFromUnknown(v);
      if (found) return found;
    }
  }
  return null;
}

function isProjectIdeationRequest(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  const ideationMarkers = [
    "idea", "ideas", "brainstorm", "concept", "concepts", "inspiration",
    "environment", "world", "worldbuilding", "world building", "setting",
    "atmosphere", "biome", "level theme", "areas for the game"
  ];
  const planningMarkers = ["plan", "roadmap", "milestone", "task list", "implementation plan"];
  if (planningMarkers.some((k) => t.includes(k))) return false;
  return ideationMarkers.some((k) => t.includes(k));
}

function parseWeatherRequest(text: string): { location: string; dayOffset: number } | null {
  const raw = normalizeConversationalQuery(text.trim());
  const lower = raw.toLowerCase();
  if (!(lower.includes("weather") || lower.includes("forecast"))) return null;

  let dayOffset = 0;
  if (lower.includes("day after tomorrow")) dayOffset = 2;
  else if (lower.includes("tomorrow")) dayOffset = 1;
  else {
    const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const weekdayIdx = weekdays.findIndex((d) => new RegExp(`\\b${d}\\b`, "i").test(lower));
    if (weekdayIdx >= 0) {
      const nowIdx = new Date().getDay();
      dayOffset = (weekdayIdx - nowIdx + 7) % 7;
      if (dayOffset === 0) dayOffset = 7;
    }
  }

  const inMatch = raw.match(/\b(?:in|for|at)\s+(.+)$/i);
  if (inMatch?.[1]) {
    const loc = inMatch[1]
      .replace(/\b(?:today|tonight|tomorrow|day after tomorrow|this morning|this afternoon|this evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi, "")
      .replace(/\b(?:weather|forecast|like|please|now|right now|currently)\b/gi, "")
      .replace(/^[\s,.-]+|[\s,.-]+$/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (loc) return { location: loc, dayOffset };
  }

  let location = raw
    .replace(/\?+$/g, "")
    .replace(/^what(?:'s| is)?\s+the\s+/i, "")
    .replace(/^tell me\s+the\s+/i, "")
    .replace(/\b(?:weather|forecast)\b/gi, "")
    .replace(/\b(?:day after tomorrow|tomorrow|today|tonight|this morning|this afternoon|this evening)\b/gi, "")
    .replace(/^[\s,.-]+|[\s,.-]+$/g, "")
    .replace(/^(?:for|in|at|on)\s+/i, "")
    .replace(/^(?:the\s+)?(?:island|city|town|state|region|area)\s+of\s+/i, "")
    .replace(/\b(?:like|please|now|right now|currently)\b/gi, "")
    .replace(/^[\s,.-]+|[\s,.-]+$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!location) return null;

  return { location, dayOffset };
}

function parseUvIndexRequest(text: string): { location: string | null } | null {
  const raw = normalizeConversationalQuery(text.trim());
  const lower = raw.toLowerCase();
  if (!(/\buv\b/.test(lower) || lower.includes("uv index"))) return null;

  const inMatch = raw.match(/\b(?:in|for|at)\s+(.+)$/i);
  if (inMatch?.[1]) {
    const loc = inMatch[1]
      .replace(/\b(?:today|tonight|tomorrow|now|right now|currently|there)\b/gi, "")
      .replace(/^[\s,.-]+|[\s,.-]+$/g, "")
      .trim();
    return { location: loc || null };
  }

  if (/\bthere\b/i.test(raw)) return { location: null };

  const stripped = raw
    .replace(/\b(?:what(?:'s| is)?|tell me|give me|the|current|today(?:'s)?|uv|index)\b/gi, "")
    .replace(/^[\s,.-]+|[\s,.-]+$/g, "")
    .trim();
  return { location: stripped || null };
}

function isBridgeResyncRequest(text: string): boolean {
  const t = normalizeConversationalQuery(text).toLowerCase();
  if (!t) return false;
  if (!/(refresh|resync|sync|re-sync|reconnect|re-open|reopen|get project|full pull|pull project)/.test(t)) return false;
  return /(bridge|mcp|project)/.test(t);
}

function extractLastWeatherLocation(messages: Message[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "llm") continue;
    const match = m.text.match(/forecast I found for\s+(.+?)\s+(?:today|tomorrow|on\s+\w+)/i);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

function extractUvFromWeatherPayload(payload: any): number | null {
  const candidates = [
    payload?.uvIndex,
    payload?.uv_index,
    payload?.current?.uv_index,
    payload?.current?.uvIndex,
    payload?.daily?.uv_index_max?.[0],
  ];
  for (const val of candidates) {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  const summary = String(payload?.summary || "");
  const m = summary.match(/uv\s*(?:index)?\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
  if (m?.[1]) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function extractUvFromNetworkHits(hits: NetworkHit[]): { value: number | null; sourceUrl: string | null } {
  for (const hit of hits || []) {
    const text = `${hit.title || ""} ${hit.snippet || ""}`;
    const m = text.match(/uv\s*(?:index)?\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return { value: n, sourceUrl: hit.url || null };
    }
  }
  return { value: null, sourceUrl: null };
}

function formatMessageTimestamp(ts?: number): string {
  if (!Number.isFinite(ts)) return "";
  const d = new Date((ts as number) * 1000);
  return d.toLocaleString([], {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function buildWeatherReply(payload: any): string {
  const location = String(payload?.location || "the requested location").trim();
  const dayLabel = String(payload?.dayLabel || "the requested day").trim();
  const summary = String(payload?.summary || "").trim();
  const sourceUrl = String(payload?.sourceUrl || "").trim();
  if (!summary) {
    return `I couldn't retrieve a reliable forecast for ${location} right now.`;
  }
  return [
    `Here is the forecast I found for ${location} ${dayLabel}:`,
    `- ${summary}`,
    sourceUrl ? `Source: ${sourceUrl}` : ""
  ].filter(Boolean).join("\n");
}

function sanitizeAssistantOutput(raw: string): string {
  let out = String(raw || "").replace(/<\/?final>/gi, "").trim();
  const improvedIdx = out.toLowerCase().indexOf("here's an improved final response");
  if (improvedIdx >= 0) {
    out = out.slice(improvedIdx + "here's an improved final response".length).replace(/^\s*[:\-]\s*/, "").trim();
  }
  out = out
    .replace(/^\s*(user intent|current draft analysis|output)\s*:\s*.*$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out;
}

async function persistDirectReply(params: {
  requestTabId: number;
  tabs: Tab[];
  userDisplayText: string;
  replyText: string;
  associatedProjectId: string | null;
  promptHistory?: string[];
  thinkingLog?: IrisMessageThinkingLog | null;
}) {
  const { requestTabId, tabs, userDisplayText, replyText, associatedProjectId, promptHistory, thinkingLog } = params;
  const tabObj = tabs.find(t => t.id === requestTabId);
  const nowTs = Math.floor(Date.now() / 1000);
  const uiMsgs = (tabObj?.messages || []).map((m: any) => ({
    role: m.role,
    text: m.text,
    time: (m as any).time ?? nowTs,
    ...(m?.thinkingLog ? { thinkingLog: m.thinkingLog } : {}),
  }));
  const messagesForSnapshot: Array<{ role: 'user' | 'llm'; text: string; time: number; thinkingLog?: IrisMessageThinkingLog | null }> = [...uiMsgs];
  if (!messagesForSnapshot.length || messagesForSnapshot[messagesForSnapshot.length - 1].role !== 'user' ||
      messagesForSnapshot[messagesForSnapshot.length - 1].text !== userDisplayText) {
    messagesForSnapshot.push({ role: 'user', text: userDisplayText, time: nowTs });
  }
  if (!messagesForSnapshot.length || messagesForSnapshot[messagesForSnapshot.length - 1].role !== 'llm' ||
      messagesForSnapshot[messagesForSnapshot.length - 1].text !== replyText) {
    messagesForSnapshot.push({ role: 'llm', text: replyText, time: nowTs, ...(thinkingLog ? { thinkingLog } : {}) });
  }
  await withTimeout(persistSnapshot(requestTabId, {
    title: tabObj?.title ?? `Tab #${requestTabId}`,
    messages: capSnapshotMessages(messagesForSnapshot),
    associatedProjectId,
    microSummary: "",
    dialogueBullets: "",
    summary: "",
    artifacts: [],
    promptHistory: promptHistory ?? tabObj?.promptHistory ?? [],
    last_updated: nowTs,
  }), 3200, "persistSnapshot(direct-reply)");
}

function shallowEqualTabProjectMap(
  a: Record<number, string | null>,
  b: Record<number, string | null>
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a[Number(k)] !== b[Number(k)]) return false;
  }
  return true;
}

/** Detects the connection type of a raw MCP target string. */
function parseMcpTarget(raw: unknown): { type: "url" | "stdio"; command?: string; args?: string[]; url?: string } {
  const asString = typeof raw === "string"
    ? raw
    : (raw == null ? "" : (typeof raw === "object" ? JSON.stringify(raw) : String(raw)));
  const s = asString.trim();
  if (!s) return { type: "url" };
  // JSON object with "command" key (e.g. pasted from MCP server docs)
  if (s.startsWith("{")) {
    try {
      const parsed = JSON.parse(s);
      // Support both {"command":"uv","args":[...]} and mcpServers wrapper
      const server = parsed.command ? parsed
        : parsed.mcpServers ? Object.values(parsed.mcpServers as Record<string, any>)[0]
        : null;
      if (server?.command) {
        return { type: "stdio", command: String(server.command), args: Array.isArray(server.args) ? server.args.map(String) : [] };
      }
      if (server?.url) {
        return { type: "url", url: String(server.url) };
      }
      // Unknown JSON schema: treat as URL-style config (non-launchable) instead of shell command.
      return { type: "url" };
    } catch {}
  }
  // URL patterns
  if (/^(https?|wss?|local):\/\//i.test(s)) return { type: "url" };
  // Anything else is treated as a stdio command string ("uv run /path/server.py")
  // Support quoted tokens
  const parts = s.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  if (parts.length >= 1) {
    const command = (parts[0] ?? "").replace(/^["']|["']$/g, "");
    let args = parts.slice(1).map(a => a.replace(/^["']|["']$/g, ""));
    // Common user typo: full uv.exe path followed by an extra leading "uv" token.
    if (/uv(?:\.exe)?$/i.test(command) && args[0]?.toLowerCase() === "uv") {
      args = args.slice(1);
    }
    return { type: "stdio", command, args };
  }
  return { type: "url" };
}

type ProjectDef = {
  id: string;
  name: string;
  enabled: boolean;
  description: string;
  manipulationRootPath: string;
  datawebEnabled: boolean;
  godotVersionCached?: string;
  lastBridgeSyncAt?: number;
  lastFullProjectPullAt?: number;
  repoIds: string[];
  entryIds: string[];
  mcpIds: string[];
  sshIds: string[];
  connectionPriority: string[];
  modelOverride?: string;
  /** Step 4.2: ids of other projects appended flatly into this one (cycle-safe union). */
  appendedProjectIds?: string[];
  /** Step 4.3b: default primary role for turns in this project. */
  primaryRoleId?: string;
  /** Step 4.3b: default secondary roles (lenses) stacked on top of primary. */
  secondaryRoleIds?: string[];
  /** MAC-W2B: paired device IDs allowed to collaborate on this project. */
  connectedDeviceIds?: string[];
};

type RepoProjectStore = {
  repos: RepoFolder[];
  mcps: McpConnection[];
  sshs: SshConnection[];
  projects: ProjectDef[];
  tools: IrisToolDef[];
};

type RepoAssistantMessage = {
  role: "user" | "assistant";
  text: string;
};

type RepoTreeNode = {
  id: string;
  entryId: string | null;
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  children: RepoTreeNode[];
};

type NetworkHit = {
  title: string;
  url: string;
  snippet: string;
  score: number;
};

type MemoryLanes = {
  project: string;
  coding: string;
  recall: string;
};

type ResolverKind = "none" | "math" | "recall";
type LlmProfile = "Ultra" | "High" | "MediumHigh" | "Medium" | "Low" | "Minimal" | "MacBalanced" | "MacPro32" | "MacUltra64" | "MacLarge13B" | "MacQuality14B" | "MacStudio512" | "MacStudio256" | "MacStudio128";
type ThemePreset = "Black" | "Blue" | "Pink" | "Purple" | "Silver" | "Grey" | "Custom";

type HardwareProfile = {
  vramGb: number;
  ramGb: number;
  cpuCores: number;
  gpuName: string;
  detectedProfile: LlmProfile;
  detectionNote: string;
};

type ModelfileParamFE = { key: string; value: string };
type ModelfileDataFE = {
  filename: string;
  displayName: string;
  nickname: string;
  fromModel: string;
  systemPrompt: string;
  params: ModelfileParamFE[];
};

type ModelfileSnapshot = {
  fromModel: string;
  params: ModelfileParamFE[];
  systemPrompt: string;
  nickname: string;
  ts: number;
  reason: string;
};

type ModelfileChangeEntry = {
  ts: number;
  event: string;
  detail: string;
};

type CustomModelDef = { id: string; filename: string; nickname: string; enabled: boolean; note: string };
type ModelRuntimeParamsFE = {
  numCtx?: number;
  numKeep?: number;
  numPredict?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  repeatPenalty?: number;
  repeatLastN?: number;
};
type ModelConfigFE = {
  coderEnabled: boolean;
  visionEnabled: boolean;
  summarizerEnabled: boolean;
  customModels: CustomModelDef[];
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
  modelParams?: Record<string, ModelRuntimeParamsFE>;
  // Step 2.1: Inference provider configuration (Ollama or OpenAI-compatible)
  inferenceProvider?: {
    kind?: "ollama" | "openai_compatible";
    label?: string;
    base_url?: string;
    api_key?: string | null;
    selected_model?: string;
  };
};

type ProfileBlueprintFE = {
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

type SidecarConfigFE = {
  embedder: { enabled: boolean; provider: string; baseUrl: string; model: string; dimensions: number };
  qdrant: { enabled: boolean; url: string; collection: string; apiKey?: string };
  fastHelper: { enabled: boolean; baseUrl: string; model: string; purpose: string };
  autocompleteFim: { enabled: boolean; baseUrl: string; model: string };
};

const isLegacyWrapperTag = (name: string) => String(name || "").toLowerCase().startsWith("iris-");

type PendingImage = {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
};

type ProfileContextPlan = {
  organizer: number;
  coder: number;
  summarizer: number;
  vision: number;
  plannerBase: number;
  plannerCap: number;
};

function profileContextPlan(profile: LlmProfile): ProfileContextPlan {
  switch (profile) {
    case "MacUltra64":
      return { organizer: 65536, coder: 32768, summarizer: 8192, vision: 16384, plannerBase: 8400, plannerCap: 12800 };
    case "MacPro32":
      return { organizer: 32768, coder: 16384, summarizer: 4096, vision: 8192, plannerBase: 4800, plannerCap: 6400 };
    case "MacBalanced":
      return { organizer: 16384, coder: 8192, summarizer: 2048, vision: 4096, plannerBase: 2200, plannerCap: 3200 };
    case "MacLarge13B":
    case "MacQuality14B":
      return { organizer: 4096, coder: 4096, summarizer: 2048, vision: 4096, plannerBase: 1200, plannerCap: 1800 };
    case "Ultra":
      return { organizer: 16384, coder: 12288, summarizer: 4096, vision: 8192, plannerBase: 4200, plannerCap: 5600 };
    case "High":
      return { organizer: 12288, coder: 8192, summarizer: 3072, vision: 6144, plannerBase: 3200, plannerCap: 4600 };
    case "MediumHigh":
      return { organizer: 8192, coder: 6144, summarizer: 2560, vision: 4096, plannerBase: 2600, plannerCap: 3600 };
    case "Medium":
      return { organizer: 6144, coder: 4096, summarizer: 2048, vision: 3072, plannerBase: 2000, plannerCap: 2800 };
    case "Low":
      return { organizer: 3072, coder: 2048, summarizer: 1280, vision: 2048, plannerBase: 1300, plannerCap: 1700 };
    case "Minimal":
    default:
      return { organizer: 2048, coder: 1536, summarizer: 1024, vision: 1536, plannerBase: 900, plannerCap: 1200 };
  }
}

function derivePlannerTokenBudget(profile: LlmProfile, organizerNumCtx: number): number {
  const plan = profileContextPlan(profile);
  const scaled = Math.round(organizerNumCtx * 0.35);
  return Math.max(plan.plannerBase, Math.min(plan.plannerCap, scaled));
}

function readNumericParam(params: ModelfileParamFE[], key: string, fallback: number): number {
  const raw = params.find((p) => p.key === key)?.value;
  // Sanitize: strip commas and whitespace so "65,536" parses as 65536
  const sanitized = String(raw ?? "").replace(/[,\s]/g, "");
  const parsed = Number.parseInt(sanitized, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function modelfileRoleFromFilename(filename: string): "organizer" | "coder" | "summarizer" | "vision" {
  const lower = String(filename || "").toLowerCase();
  if (lower.includes("coder")) return "coder";
  if (lower.includes("summarizer")) return "summarizer";
  if (lower.includes("vision")) return "vision";
  return "organizer";
}

function parseModelSizeBillions(modelName: string): number | null {
  const lower = String(modelName || "").toLowerCase();
  const m = lower.match(/(\d+(?:\.\d+)?)\s*b\b/);
  if (!m) return null;
  const parsed = Number.parseFloat(m[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function computeAutoModelCtx(baseCtx: number, modelName: string): number {
  const sizeB = parseModelSizeBillions(modelName);
  const factor =
    sizeB == null ? 1.0 :
    sizeB >= 30 ? 0.45 :
    sizeB >= 20 ? 0.55 :
    sizeB >= 13 ? 0.7 :
    sizeB >= 8 ? 0.85 :
    sizeB >= 4 ? 1.0 :
    sizeB >= 2 ? 1.15 : 1.25;
  const scaled = Math.round((baseCtx * factor) / 256) * 256;
  return Math.max(1024, Math.min(32768, scaled));
}

function upsertModelfileParams(params: ModelfileParamFE[], updates: Record<string, string>): ModelfileParamFE[] {
  const next = params.map((p) => ({ ...p }));
  const idx = new Map<string, number>();
  next.forEach((p, i) => idx.set(p.key, i));
  for (const [key, value] of Object.entries(updates)) {
    if (idx.has(key)) {
      const i = idx.get(key)!;
      next[i] = { ...next[i], value };
    } else {
      next.push({ key, value });
    }
  }
  return next;
}

function autoTuneModelfileParams(params: {
  filename: string;
  fromModel: string;
  profile: LlmProfile;
  currentParams: ModelfileParamFE[];
}): ModelfileParamFE[] {
  const { filename, fromModel, profile, currentParams } = params;
  const role = modelfileRoleFromFilename(filename);
  const plan = profileContextPlan(profile);
  const baseCtx =
    role === "coder" ? plan.coder :
    role === "summarizer" ? plan.summarizer :
    role === "vision" ? plan.vision :
    plan.organizer;
  const numCtx = computeAutoModelCtx(baseCtx, fromModel);

  const presets = role === "coder"
    ? { num_keep: "48", num_predict: "900", temperature: "0.20", top_p: "0.90", top_k: "40", repeat_penalty: "1.06", repeat_last_n: "160" }
    : role === "summarizer"
    ? { num_keep: "24", num_predict: "220", temperature: "0.09", top_p: "0.60", top_k: "24", repeat_penalty: "1.10", repeat_last_n: "128" }
    : role === "vision"
    ? { num_keep: "48", num_predict: "1000", temperature: "0.32", top_p: "0.90", top_k: "40", repeat_penalty: "1.07", repeat_last_n: "192" }
    : { num_keep: "48", num_predict: "1100", temperature: "0.24", top_p: "0.90", top_k: "40", repeat_penalty: "1.06", repeat_last_n: "160" };

  return upsertModelfileParams(currentParams, {
    num_ctx: String(numCtx),
    ...presets,
  });
}

/** Returns capability flags and token budget for the given profile. */
function profileCapabilities(profile: LlmProfile) {
  const contextPlan = profileContextPlan(profile);
  const tier =
    profile === "Ultra" ? 4 :
    profile === "High" ? 3 :
    profile === "MediumHigh" ? 2 :
    profile === "Medium" ? 1 : 0; // Low and Minimal = 0
  const constrained = profile === "Low" || profile === "Minimal";

  return {
    reposAvailable: true,
    mcpAvailable: true,
    fullRagEnabled: tier >= 2,     // MediumHigh and above
    multiMcpEnabled: true,
    deepReasoningEnabled: tier >= 2,
    tokenBudget: contextPlan.plannerBase,
  };
}

function isBooleanParamValue(value: string): boolean {
  const v = String(value || "").trim().toLowerCase();
  return v === "true" || v === "false";
}

function boolParamChecked(value: string): boolean {
  return String(value || "").trim().toLowerCase() === "true";
}

function iterationBudgetForProfile(profile: LlmProfile): number {
  switch (profile) {
    case "Ultra":
      return 4;
    case "High":
      return 3;
    case "MediumHigh":
      return 2;
    case "Medium":
      return 2;
    case "Low":
    case "Minimal":
    default:
      return 1;
  }
}

function adaptiveResponseTokenBudget(params: {
  userText: string;
  quickMode: boolean;
  hasImages: boolean;
  engineeringTask: boolean;
  profile: LlmProfile;
}): number {
  const { userText, quickMode, hasImages, engineeringTask, profile } = params;
  if (quickMode) return 320;

  const words = String(userText || "").trim().split(/\s+/).filter(Boolean).length;
  const complexSignals = /(implement|build|create|scene|godot|plan|architecture|debug|fix|refactor|multi-step|iterate|tool|mcp|bridge|skyscraper|cloud)/i.test(userText);

  let budget = 700;
  if (words > 30) budget += 180;
  if (words > 70) budget += 220;
  if (complexSignals) budget += 220;
  if (engineeringTask) budget += 300;
  if (hasImages) budget += 120;

  if (profile === "Ultra") budget += 220;
  if (profile === "High") budget += 140;
  if (profile === "Low") budget -= 80;
  if (profile === "Minimal") budget -= 120;

  return Math.max(360, Math.min(2200, budget));
}

type FootprintLevel = "Very Light" | "Light" | "Balanced" | "Heavy" | "Very Heavy";

function computeEffectiveContextFootprint(params: {
  profile: LlmProfile;
  tokenBudget: number;
  plannerBudget: number;
  reposOn: boolean;
  mcpOn: boolean;
  multiMcp: boolean;
  fullRag: boolean;
  deepReasoning: boolean;
  networkOn: boolean;
  interpretV2On: boolean;
}): { score: number; level: FootprintLevel; rationale: string } {
  const {
    profile,
    tokenBudget,
    plannerBudget,
    reposOn,
    mcpOn,
    multiMcp,
    fullRag,
    deepReasoning,
    networkOn,
    interpretV2On,
  } = params;

  const profileBase =
    profile === "MacStudio512" || profile === "MacStudio256" ? 3.2 :
    profile === "MacStudio128" ? 2.8 :
    profile === "Ultra" ? 2.8 :
    profile === "High" ? 2.2 :
    profile === "MediumHigh" ? 1.7 :
    profile === "Medium" ? 1.2 :
    profile === "Low" ? 0.8 : 0.5;

  // Normalize token load relative to the profile's recommended context size
  // This prevents 65536 ctx on MacUltra64 from showing as "Very Heavy"
  const recommendedCtx =
    profile === "MacStudio512" || profile === "MacStudio256" ? 262144 :
    profile === "MacStudio128" ? 131072 :
    profile === "MacUltra64" ? 65536 :
    profile === "MacPro32" ? 32768 :
    profile === "MacBalanced" || profile === "MacLarge13B" || profile === "MacQuality14B" ? 16384 :
    profile === "Ultra" ? 32768 :
    profile === "High" ? 16384 :
    profile === "MediumHigh" ? 8192 :
    profile === "Medium" ? 6144 :
    profile === "Low" ? 4096 : 4096;
  
  const ratio = tokenBudget / recommendedCtx;
  const tokenLoad = Math.max(0, Math.min(1.5, ratio - 0.5)) * 1.2;
  
  const repoLoad = reposOn ? (fullRag ? 1.2 : 0.7) : 0.0;
  const mcpLoad = mcpOn ? (multiMcp ? 1.1 : 0.6) : 0.0;
  const reasoningLoad = deepReasoning ? 0.8 : 0.25;
  const netLoad = networkOn ? 0.5 : 0.0;
  const plannerLoad = interpretV2On ? 0.4 : 0.0;

  const rawScore = profileBase + tokenLoad + repoLoad + mcpLoad + reasoningLoad + netLoad + plannerLoad;
  const score = Number(Math.min(6.5, Math.max(0.0, rawScore)).toFixed(2));

  const level: FootprintLevel =
    score < 2.0 ? "Very Light" :
    score < 3.0 ? "Light" :
    score < 4.2 ? "Balanced" :
    score < 5.4 ? "Heavy" : "Very Heavy";

  const rationale = [
    `Profile=${profile}`,
    `ModelCtx=${tokenBudget}`,
    `PlannerBudget=${plannerBudget}`,
    `Repos=${reposOn ? "ON" : "OFF"}`,
    `MCP=${mcpOn ? (multiMcp ? "ON (multi)" : "ON (single)") : "OFF"}`,
    `Planner=${interpretV2On ? "ON" : "OFF"}`,
    `Network=${networkOn ? "ON" : "OFF"}`,
  ].join(" | ");

  return { score, level, rationale };
}

const THEME_PRESET_COLORS: Record<Exclude<ThemePreset, "Custom">, string> = {
  Black: "#232323",
  Blue: "#1d3557",
  Pink: "#5a2a4d",
  Purple: "#3c2a5a",
  Silver: "#4a4f57",
  Grey: "#3a3a3a",
};

function readStoredThemePreset(): ThemePreset {
  try {
    const raw = localStorage.getItem("iris.ui.themePreset");
    if (raw === "Black" || raw === "Blue" || raw === "Pink" || raw === "Purple" || raw === "Silver" || raw === "Grey" || raw === "Custom") {
      return raw;
    }
  } catch {}
  return "Black";
}

function readStoredThemeColor(): string {
  try {
    const raw = localStorage.getItem("iris.ui.themeColor");
    if (raw && raw.trim()) return raw.trim();
  } catch {}
  return "#232323";
}

function readStoredColorMode(): "dark" | "light" {
  try {
    const raw = localStorage.getItem("iris.ui.colorMode");
    if (raw === "light") return "light";
  } catch {}
  return "dark";
}

const UI_SCALE_OPTIONS: { label: string; value: number }[] = [
  { label: "Compact", value: 1.0 },
  { label: "Default", value: 1.15 },
  { label: "Large", value: 1.3 },
];

// Snap any stored scale onto the nearest kept preset so old saved values
// (e.g. the removed Small 0.9 / Largest 1.5) migrate gracefully.
function clampUiScaleToPreset(scale: number): number {
  let best = UI_SCALE_OPTIONS[0];
  let bestDist = Math.abs(scale - best.value);
  for (const option of UI_SCALE_OPTIONS) {
    const dist = Math.abs(scale - option.value);
    if (dist < bestDist) {
      best = option;
      bestDist = dist;
    }
  }
  return best.value;
}

function readStoredUiScale(): number {
  try {
    const raw = Number(localStorage.getItem("iris.ui.scale"));
    if (Number.isFinite(raw) && raw >= 0.8 && raw <= 1.6) return clampUiScaleToPreset(raw);
  } catch {}
  return 1.15;
}

function applyUiScale(scale: number): void {
  try {
    // `zoom` scales every element (text and UI chrome) uniformly in the Chromium webview.
    (document.documentElement.style as any).zoom = String(scale);
    // Mirror the factor as a variable so viewport-height layout can divide it back out and still fit.
    document.documentElement.style.setProperty("--ui-scale", String(scale));
    localStorage.setItem("iris.ui.scale", String(scale));
  } catch {}
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace("#", "").trim();
  const full = clean.length === 3 ? clean.split("").map((c) => `${c}${c}`).join("") : clean;
  const int = parseInt(full, 16);
  return {
    r: (int >> 16) & 255,
    g: (int >> 8) & 255,
    b: int & 255,
  };
}

function mixHex(a: string, b: string, ratio: number): string {
  const ra = hexToRgb(a);
  const rb = hexToRgb(b);
  const t = Math.max(0, Math.min(1, ratio));
  const r = Math.round(ra.r * (1 - t) + rb.r * t);
  const g = Math.round(ra.g * (1 - t) + rb.g * t);
  const b2 = Math.round(ra.b * (1 - t) + rb.b * t);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b2.toString(16).padStart(2, "0")}`;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function clampScore(value: number, min = 0, max = 100): number {
  return Math.max(min, Math.min(max, Number.isFinite(value) ? value : min));
}

function normalizeProficiencyName(value: string): string {
  return String(value || "").trim().toLowerCase();
}

function detectTaskTags(text: string): string[] {
  const t = String(text || "").toLowerCase();
  const tags = new Set<string>();
  if (/(file|folder|directory|path|write|read|rename|delete|move)/.test(t)) tags.add("filesystem");
  if (/(mcp|bridge|tool call|call tool)/.test(t)) tags.add("mcp bridges");
  if (/(ssh|remote|host|server|deploy)/.test(t)) tags.add("ssh bridges");
  if (/(window|screenshot|desktop|ui capture)/.test(t)) tags.add("desktop tools");
  if (/(memory|recall|summary|context|history)/.test(t)) tags.add("project memory");
  if (/(network|internet|latest|news|weather|release)/.test(t)) tags.add("network lookup");
  if (/(code|script|gdscript|typescript|bug|fix|compile|refactor)/.test(t)) tags.add("coding");
  if (/(plan|organize|strategy|route|workflow)/.test(t)) tags.add("planning");
  if (/(debug|error|trace|stack|parse)/.test(t)) tags.add("debugging");
  if (/(model|mesh|scene|3d|blender)/.test(t)) tags.add("3d modeling");
  return Array.from(tags);
}

function detectFeedbackDelta(text: string): number {
  const t = String(text || "").toLowerCase();
  if (/(great|awesome|perfect|exactly|thanks|thank you|nice work|works now)/.test(t)) return 1.2;
  if (/(wrong|failed|broken|error|didn't work|does not work|parse error|bad output)/.test(t)) return -1.8;
  return 0;
}

function computeConfidenceForTags(stats: AgentProficiency[], tags: string[]): number {
  if (!tags.length) return 50;
  const byName = new Map(stats.map((s) => [normalizeProficiencyName(s.name), s.score]));
  const scores = tags
    .map((tag) => byName.get(normalizeProficiencyName(tag)))
    .filter((v): v is number => typeof v === "number");
  if (!scores.length) return 50;
  const avg = scores.reduce((sum, v) => sum + v, 0) / scores.length;
  return Math.round(clampScore(avg));
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function normalizeSlashes(value: string): string {
  return (value || "").replace(/\\+/g, "/");
}

function toRelativeRepoPath(repoPath: string, absolutePath: string): string {
  const root = normalizeSlashes(repoPath).replace(/\/+$/, "");
  const full = normalizeSlashes(absolutePath);
  if (full.toLowerCase().startsWith(root.toLowerCase())) {
    return full.slice(root.length).replace(/^\/+/, "");
  }
  return full;
}

function buildRepoTree(repo: RepoFolder): RepoTreeNode[] {
  const root: RepoTreeNode[] = [];
  const entryByNormPath = new Map<string, RepoEntry>();
  for (const entry of repo.entries) {
    entryByNormPath.set(normalizeSlashes(entry.path).toLowerCase(), entry);
  }

  function sortNodes(nodes: RepoTreeNode[]): RepoTreeNode[] {
    return nodes
      .map((n) => ({ ...n, children: sortNodes(n.children) }))
      .sort((a, b) => {
        if (a.isDir !== b.isDir) {
          return a.isDir ? -1 : 1;
        }
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      });
  }

  for (const entry of repo.entries) {
    const rel = toRelativeRepoPath(repo.path, entry.path);
    const parts = rel.split("/").filter(Boolean);
    if (!parts.length) continue;

    let cursor = root;
    let accPath = normalizeSlashes(repo.path).replace(/\/+$/, "");

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      accPath = `${accPath}/${part}`;
      const nodeId = normalizeSlashes(accPath).toLowerCase();
      const matchedEntry = entryByNormPath.get(nodeId);

      let node = cursor.find((n) => n.id === nodeId);
      if (!node) {
        node = {
          id: nodeId,
          entryId: matchedEntry?.id ?? null,
          name: part,
          path: matchedEntry?.path ?? accPath,
          isDir: matchedEntry ? matchedEntry.isDir : true,
          sizeBytes: matchedEntry?.sizeBytes ?? 0,
          children: [],
        };
        cursor.push(node);
      } else if (matchedEntry) {
        node.entryId = matchedEntry.id;
        node.path = matchedEntry.path;
        node.isDir = matchedEntry.isDir;
        node.sizeBytes = matchedEntry.sizeBytes;
      }

      cursor = node.children;
    }
  }

  return sortNodes(root);
}

function nextChatLabelNumber(allTabs: Tab[]): number {
  const used = new Set<number>();
  for (const t of allTabs) {
    if (t.type !== "chat") continue;
    const m = t.title.match(/^Tab\s+#(\d+)$/i);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0) used.add(n);
    }
  }
  let n = 1;
  while (used.has(n)) n++;
  return n;
}

function displayChatTabTitle(title: string): string {
  const raw = String(title || "").trim();
  if (raw.length <= 10) return raw;
  return `${raw.slice(0, 7)}...`;
}

type MemoryDebugState = {
  lastResolver: ResolverKind;
  plannerPath: "v2" | "legacy";
  plannerStrategy: string;
  plannerIntent: string;
  suggestedGodotVersion: string;
  lastNumericAnchor: number | null;
  activeArtifactLabel: string;
  laneProject: string;
  laneCoding: string;
  laneRecall: string;
  transcriptChars: number;
  updatedAt: number;
};

function pickActiveArtifact(
  recentArtifacts?: Artifact[],
  snapshotArtifacts?: Artifact[]
): Artifact | null {
  const all = [...(recentArtifacts || []), ...(snapshotArtifacts || [])];
  if (!all.length) return null;
  const sorted = all.slice().sort((a: any, b: any) => (b?.ts ?? 0) - (a?.ts ?? 0));
  return sorted[0] || null;
}

function parseLaneBlock(summary: string | undefined, laneName: "PROJECT" | "CODING" | "RECALL"): string {
  if (!summary) return "";
  const re = new RegExp(`\\[${laneName}\\]\\n([\\s\\S]*?)(?=\\n\\[(?:PROJECT|CODING|RECALL)\\]|$)`);
  const m = summary.match(re);
  return (m?.[1] || "").trim();
}

function compactText(value: string, maxLen = 260): string {
  const t = (value || "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  return t.length > maxLen ? `${t.slice(0, maxLen - 1)}…` : t;
}

function buildMemoryLanes(params: {
  transcript: string;
  microSummary: string;
  dialogueBullets: string;
  summary: string;
  activeArtifact: Artifact | null;
}): MemoryLanes {
  const { transcript, microSummary, dialogueBullets, summary, activeArtifact } = params;

  const priorProject = parseLaneBlock(summary, "PROJECT");
  const priorCoding = parseLaneBlock(summary, "CODING");
  const priorRecall = parseLaneBlock(summary, "RECALL");

  const lines = (transcript || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const userLines = lines.filter((l) => l.startsWith("User:")).slice(-4).map((l) => l.replace(/^User:\s*/, ""));
  const recallLines = lines.slice(-6).map((l) => l.replace(/^(User|Iris):\s*/, ""));

  const artifactLabel = activeArtifact
    ? `${activeArtifact.filename || "(unsaved snippet)"}${activeArtifact.lang ? ` [${activeArtifact.lang}]` : ""}`
    : "";

  const project = compactText(priorProject || microSummary || userLines.join(" | ") || "No project facts captured yet.");
  const coding = compactText(
    priorCoding ||
      (artifactLabel
        ? `Active artifact: ${artifactLabel}. Keep follow-up code edits aligned to this artifact unless user asks for a rewrite.`
        : dialogueBullets || "No active code artifact."
      )
  );
  const recall = compactText(priorRecall || recallLines.join(" | ") || "No recent recall context.");

  return { project, coding, recall };
}

function serializeMemoryLanes(lanes: MemoryLanes): string {
  return `[PROJECT]\n${lanes.project}\n\n[CODING]\n${lanes.coding}\n\n[RECALL]\n${lanes.recall}`;
}

function extractLastAssistantNumber(transcript: string): number | null {
  if (!transcript) return null;
  const lines = transcript.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("Iris:")) continue;
    const matches = line.match(/-?\d+(?:\.\d+)?/g);
    if (!matches || matches.length === 0) continue;
    const last = Number(matches[matches.length - 1]);
    if (Number.isFinite(last)) return last;
  }
  return null;
}

// Local, minimal wait to let Tauri inject window.__TAURI__
async function waitForTauri(timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  // quick exit if it's already there
  if ((window as any).__TAURI__?.invoke) return;

  while (Date.now() - start < timeoutMs) {
    if ((window as any).__TAURI__?.invoke) return;
    await new Promise(r => setTimeout(r, 50));
  }
  // no throw; we just return and let callers decide what to do
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function capSnapshotMessages(
  messages: Array<{ role: 'user' | 'llm'; text: string; time: number; images?: string[]; thinkingLog?: unknown }>,
  maxMessages = 140,
  maxCharsPerMessage = 16000
): Array<{ role: 'user' | 'llm'; text: string; time: number; images?: string[]; thinkingLog?: unknown }> {
  const trimmedWindow = messages.slice(-maxMessages);
  return trimmedWindow.map((m) => ({
    role: m.role,
    text: typeof m.text === "string" ? m.text.slice(0, maxCharsPerMessage) : "",
    time: Number.isFinite(m.time) ? m.time : Math.floor(Date.now() / 1000),
    ...(Array.isArray(m.images) && m.images.length ? { images: m.images } : {}),
    ...(m.thinkingLog && typeof m.thinkingLog === "object" ? { thinkingLog: m.thinkingLog } : {}),
  }));
}


function App() {
  const useRustEngine = true;
  const [rustEngineStatus, setRustEngineStatus] = useState("");
  const [agentStatusByTab, setAgentStatusByTab] = useState<Record<number, string>>({});
  const [agentStartedAtByTab, setAgentStartedAtByTab] = useState<Record<number, number>>({});
  const [runtimeNow, setRuntimeNow] = useState(Date.now());
  const [agentProgressByTab, setAgentProgressByTab] = useState<Record<number, AgentTaskProgress>>({});
  const activeRustRequestRef = useRef<number | null>(null);
  const [globalRuntimeState, setGlobalRuntimeState] = useState<CognitiveRuntimeStatePayload | null>(null);
  const [runtimeStateByTab, setRuntimeStateByTab] = useState<Record<number, CognitiveRuntimeStatePayload>>({});
  const [runtimeControlBusy, setRuntimeControlBusy] = useState(false);
  const [runtimeNotificationPrefs, setRuntimeNotificationPrefs] = useState<RuntimeNotificationPrefs>(() => readRuntimeNotificationPrefs());
  const [cognitiveGoalDraft, setCognitiveGoalDraft] = useState("");
  const [cognitiveDocTypeDraft, setCognitiveDocTypeDraft] = useState("planning_logs");
  const [cognitiveDocMaxCharsDraft, setCognitiveDocMaxCharsDraft] = useState("6000");
  const [cognitiveDocSlice, setCognitiveDocSlice] = useState("");
  const [cognitiveDocAppendText, setCognitiveDocAppendText] = useState("");
  const [cognitiveDocVersions, setCognitiveDocVersions] = useState<CognitiveDocVersionPayload[]>([]);
  const [cognitiveDocNodes, setCognitiveDocNodes] = useState<CognitiveDocNodePayload[]>([]);
  const [cognitiveDocSelectedVersion, setCognitiveDocSelectedVersion] = useState<number | null>(null);
  const [cognitiveDocVersionPreview, setCognitiveDocVersionPreview] = useState("");
  const [cognitiveDocStatus, setCognitiveDocStatus] = useState("");
  const [cognitiveDocBusy, setCognitiveDocBusy] = useState(false);
  const [modelStatus, setModelStatus] = useState<ModelStatus>("checking");
  const [coderReady, setCoderReady] = useState<boolean | null>(null);
  const [input, setInput] = useState("");
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  // Step 4.0a-2: tabs whose paused-task Resume banner has been dismissed via ×.
  const [dismissedResumeTabs, setDismissedResumeTabs] = useState<number[]>([]);
  const [chatDragActive, setChatDragActive] = useState(false);
  // Voice Mode: mic dictation (STT) and spoken replies (TTS) via built-in browser APIs.
  const [micListening, setMicListening] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const voiceRecognizerRef = useRef<VoiceRecognizer | null>(null);
  const voiceDraftBaseRef = useRef<string>("");
  const voiceHeardRef = useRef(false);
  const voiceNoAudioTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakReplyOnDoneRef = useRef<Record<number, boolean>>({});
  const sttSupported = isSpeechRecognitionSupported();
  const ttsSupported = isSpeechSynthesisSupported();
  // In the desktop app, dictation records locally and transcribes with the bundled whisper.cpp engine.
  const desktopDictation = typeof window !== "undefined" && !!(window as any).__TAURI__ && isMicCaptureSupported();
  const whisperRecorderRef = useRef<WhisperRecorder | null>(null);
  const dictationTabRef = useRef<number | null>(null);
  const [voiceStage, setVoiceStage] = useState<"" | "transcribing">("");
  const [speechSetupPercent, setSpeechSetupPercent] = useState<number | null>(null);
  useEffect(() => {
    if (!desktopDictation) return;
    let unlisten: (() => void) | undefined;
    void listen<{ stage: string; percent?: number }>("speech_setup_progress", (event) => {
      setSpeechSetupPercent(event.payload.stage === "ready" ? null : Math.max(0, Math.min(100, Number(event.payload.percent) || 0)));
    }).then((stop) => { unlisten = stop; }).catch(() => {});
    return () => unlisten?.();
  }, [desktopDictation]);
  const [hoveredMessageKey, setHoveredMessageKey] = useState<string | null>(null);
  const [copiedMessageKey, setCopiedMessageKey] = useState<string | null>(null);
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [messageLogViewer, setMessageLogViewer] = useState<MessageLogViewerState | null>(null);
  const [messageLogCopied, setMessageLogCopied] = useState(false);
  const [autonomousPanelEnabled, setAutonomousPanelEnabled] = useState<boolean>(() => readAutonomousPanelPrefs().enabled);
  const [autonomousPanelCollapsed, setAutonomousPanelCollapsed] = useState<boolean>(() => readAutonomousPanelPrefs().collapsed);
  // Step 4.2c-2: toggleable Companion / Activity side panel (off by default so
  // the main chat stays clean).
  const [companionPanelEnabled, setCompanionPanelEnabled] = useState<boolean>(() => readCompanionPanelPrefs().enabled);
  const [companionPanelCollapsed, setCompanionPanelCollapsed] = useState<boolean>(() => readCompanionPanelPrefs().collapsed);
  // C-1: disk-backed companion profile (hydrated from get_companion_profile on startup)
  const [companionName, setCompanionName] = useState("Iris");
  const [companionPersonaPrompt, setCompanionPersonaPrompt] = useState("");
  const [companionCompletionSound, setCompanionCompletionSound] = useState(true);
  const [companionCustomChime, setCompanionCustomChime] = useState<string | null>(null);
  const [companionAvatars, setCompanionAvatars] = useState<CompanionAvatarMap>({});
  const [companionSavedHint, setCompanionSavedHint] = useState<string | undefined>(undefined);
  // MAC-W2B: Companion Quip Mode — user-selectable commentary verbosity.
  const [companionQuipMode, setCompanionQuipMode] = useState<CompanionQuipMode>(() => loadCompanionQuipMode());
  const [companionLlmQuip, setCompanionLlmQuip] = useState<string | null>(null);
  const companionQuipLastCallRef = useRef<number>(0);
  const companionQuipLastStepRef = useRef<string>("");
  const companionQuipReqIdRef = useRef<number>(0);
  const [autonomousTasks, setAutonomousTasks] = useState<AutonomousTaskDraft[]>(() => readAutonomousTasksFromStorage());
  const [autonomousRuntimeById, setAutonomousRuntimeById] = useState<Record<string, AutonomousTaskRuntime>>(() => readAutonomousRuntimeFromStorage());
  const [autonomousDeleteConfirmId, setAutonomousDeleteConfirmId] = useState<string | null>(null);
  const [autonomousTitleEditingId, setAutonomousTitleEditingId] = useState<string | null>(null);
  const [autonomousCognitiveTaskId, setAutonomousCognitiveTaskId] = useState<string | null>(null);
  const [autonomousThoughtsTaskId, setAutonomousThoughtsTaskId] = useState<string | null>(null);
  const [bridgeTagExpandedByMcpId, setBridgeTagExpandedByMcpId] = useState<Record<string, boolean>>({});
  const [editingLastUserMsgIdx, setEditingLastUserMsgIdx] = useState<number | null>(null);
  const [editingLastUserMsgDraft, setEditingLastUserMsgDraft] = useState("");
  const [thinking, setThinking] = useState(false);
  const [ellipsis, setEllipsis] = useState(".");
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [tabs, setTabs] = useState<Tab[]>([
    { id: 1, title: "Tab #1", type: "chat", messages: [], promptHistory: [] }
  ]);
  const [activeTab, setActiveTab] = useState(1);
  const lastContextChatRef = useRef(1);
  const [readinessChecklistHidden, setReadinessChecklistHidden] = useState(() => {
    try { return localStorage.getItem("iris.ui.readinessChecklistHidden") === "true"; }
    catch { return false; }
  });
  const [editingTabId, setEditingTabId] = useState<number | null>(null);
  const [editingTabTitle, setEditingTabTitle] = useState("");
  const [openMenu, setOpenMenu] = useState<null | "file" | "options">(null);
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null);
  const abortController = useRef<AbortController | null>(null);
  const mcpProbeAbortedRef = useRef<Set<string>>(new Set());
  const historyRef = useRef<HTMLDivElement>(null);
  const remoteTurnSubscriptionsRef = useRef<Record<number, () => void>>({});
  const chatEndRef = useRef<HTMLDivElement>(null);
  const followChatRef = useRef(true);
  const transcriptContentRef = useRef<HTMLDivElement>(null);
  const lastChatScrollTopRef = useRef(0);
  const transcriptSelectedRef = useRef(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const taskbarRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // MAC-W2C: pending-focus flag for auto-focusing composer when a new chat tab is created/opened.
  const pendingComposerFocusRef = useRef<boolean>(false);
  const chatFormRef = useRef<HTMLFormElement>(null);
  const promptHistoryIndexRef = useRef<number>(-1);
  const promptHistoryDraftRef = useRef<string>("");
  const projectDraftSaveTimerRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const mcpToolCacheRef = useRef<Record<string, { tools: McpToolDescriptor[]; ts: number }>>({});
  const bridgeMetaRefreshRef = useRef<Record<string, number>>({});
  const tabTurnCounterRef = useRef<Record<number, number>>({});
  const rustHadDeltaByTabRef = useRef<Record<number, boolean>>({});
  const rustDeltaQueueByTabRef = useRef<Record<number, string>>({});
  // MAC-6: track whether a tab is actively streaming text deltas (for ThinkingDots rule)
  const isStreamingTextByTabRef = useRef<Record<number, boolean>>({});
  // PC-V1-DOTS-FIX: staleness timer that auto-clears isStreamingTextByTab when the
  // model pauses after emitting a temporary message while still generating.
  const streamStaleTimerByTabRef = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
  const lastStreamDeltaAtByTabRef = useRef<Record<number, number>>({});
  const [isStreamingTextByTab, setIsStreamingTextByTab] = useState<Record<number, boolean>>({});
  const clearStreamStaleTimer = useCallback((tabId: number) => {
    const timer = streamStaleTimerByTabRef.current[tabId];
    if (timer !== undefined) {
      clearTimeout(timer);
      delete streamStaleTimerByTabRef.current[tabId];
    }
  }, []);
  const armStreamStaleTimer = useCallback((tabId: number) => {
    clearStreamStaleTimer(tabId);
    streamStaleTimerByTabRef.current[tabId] = setTimeout(() => {
      delete streamStaleTimerByTabRef.current[tabId];
      isStreamingTextByTabRef.current[tabId] = false;
      setIsStreamingTextByTab((prev) => ({ ...prev, [tabId]: false }));
    }, 1500);
  }, [clearStreamStaleTimer]);
  useEffect(() => () => {
    Object.keys(streamStaleTimerByTabRef.current).forEach((key) => {
      clearTimeout(streamStaleTimerByTabRef.current[Number(key)]);
    });
  }, []);
  // MAC-6: Duplicate Tab carry-over prefs (persisted in localStorage)
  const [duplicateTabCarryOver, setDuplicateTabCarryOver] = useState<DuplicateTabCarryOver>(() => readDuplicateTabCarryOver());
  const duplicateTabCarryOverRef = useRef<DuplicateTabCarryOver>(duplicateTabCarryOver);
  duplicateTabCarryOverRef.current = duplicateTabCarryOver;
  function updateDuplicateTabCarryOver(next: DuplicateTabCarryOver) {
    setDuplicateTabCarryOver(next);
    try { localStorage.setItem(DUPLICATE_TAB_CARRY_OVER_KEY, JSON.stringify(next)); } catch {}
  }
  const rustDeltaDrainTimerByTabRef = useRef<Record<number, ReturnType<typeof setInterval> | null>>({});
  const rustStreamDoneByTabRef = useRef<Record<number, boolean>>({});
  const recentSceneFactsByTabRef = useRef<Record<number, RecentSceneFact[]>>({});
  const workLogByTabRef = useRef<Record<number, WorkLogEntry[]>>({});
  const actionTraceByTabRef = useRef<Record<number, IrisActionTrace[]>>({});
  const autonomousTasksRef = useRef<AutonomousTaskDraft[]>(autonomousTasks);
  const autonomousRuntimeByIdRef = useRef<Record<string, AutonomousTaskRuntime>>(autonomousRuntimeById);
  const autonomousTickRef = useRef<number>(Date.now());
  const autonomousRunningTaskRef = useRef<string | null>(null);
  const autonomousRunnerRef = useRef(runAutonomousTask);
  const isGeneratingRef = useRef<boolean>(isGenerating);
  // MAC-W1B-1: Unbreakable Stop/Pause failsafe — a single timer that force-resets stuck UI.
  const stopFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // MAC-W2A: Immediate pending feedback for Stop/Pause buttons
  const [stopPendingAction, setStopPendingAction] = useState<"stopping" | "pausing" | null>(null);

  function armStopFallbackTimer(tabId: number) {
    if (stopFallbackTimerRef.current) clearTimeout(stopFallbackTimerRef.current);
    stopFallbackTimerRef.current = setTimeout(() => {
      setStopPendingAction(null); // Clear pending when failsafe fires
      // If UI is still stuck in isGenerating for this tab, force-reset everything.
      if (isGenerating && respondingTab === tabId) {
        setIsGenerating(false);
        setRespondingTab(null);
        setIrisStatus("idle");
        setThinkingStep("");
        activeRustRequestRef.current = null;
        // Clear streaming text for this tab too.
        const nextStreaming = { ...isStreamingTextByTab };
        delete nextStreaming[tabId];
        setIsStreamingTextByTab(nextStreaming);
        setRustEngineStatus("Force-stopped waiting on model stream — backend cancel requested.");
      }
    }, 2500);
  }

  const tabsRef = useRef<Tab[]>(tabs);
  const activeTabRef = useRef<number>(activeTab);
  const inputValueRef = useRef<string>(input);
  const networkEnabledRef = useRef<boolean>(false);
  const menuLockedRef = useRef<boolean>(false);
  const isMounted = useRef(true);

  const [useCoder, setUseCoder] = useState(false);
  const [setupResult, setSetupResult] = useState<"ready" | "missing-ollama" | "missing-models" | null>(null);

  // Model config (loaded from model_config.json on startup)
  const [modelConfig, setModelConfig] = useState<ModelConfigFE>({ coderEnabled: true, visionEnabled: true, summarizerEnabled: true, customModels: [], modelNotes: {}, statusVerbs: {} });
  const [modelConfigDirty, setModelConfigDirty] = useState(false);
  
  // Step 2.1: Inference provider state (OpenAI-compatible support)
  const [providerHealthChecking, setProviderHealthChecking] = useState(false);
  const [providerHealthStatus, setProviderHealthStatus] = useState<string | null>(null);
  const [providerModelsDiscovering, setProviderModelsDiscovering] = useState(false);
  const [providerModelsStatus, setProviderModelsStatus] = useState<string | null>(null);
  const [providerSaveStatus, setProviderSaveStatus] = useState<string | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<Array<{ id: string; name?: string }>>([]);

  const [interpretV2Enabled, setInterpretV2Enabled] = useState(true);
  const [llmProfile, setLlmProfile] = useState<LlmProfile>("Medium");
  const [reposEnabled, setReposEnabled] = useState(true);
  const [mcpEnabled, setMcpEnabled] = useState(true);
  const [desktopToolsEnabled, setDesktopToolsEnabled] = useState(false);
  const [desktopDashboardEnabled, setDesktopDashboardEnabled] = useState(false);
  const [visionTimeoutMinutes, setVisionTimeoutMinutes] = useState(1.5);
  const [detailedProgressEnabled, setDetailedProgressEnabled] = useState(true);
  // MAC-W2D-2: configurable max chat tabs (default 8, min 1, max 20)
  const MAX_CHAT_TABS_KEY = "iris.ui.maxChatTabs";
  const DEFAULT_MAX_CHAT_TABS = 8;
  const MIN_MAX_CHAT_TABS = 1;
  const MAX_MAX_CHAT_TABS = 20;

  function loadMaxChatTabs(): number {
    try {
      const raw = localStorage.getItem(MAX_CHAT_TABS_KEY);
      if (raw === null) return DEFAULT_MAX_CHAT_TABS;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) return DEFAULT_MAX_CHAT_TABS;
      return Math.max(MIN_MAX_CHAT_TABS, Math.min(MAX_MAX_CHAT_TABS, Math.floor(parsed)));
    } catch {
      return DEFAULT_MAX_CHAT_TABS;
    }
  }

  const [maxChatTabs, setMaxChatTabs] = useState(loadMaxChatTabs);

  
  // Auto-adjust vision timeout based on profile
  const effectiveVisionTimeout = 
    llmProfile === "Ultra" ? 1.0 :
    llmProfile === "High" ? 1.2 :
    llmProfile === "MediumHigh" ? 1.5 :
    llmProfile === "Medium" ? 1.5 :
    llmProfile === "Low" ? 2.5 : 3.5; // Minimal gets longest timeout
  const [hwToast, setHwToast] = useState<string | null>(null);
  const hwToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runtimePhaseTrackerRef = useRef<Record<string, string>>({});
  const [assistantName, setAssistantName] = useState("Iris");
  const [appVersion, setAppVersion] = useState<string>(pkg.version ?? "dev");
  useEffect(() => {
    let cancelled = false;
    getVersion()
      .then((v) => { if (!cancelled && v) setAppVersion(v); })
      .catch(() => { /* outside Tauri: keep package.json version */ });
    return () => { cancelled = true; };
  }, []);
  const [permissionSettings, setPermissionSettings] = useState<PermissionSettings>(DEFAULT_PERMISSION_SETTINGS);
  const [inlinePermissionQueue, setInlinePermissionQueue] = useState<InlinePermissionRequest[]>([]);
  const inlinePermissionResolverRef = useRef<Record<string, (value: boolean) => void>>({});
  const [agentProficiencies, setAgentProficiencies] = useState<AgentProficiency[]>(DEFAULT_AGENT_PROFICIENCIES);
  const [observedProficiencies, setObservedProficiencies] = useState<Record<string, { successes: number; failures: number; verifiedCheckpoints: number }>>({});
  const [agentStatsDraftName, setAgentStatsDraftName] = useState("");
  const [lastTaskTags, setLastTaskTags] = useState<string[]>([]);
  const [lastTaskConfidence, setLastTaskConfidence] = useState<number>(50);
  const agentStatsHydratedRef = useRef(false);
  const [agentTelemetry, setAgentTelemetry] = useState<{
    samples?: { ts: number; stage: string; inference?: { promptEvalCount?: number; evalCount?: number; tokensPerSecond?: number; wallClockMs?: number; model?: string }; toolLatencyMs?: number; sidecarLatencyMs?: number; ok: boolean }[];
    summary?: { inferenceCalls?: number; toolCalls?: number; sidecarProbes?: number; lastTokensPerSecond?: number; lastWallClockMs?: number };
  } | null>(null);
  const [agentTelemetryStatus, setAgentTelemetryStatus] = useState("");
  const [themePreset, setThemePreset] = useState<ThemePreset>(() => readStoredThemePreset());
  const [customThemeColor, setCustomThemeColor] = useState(() => readStoredThemeColor());
  const [colorMode, setColorMode] = useState<"dark" | "light">(() => readStoredColorMode());
  const [uiScale, setUiScale] = useState<number>(() => readStoredUiScale());
  const [pinnedOnTop, setPinnedOnTop] = useState<boolean>(() => {
    try { return localStorage.getItem("iris.window.pinned") === "1"; } catch { return false; }
  });
  const [networkEnabled, setNetworkEnabled] = useState(false);
  const [universalDatawebEnabled, setUniversalDatawebEnabled] = useState(true);
  const [networkDraftEnabled, setNetworkDraftEnabled] = useState(false);
  const [pendingNetworkConfirm, setPendingNetworkConfirm] = useState(false);
  const [networkSaveStatus, setNetworkSaveStatus] = useState<string | null>(null);
  const [manualDownloadUrl, setManualDownloadUrl] = useState("");
  const [releaseNotesUrl, setReleaseNotesUrl] = useState("");
  const [updateFeedUrl, setUpdateFeedUrl] = useState("");
  const [autoUpdatesEnabled, setAutoUpdatesEnabled] = useState(false);
  const [githubReleaseRepo, setGithubReleaseRepo] = useState("KennyCrowPixels/Iris_for_Godot");
  const [preferMsiInstaller, setPreferMsiInstaller] = useState(false);
  const [includePrereleaseInstaller, setIncludePrereleaseInstaller] = useState(true);
  // MCP draft: buffered edits, only saved to repoStore on "Save MCPs" button
  const [mcpDraft, setMcpDraft] = useState<McpConnection[]>([]);
  const [sshDraft, setSshDraft] = useState<SshConnection[]>([]);
  const [toolDraft, setToolDraft] = useState<IrisToolDef[]>([]);
  const [mcpLaunchStatus, setMcpLaunchStatus] = useState<Record<string, { pid: number; launched: boolean }>>({});
  const [mcpHealthStatus, setMcpHealthStatus] = useState<Record<string, { state: "stopped" | "launching" | "bridge_up" | "connected" | "error"; message: string; toolCount?: number }>>({});
  const [bridgeCapabilitySnapshot, setBridgeCapabilitySnapshot] = useState<BridgeCapabilitySnapshot | null>(null);
  const [bridgeCapabilityByMcpId, setBridgeCapabilityByMcpId] = useState<Record<string, BridgeCapability>>({});
  const [bridgeCapabilityBusy, setBridgeCapabilityBusy] = useState(false);
  const [sshConnectStatus, setSshConnectStatus] = useState<Record<string, { connected: boolean; checking: boolean; message?: string }>>({});
  const [chatBridgePanelOpen, setChatBridgePanelOpen] = useState(false);
  const chatBridgeRef = useRef<HTMLDivElement>(null);
  const [actionTraceByTab, setActionTraceByTab] = useState<Record<number, IrisActionTrace[]>>({});
  const [flowAdjustmentsByTab, setFlowAdjustmentsByTab] = useState<Record<number, string[]>>({});
  // Routine execution state
  const [activeRoutine, setActiveRoutine] = useState<ActiveRoutine | null>(null);
  const [activeRoutineTabId, setActiveRoutineTabId] = useState<number | null>(null);
  const [routineExpanded, setRoutineExpanded] = useState(false);
  const [workLogByTab, setWorkLogByTab] = useState<Record<number, WorkLogEntry[]>>({});
  const [windowList, setWindowList] = useState<WindowInfo[]>([]);
  const [systemStats, setSystemStats] = useState<{ cpuPercent: number; memUsedMb: number; memTotalMb: number } | null>(null);
  const [corePersonaPrompt, setCorePersonaPrompt] = useState("");
  const [userPersonaPrompt, setUserPersonaPrompt] = useState("");
  const [userPersonaSavedPrompt, setUserPersonaSavedPrompt] = useState("");
  const [userPersonaDirty, setUserPersonaDirty] = useState(false);
  const [userPersonaActive, setUserPersonaActive] = useState(false);
  // Sprint 3A general preferences (persisted via SetupFlags)
  const [historyTurnLimit, setHistoryTurnLimit] = useState<number>(24);
  const [completionSoundEnabled, setCompletionSoundEnabled] = useState<boolean>(true);
  const [chatFontScale, setChatFontScale] = useState<number>(100);
  const [generalPrefsStatus, setGeneralPrefsStatus] = useState<string>("");
  const [resetUiConfirm, setResetUiConfirm] = useState(false);
  const completionSoundRef = useRef<boolean>(true);
  const chatFontScaleRef = useRef<number>(100);
  const [repoStore, setRepoStore] = useState<RepoProjectStore>({ repos: [], mcps: [], sshs: [], projects: [], tools: [] });
  const [roles, setRoles] = useState<RoleDefinition[]>([]);
  const [tabRoleOverrides, setTabRoleOverrides] = useState<Record<number, { primaryRoleId?: string; secondaryRoleIds?: string[] }>>({});
  const [projectDescriptionDrafts, setProjectDescriptionDrafts] = useState<Record<string, string>>({});
  const [projectManipulationRootDrafts, setProjectManipulationRootDrafts] = useState<Record<string, string>>({});
  const [projectDescriptionDirty, setProjectDescriptionDirty] = useState<Record<string, boolean>>({});
  // Ref mirrors so timers/callbacks always read the latest draft + dirty state.
  const projectDescriptionDraftsRef = useRef<Record<string, string>>({});
  const projectManipulationRootDraftsRef = useRef<Record<string, string>>({});
  const projectDescriptionDirtyRef = useRef<Record<string, boolean>>({});
  const repoStoreRef = useRef<RepoProjectStore>({ repos: [], mcps: [], sshs: [], projects: [], tools: [] });
  projectDescriptionDraftsRef.current = projectDescriptionDrafts;
  projectManipulationRootDraftsRef.current = projectManipulationRootDrafts;
  projectDescriptionDirtyRef.current = projectDescriptionDirty;
  repoStoreRef.current = repoStore;
  const [repoAssistantMessages, setRepoAssistantMessages] = useState<RepoAssistantMessage[]>([
    {
      role: "assistant",
      text: "Repo assistant is available. Ask what repos are useful, or paste a Git URL and ask me to install it into a selected repo folder.",
    },
  ]);
  const [repoAssistantInput, setRepoAssistantInput] = useState("");
  const [repoAssistantBusy, setRepoAssistantBusy] = useState(false);
  const [repoAssistantTargetRepoId, setRepoAssistantTargetRepoId] = useState<string>("");
  const [repoTreeExpanded, setRepoTreeExpanded] = useState<Record<string, boolean>>({});
  const [repoAutoSelectingId, setRepoAutoSelectingId] = useState<string | null>(null);
  const [repoAutoStatus, setRepoAutoStatus] = useState<Record<string, string>>({});
  const [repoActionStatus, setRepoActionStatus] = useState<Record<string, string>>({});
  const [repoActionBusy, setRepoActionBusy] = useState<Record<string, boolean>>({});
  const [codebaseIndexStatus, setCodebaseIndexStatus] = useState<Record<string, { totalChunks: number; repoChunks: number; detail: string; connected: boolean }>>({});
  const [codebaseIndexBusy, setCodebaseIndexBusy] = useState<Record<string, boolean>>({});
  const [codebaseIndexError, setCodebaseIndexError] = useState<Record<string, string>>({});
  // MAC-5: live progress for the "Index All for Semantic Search" run.
  const [indexAllStatus, setIndexAllStatus] = useState<{ active: boolean; current: number; total: number; currentRepoName: string; summary: string }>({ active: false, current: 0, total: 0, currentRepoName: "", summary: "" });
  const [projectTreeExpanded, setProjectTreeExpanded] = useState<Record<string, boolean>>({});
  const [projectAutoSelectingId, setProjectAutoSelectingId] = useState<string | null>(null);
  const [projectAutoStatus, setProjectAutoStatus] = useState<Record<string, string>>({});
  const [tabProjectMap, setTabProjectMap] = useState<Record<number, string | null>>({});
  // MAC-W2B: Paired devices state for multi-device collaboration.
  const [pairedDevices, setPairedDevices] = useState<import("./lib/peerDevices").PairedDevice[]>([]);
  const [peerCards, setPeerCards] = useState<Record<string, PeerHeartbeatCard>>({});
  const [peerBusyDeviceId, setPeerBusyDeviceId] = useState<string | null>(null);
  const [peerPolicy, setPeerPolicy] = useState<{ localUserPriority: boolean; dndMode: boolean }>({ localUserPriority: true, dndMode: false });
  // MAC-W3A: Chat-side Devices popover and LAN discovery state.
  const [chatDevicesPanelOpen, setChatDevicesPanelOpen] = useState(false);
  const [discoveredPeers, setDiscoveredPeers] = useState<Array<{ displayName: string; baseUrl: string; hostIp: string; port: number; apiVersion: string }>>([]);
  const [isScanningLan, setIsScanningLan] = useState(false);
  const [lanScanStatus, setLanScanStatus] = useState<string | null>(null);
  // PC-5: Smart prompt suggestions state.
  const [suggestedPrompts, setSuggestedPrompts] = useState<SuggestedPromptItem[]>([]);
  const [suggestedPromptsLoading, setSuggestedPromptsLoading] = useState(false);
  const [suggestedPromptsVisible, setSuggestedPromptsVisible] = useState(false);
  // PC-V1-SUGGEST-UI: epoch counter to drop stale suggestion responses.
  const suggestionEpochRef = useRef(0);
  const [memoryDebug, setMemoryDebug] = useState<MemoryDebugState>({
    lastResolver: "none",
    plannerPath: "legacy",
    plannerStrategy: "",
    plannerIntent: "",
    suggestedGodotVersion: "unspecified",
    lastNumericAnchor: null,
    activeArtifactLabel: "(none)",
    laneProject: "",
    laneCoding: "",
    laneRecall: "",
    transcriptChars: 0,
    updatedAt: 0,
  });
  const [startupStatus, setStartupStatus] = useState<StartupStatus>({
    active: true,
    step: "Booting Iris desktop app...",
    progress: 3,
  });
  const [centerDialog, setCenterDialog] = useState<CenterDialogState>({
    open: false,
    title: "",
    message: "",
    confirmLabel: "OK",
    cancelLabel: "Cancel",
  });
  const centerDialogResolverRef = useRef<((value: boolean) => void) | null>(null);

  function askCenteredConfirm(args: {
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
  }): Promise<boolean> {
    return new Promise((resolve) => {
      centerDialogResolverRef.current = resolve;
      setCenterDialog({
        open: true,
        title: args.title,
        message: args.message,
        confirmLabel: args.confirmLabel || "OK",
        cancelLabel: args.cancelLabel || "Cancel",
      });
    });
  }

  function resolveCenteredConfirm(value: boolean) {
    const resolver = centerDialogResolverRef.current;
    centerDialogResolverRef.current = null;
    setCenterDialog((prev) => ({ ...prev, open: false }));
    if (resolver) resolver(value);
  }

  function askInlinePermission(args: Omit<InlinePermissionRequest, "id">): Promise<boolean> {
    return new Promise((resolve) => {
      const id = makeId("perm");
      inlinePermissionResolverRef.current[id] = resolve;
      setInlinePermissionQueue((prev) => [...prev, { id, ...args }]);
    });
  }

  function resolveInlinePermission(id: string, value: boolean) {
    const resolver = inlinePermissionResolverRef.current[id];
    if (resolver) {
      delete inlinePermissionResolverRef.current[id];
      resolver(value);
    }
    setInlinePermissionQueue((prev) => prev.filter((item) => item.id !== id));
  }

  async function persistPermissionSettings(next: PermissionSettings) {
    setPermissionSettings(next);
    try {
      await invoke("set_setup_flags", {
        args: {
          permissionMode: next.mode,
          alwaysAllowLowRisk: next.alwaysAllowLowRisk,
          allowIterationWithoutPrompt: next.allowIterationWithoutPrompt,
          testingConfidenceThreshold: next.testingConfidenceThreshold,
          autoApproveEnabled: next.autoApproveEnabled,
          autoApproveCategories: next.autoApproveCategories,
          terminalAutoApprovePrefixes: next.terminalAutoApprovePrefixes,
          autoRecoverLoopGuard: next.autoRecoverLoopGuard,
        },
      });
    } catch (e) {
      console.warn("Failed to persist permission settings", e);
    }
  }

  /** Chat-footer popover handler: keeps the master toggle and permission mode in sync. */
  function updateAutoApproveState(next: AutoApproveState) {
    void persistPermissionSettings({
      ...permissionSettings,
      autoApproveEnabled: next.enabled,
      autoApproveCategories: next.categories,
      autoRecoverLoopGuard:
        typeof next.autoRecoverLoopGuard === "boolean"
          ? next.autoRecoverLoopGuard
          : permissionSettings.autoRecoverLoopGuard,
      // The master toggle and the "testing" permission mode are two views of Autopilot.
      mode: next.enabled ? "testing" : permissionSettings.mode === "testing" ? "balanced" : permissionSettings.mode,
    });
  }

  async function persistAgentProficiencies(next: AgentProficiency[]) {
    const normalized = next.map((item) => ({
      ...item,
      name: String(item.name || "").trim() || "Untitled Skill",
      score: Number(clampScore(item.score)),
    }));
    setAgentProficiencies(normalized);
    try {
      await invoke("set_setup_flags", {
        args: {
          agentProficienciesJson: JSON.stringify(normalized),
        },
      });
    } catch (e) {
      console.warn("Failed to persist agent proficiencies", e);
    }
  }

  function applyProficiencyDelta(tags: string[], delta: number) {
    if (!tags.length || !delta) return;
    setAgentProficiencies((prev) => {
      const normalizedTags = tags.map(normalizeProficiencyName);
      const touched = new Set<string>();
      const next = prev.map((item) => {
        const k = normalizeProficiencyName(item.name);
        if (!normalizedTags.includes(k)) return item;
        touched.add(k);
        return { ...item, score: clampScore(item.score + delta) };
      });
      for (const tag of normalizedTags) {
        if (!touched.has(tag)) {
          next.push({ id: makeId("prof"), name: tag.replace(/\b\w/g, (m) => m.toUpperCase()), score: clampScore(50 + delta) });
        }
      }
      return next;
    });
  }

  useEffect(() => {
    if (setupResult === "ready") {
      setCoderReady(true);
      setModelStatus("ready");
    } else if (setupResult === "missing-ollama" || setupResult === "missing-models") {
      setCoderReady(false);
    }
  }, [setupResult]);

  // Listen for codebase indexing progress events.
  useEffect(() => {
    const unlisten = listen<{ repoId: string; processedFiles: number; totalFiles: number; chunksIndexed: number; status: string }>("codebase-index-progress", (event) => {
      const { repoId, processedFiles, totalFiles, chunksIndexed, status } = event.payload;
      if (status === "indexing") {
        setCodebaseIndexStatus((prev) => ({ ...prev, [repoId]: { totalChunks: chunksIndexed, repoChunks: chunksIndexed, detail: `Indexing: ${processedFiles}/${totalFiles} files, ${chunksIndexed} chunks`, connected: true } }));
      }
    });
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  // Modelfile editor state
  const [modelfileDatas, setModelfileDatas] = useState<Record<string, ModelfileDataFE>>({});
  const [modelfileEdits, setModelfileEdits] = useState<Record<string, ModelfileParamFE[]>>({});
  const [modelfileFromEdits, setModelfileFromEdits] = useState<Record<string, string>>({});
  const [modelfileSubTab, setModelfileSubTab] = useState<string>("modelfile_organizer.txt");
  const [modelfileSaving, setModelfileSaving] = useState<Record<string, boolean>>({});
  const [modelfileSavedStatus, setModelfileSavedStatus] = useState<Record<string, boolean>>({});
  const [modelfileDirty, setModelfileDirty] = useState<Record<string, boolean>>({});
  const [modelfileHistory, setModelfileHistory] = useState<Record<string, ModelfileSnapshot[]>>({});
  const [modelfileLoadError, setModelfileLoadError] = useState<string | null>(null);
  const [modelfileFilenames, setModelfileFilenames] = useState<string[]>([]);
  const modelfileLoadedRef = useRef(false);
  const modelfileBaselineHashRef = useRef<Record<string, string>>({});
  const modelfileChangeLogRef = useRef<Record<string, ModelfileChangeEntry[]>>({});
  
  // Direct Model Bindings state (shared with DirectModelPanel)
  const [directBindings, setDirectBindings] = useState<DirectModelBindings | null>(null);
  const unifiedSingleModelMode = directBindings?.unifiedSingleModel ?? false;

  // ── Sprint 1D: Transparent profile blueprint + one-click pull + hot-apply params ──
  const [profileBlueprint, setProfileBlueprint] = useState<ProfileBlueprintFE | null>(null);
  const [profileApplyStatus, setProfileApplyStatus] = useState<string | null>(null);
  // Bumped by "Scan Hardware & Recommend" so the collapsed Recommended Models
  // panel re-runs its hardware/runtime scan alongside the profile refresh.
  const [recommendationsRefreshKey, setRecommendationsRefreshKey] = useState(0);
  const [pullProgress, setPullProgress] = useState<{ model: string; status: string; percent: number; done: boolean; error?: string } | null>(null);
  const [pullingModel, setPullingModel] = useState<string | null>(null);
  const [sidecarConfig, setSidecarConfig] = useState<SidecarConfigFE | null>(null);
  const [boundParamsModel, setBoundParamsModel] = useState<string>("");
  const [boundParamsDraft, setBoundParamsDraft] = useState<Record<string, string>>({});
  const [boundParamsStatus, setBoundParamsStatus] = useState<string | null>(null);
  const [boundParamsDirty, setBoundParamsDirty] = useState(false);
  const [boundParamsSaving, setBoundParamsSaving] = useState(false);
  const [bridgesSaving, setBridgesSaving] = useState(false);

  const MODEFILE_HISTORY_STORAGE_KEY = "iris.modelfiles.history.v1";
  const MODEFILE_CHANGELOG_STORAGE_KEY = "iris.modelfiles.changelog.v1";

  const currentTab = tabs.find(t => t.id === activeTab);
  const hasChatTabs = tabs.some(t => t.type === "chat");
  const canAddChatTab = tabs.filter(tab => tab.type === "chat").length < maxChatTabs;
  const menuLocked = startupStatus.active || modelStatus === "checking" || modelStatus === "loading";
  const setupChecklist: SetupChecklistItem[] = [
    {
      id: "ollama",
      label: "Ollama runtime installed",
      done: setupResult === "ready" || coderReady === true,
      hint: "Install via the startup setup modal if missing.",
    },
    {
      id: "models",
      label: "Core models pulled",
      done: setupResult === "ready",
      hint: "Use setup modal -> Pull Models.",
    },
    {
      id: "network",
      label: "Network assist configured",
      done: networkEnabled === networkDraftEnabled,
      hint: "Settings -> Network -> Save Network Setting.",
    },
    {
      id: "updates",
      label: "Manual update URL configured",
      done: isValidHttpUrl(manualDownloadUrl),
      hint: "Settings -> Network -> Manual App Updates.",
    },
    {
      id: "desktop",
      label: "Desktop tools policy set",
      done: desktopToolsEnabled,
      hint: "Settings -> Bridges -> Desktop tools toggle (MCP context is now project-linked).",
    },
  ];
  const setupChecklistDone = setupChecklist.filter((item) => item.done).length;
  const setupChecklistPct = Math.round((setupChecklistDone / Math.max(setupChecklist.length, 1)) * 100);
  function setReadinessChecklistVisible(visible: boolean) {
    setReadinessChecklistHidden(!visible);
    try { localStorage.setItem("iris.ui.readinessChecklistHidden", String(!visible)); }
    catch {}
  }
  const activeThemeColor = themePreset === "Custom" ? customThemeColor : THEME_PRESET_COLORS[themePreset as Exclude<ThemePreset, "Custom">];
  const isLightMode = colorMode === "light";
  const palette = themeTokens(themePreset, customThemeColor, isLightMode);
  const appBgColor = palette["--app-bg"];
  const appBorderColor = palette["--app-border"];
  const appSurfaceColor = palette["--app-surface"];
  const appTabBgColor = palette["--app-tab-bg"];
  const appTabActiveBgColor = palette["--app-tab-active-bg"];
  const appInputBgColor = palette["--app-input-bg"];
  const appPanelBgColor = palette["--app-panel-bg"];
  const appUserBubbleColor = palette["--app-user-bubble"];
  const appTextColor = palette["--app-text"];
  useEffect(() => {
    for (const [name, value] of Object.entries(themeTokens(themePreset, customThemeColor, isLightMode))) {
      document.documentElement.style.setProperty(name, value);
    }
    document.documentElement.style.colorScheme = isLightMode ? "light" : "dark";
  }, [themePreset, customThemeColor, isLightMode]);
  useEffect(() => { applyUiScale(uiScale); }, [uiScale]);

  // Compact "always on top" mode: remember the normal bounds, shrink Iris into the corner of the
  // current screen's work area above other windows, and restore the bounds when turned off.
  async function applyPinnedOnTop(next: boolean, remember = true) {
    if (!(window as any).__TAURI__) {
      showRuntimeToast("Keep-on-top is available in the desktop app.");
      return;
    }
    const appWindow = getCurrentWindow();
    try {
      if (next) {
        const maximized = await appWindow.isMaximized();
        if (remember) {
          const position = await appWindow.outerPosition();
          const size = await appWindow.outerSize();
          localStorage.setItem("iris.window.restoreBounds", JSON.stringify({ x: position.x, y: position.y, width: size.width, height: size.height, maximized }));
        }
        if (maximized) await appWindow.unmaximize();
        const monitor = await currentMonitor();
        const scale = monitor?.scaleFactor || 1;
        const area = monitor?.workArea ?? (monitor ? { position: monitor.position, size: monitor.size } : null);
        const areaX = (area?.position.x ?? 0) / scale;
        const areaY = (area?.position.y ?? 0) / scale;
        const areaWidth = (area?.size.width ?? 1920 * scale) / scale;
        const areaHeight = (area?.size.height ?? 1040 * scale) / scale;
        const width = 640;
        const height = Math.round(Math.min(760, Math.max(520, areaHeight * 0.62)));
        await appWindow.setSize(new LogicalSize(width, height));
        await appWindow.setPosition(new LogicalPosition(Math.round(areaX + areaWidth - width - 16), Math.round(areaY + areaHeight - height - 16)));
        await appWindow.setAlwaysOnTop(true);
      } else {
        await appWindow.setAlwaysOnTop(false);
        const saved = JSON.parse(localStorage.getItem("iris.window.restoreBounds") || "null");
        if (saved && saved.width > 0 && saved.height > 0) {
          await appWindow.setSize(new PhysicalSize(saved.width, saved.height));
          await appWindow.setPosition(new PhysicalPosition(saved.x, saved.y));
          if (saved.maximized) await appWindow.maximize();
        }
      }
      localStorage.setItem("iris.window.pinned", next ? "1" : "0");
      setPinnedOnTop(next);
    } catch (error) {
      showRuntimeToast(`Couldn't change the window mode: ${String(error)}`);
    }
  }

  useEffect(() => {
    if (!pinnedOnTop) return;
    let cancelled = false;
    void waitForTauri().then(() => { if (!cancelled) void applyPinnedOnTop(true); }).catch(() => {});
    return () => { cancelled = true; };
    // Re-apply the saved mode once at startup only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const assistantLabel = assistantName.trim() || "Iris";
  const versionBadge = import.meta.env.DEV ? `v${appVersion} · dev` : `v${appVersion}`;
  const activeProjectId = tabProjectMap[activeTab] ?? null;
  const chatMessages = currentTab?.messages || [];
  const lastUserMessageIdx = (() => {
    for (let i = chatMessages.length - 1; i >= 0; i--) {
      if (chatMessages[i]?.role === "user") return i;
    }
    return -1;
  })();

  function updateTabPromptHistory(tabId: number, prompt: string) {
    const normalized = prompt.trim();
    if (!normalized) return;
    setTabs(prev => prev.map(tab => {
      if (tab.id !== tabId || tab.type !== "chat") return tab;
      const existing = Array.isArray(tab.promptHistory) ? tab.promptHistory : [];
      const deduped = [normalized, ...existing.filter((item) => item !== normalized)].slice(0, 60);
      return { ...tab, promptHistory: deduped };
    }));
  }

  async function persistTabSnapshotState(tabId: number, overrides?: Partial<Snapshot>) {
    const tabObj = tabs.find(t => t.id === tabId);
    if (!tabObj || tabObj.type !== "chat") return;
    const nowTs = Math.floor(Date.now() / 1000);
    const existing = await readTabSnapshot(tabId).catch(() => null);
    await persistSnapshot(tabId, {
      title: overrides?.title ?? tabObj.title,
      messages: overrides?.messages ?? (existing?.messages as any) ?? ((tabObj.messages || []).map((m: any) => ({
        role: m.role,
        text: m.text,
        time: m?.time ?? nowTs,
      })) as any),
      associatedProjectId: overrides && "associatedProjectId" in overrides
        ? overrides.associatedProjectId ?? null
        : tabProjectMap[tabId] !== undefined ? tabProjectMap[tabId] : existing?.associatedProjectId ?? null,
      microSummary: overrides?.microSummary ?? existing?.microSummary ?? "",
      dialogueBullets: overrides?.dialogueBullets ?? existing?.dialogueBullets ?? "",
      summary: overrides?.summary ?? existing?.summary ?? "",
      artifacts: overrides?.artifacts ?? existing?.artifacts ?? [],
      promptHistory: overrides?.promptHistory ?? tabObj.promptHistory ?? existing?.promptHistory ?? [],
      last_updated: overrides?.last_updated ?? nowTs,
    });
  }

  useEffect(() => {
    promptHistoryIndexRef.current = -1;
    promptHistoryDraftRef.current = "";
  }, [activeTab]);

  // MAC-R1A: Clear suggestion chips on tab switch to prevent stale flash.
  useEffect(() => {
    suggestionEpochRef.current += 1;
    setSuggestedPrompts([]);
    setSuggestedPromptsVisible(false);
    setSuggestedPromptsLoading(false);
  }, [activeTab]);


  const activeProject = repoStore.projects.find((p) => p.id === activeProjectId) || null;
  useEffect(() => {
    if (currentTab?.type === "chat") lastContextChatRef.current = activeTab;
  }, [activeTab, currentTab?.type]);
  const contextChat = currentTab?.type === "chat" ? currentTab : tabs.find((tab) => tab.id === lastContextChatRef.current && tab.type === "chat") ?? tabs.find((tab) => tab.type === "chat");
  const contextProject = repoStore.projects.find((project) => project.id === (contextChat ? tabProjectMap[contextChat.id] : null) && project.enabled);
  const contextMcpCount = repoStore.mcps.filter((connection) => connection.enabled && contextProject?.mcpIds.includes(connection.id)).length;
  const activeProjectMcpIds = new Set((activeProject?.mcpIds || []).map((id) => String(id)));
  const activeProjectSshIds = new Set((activeProject?.sshIds || []).map((id) => String(id)));
  const launchableProjectMcps = activeProject && mcpEnabled
    ? repoStore.mcps.filter((m) => {
        if (!m.enabled || !activeProjectMcpIds.has(String(m.id))) return false;
        const parsed = parseMcpTarget(m.target);
        const isStdio = m.connectionType === "stdio" || parsed.type === "stdio";
        return isStdio && !!(m.launchCommand || parsed.command);
      })
    : [];
  const launchableProjectSsh = activeProject
    ? repoStore.sshs.filter((s) => s.enabled && !!s.host.trim() && activeProjectSshIds.has(String(s.id)))
    : [];
  const showChatBridgeControls = currentTab?.type === "chat" && (launchableProjectMcps.length > 0 || launchableProjectSsh.length > 0);

  function modelfileHash(snapshot: { fromModel: string; params: ModelfileParamFE[]; systemPrompt: string; nickname: string }): string {
    const normalizedParams = [...(snapshot.params || [])]
      .map((p) => ({ key: String(p.key || ""), value: String(p.value || "") }))
      .sort((a, b) => a.key.localeCompare(b.key));
    return JSON.stringify({
      fromModel: String(snapshot.fromModel || "").trim(),
      systemPrompt: String(snapshot.systemPrompt || ""),
      nickname: String(snapshot.nickname || ""),
      params: normalizedParams,
    });
  }

  function currentModelfileSnapshot(filename: string, reason: string): ModelfileSnapshot {
    const data = modelfileDatas[filename];
    return {
      fromModel: String(modelfileFromEdits[filename] ?? data?.fromModel ?? ""),
      params: (modelfileEdits[filename] || data?.params || []).map((p) => ({ ...p })),
      systemPrompt: String(data?.systemPrompt || ""),
      nickname: String(data?.nickname || ""),
      ts: Math.floor(Date.now() / 1000),
      reason,
    };
  }

  function appendModelfileChangeLog(filename: string, event: string, detail: string) {
    const existing = modelfileChangeLogRef.current[filename] || [];
    const next = [...existing, { ts: Math.floor(Date.now() / 1000), event, detail }].slice(-300);
    modelfileChangeLogRef.current = { ...modelfileChangeLogRef.current, [filename]: next };
    try {
      localStorage.setItem(MODEFILE_CHANGELOG_STORAGE_KEY, JSON.stringify(modelfileChangeLogRef.current));
    } catch {}
  }

  function markModelfileDirtyState(filename: string) {
    setModelfileDirty((prev) => ({ ...prev, [filename]: true }));
    setModelfileSavedStatus((prev) => ({ ...prev, [filename]: false }));
  }

  function recordModelfileStep(filename: string, reason: string) {
    const snap = currentModelfileSnapshot(filename, reason);
    const snapHash = modelfileHash(snap);
    setModelfileHistory((prev) => {
      const stack = prev[filename] || [];
      const last = stack.length ? stack[stack.length - 1] : null;
      if (last && modelfileHash(last) === snapHash) {
        return prev;
      }
      const nextStack = [...stack, snap].slice(-240);
      return { ...prev, [filename]: nextStack };
    });
    appendModelfileChangeLog(filename, "edit", reason);
  }

  function applyModelfileSnapshot(filename: string, snap: ModelfileSnapshot) {
    setModelfileFromEdits((prev) => ({ ...prev, [filename]: snap.fromModel }));
    setModelfileEdits((prev) => ({ ...prev, [filename]: snap.params.map((p) => ({ ...p })) }));
    setModelfileDatas((prev) => {
      const current = prev[filename];
      if (!current) return prev;
      return {
        ...prev,
        [filename]: {
          ...current,
          nickname: snap.nickname,
          displayName: snap.nickname || current.displayName,
          systemPrompt: snap.systemPrompt,
          fromModel: snap.fromModel,
          params: snap.params.map((p) => ({ ...p })),
        },
      };
    });
    markModelfileDirtyState(filename);
  }

  function undoModelfileStep(filename: string) {
    const stack = modelfileHistory[filename] || [];
    if (!stack.length) return;
    const popped = stack[stack.length - 1];
    setModelfileHistory((prev) => ({
      ...prev,
      [filename]: (prev[filename] || []).slice(0, -1),
    }));
    applyModelfileSnapshot(filename, popped);
    appendModelfileChangeLog(filename, "undo", popped.reason || "undo");
  }

  function clearModelfileDraft(filename: string) {
    const data = modelfileDatas[filename];
    if (!data) return;
    recordModelfileStep(filename, "clear-draft");
    setModelfileFromEdits((prev) => ({ ...prev, [filename]: "" }));
    setModelfileEdits((prev) => ({
      ...prev,
      [filename]: (prev[filename] || data.params || []).map((p) => ({ ...p, value: "" })),
    }));
    setModelfileDatas((prev) => ({
      ...prev,
      [filename]: {
        ...(prev[filename] || data),
        nickname: "",
        systemPrompt: "",
      },
    }));
    markModelfileDirtyState(filename);
    appendModelfileChangeLog(filename, "clear", "Cleared draft values");
  }

  function applyAutomaticModelfileSettings(filename: string) {
    const data = modelfileDatas[filename];
    if (!data) return;
    recordModelfileStep(filename, "automatic-tune");
    const fromModel = String(modelfileFromEdits[filename] ?? data.fromModel ?? "");
    const currentParams = modelfileEdits[filename] || data.params || [];
    const tuned = autoTuneModelfileParams({
      filename,
      fromModel,
      profile: llmProfile,
      currentParams,
    });
    setModelfileEdits((prev) => ({ ...prev, [filename]: tuned }));
    markModelfileDirtyState(filename);
    appendModelfileChangeLog(filename, "automatic", `Auto-tuned for ${fromModel || "profile defaults"}`);
  }

  function isProjectBridgeConnected(project: ProjectDef | null): boolean {
    if (!project) return false;
    const mcpConnected = (project.mcpIds || []).some((id) => {
      const st = mcpHealthStatus[String(id)];
      const launched = !!mcpLaunchStatus[String(id)]?.launched;
      return launched && (st?.state === "connected" || st?.state === "bridge_up");
    });
    if (mcpConnected) return true;
    return (project.sshIds || []).some((id) => !!sshConnectStatus[String(id)]?.connected);
  }

  async function refreshProjectBridgeMetadata(project: ProjectDef, options?: { forceFullPull?: boolean; reason?: string }) {
    if (!project?.enabled) return;
    if (!isProjectBridgeConnected(project)) return;

    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const forceFullPull = !!options?.forceFullPull;
    const reason = String(options?.reason || "bridge_sync");
    const throttleMs = forceFullPull ? 0 : 4 * 60 * 1000;
    const lastAttempt = bridgeMetaRefreshRef.current[project.id] || 0;
    if (!forceFullPull && nowMs - lastAttempt < throttleMs) return;
    bridgeMetaRefreshRef.current[project.id] = nowMs;

    const rootPath = String(project.manipulationRootPath || "").trim();
    const connectedMcps = repoStore.mcps.filter((m) =>
      m.enabled &&
      (project.mcpIds || []).includes(m.id) &&
      !!mcpLaunchStatus[m.id]?.launched &&
      ["connected", "bridge_up"].includes(mcpHealthStatus[m.id]?.state || "")
    );

    let detectedVersion = "";
    for (const mcp of connectedMcps) {
      const parsed = parseMcpTarget(mcp.target);
      const connectionType = parsed.type;
      const command = mcp.launchCommand || parsed.command;
      const args = Array.isArray(mcp.launchArgs) ? mcp.launchArgs.map(String) : (parsed.args ?? []);
      const target = typeof mcp.target === "string" ? mcp.target : "";
      try {
        const tools = await withTimeout(invoke("mcp_list_tools", {
          mcpId: mcp.id,
          target,
          connectionType,
          command: connectionType === "stdio" ? command : (parsed.url || target),
          args,
        }) as Promise<Array<{ name: string }>>, 2200, `mcp_list_tools:meta:${mcp.name}`);
        const names = (Array.isArray(tools) ? tools : [])
          .map((t) => String(t?.name || "").trim())
          .filter(Boolean);
        const preferred = names.filter((n) => /(version|project|engine|godot)/i.test(n));
        const candidates = [...preferred, ...names].slice(0, 12);
        for (const toolName of candidates) {
          try {
            const raw = await withTimeout(invoke("mcp_call_tool", {
              mcpId: mcp.id,
              target,
              connectionType,
              command: connectionType === "stdio" ? command : (parsed.url || target),
              args,
              toolName,
              arguments: {},
            }), 2600, `mcp_call_tool:meta:${toolName}`);
            const parsedVersion = extractGodotVersionFromUnknown(raw);
            if (parsedVersion) {
              detectedVersion = parsedVersion;
              break;
            }
          } catch {}
        }
      } catch {}
      if (detectedVersion) break;
    }

    if (!detectedVersion && rootPath) {
      try {
        const projectFile = await withTimeout(
          invoke("fs_read_text", { root: rootPath, path: "project.godot", maxChars: 12000 }) as Promise<string>,
          1600,
          "fs_read_text(project.godot)"
        );
        detectedVersion = parseGodotVersionFromProjectFile(projectFile) || "";
      } catch {}
    }

    const fullPullDue = forceFullPull || !project.lastFullProjectPullAt || (nowSec - Number(project.lastFullProjectPullAt || 0) > 6 * 60 * 60);
    let projectLayoutNote = "";
    if (fullPullDue && rootPath) {
      try {
        const entries = await withTimeout(
          invoke("fs_list_dir", { root: rootPath, path: "." }) as Promise<RepoEntry[]>,
          1800,
          "fs_list_dir(bridge_sync)"
        );
        projectLayoutNote = (Array.isArray(entries) ? entries : [])
          .slice(0, 80)
          .map((e) => `${e.isDir ? "[DIR]" : "[FILE]"} ${e.path}`)
          .join("\n");
      } catch {}
    }

    const nextVersion = String(detectedVersion || project.godotVersionCached || "").trim();
    const nextProject: ProjectDef = {
      ...project,
      godotVersionCached: nextVersion,
      lastBridgeSyncAt: nowSec,
      lastFullProjectPullAt: fullPullDue ? nowSec : Number(project.lastFullProjectPullAt || 0),
    };
    const hasProjectChange =
      String(project.godotVersionCached || "") !== String(nextProject.godotVersionCached || "") ||
      Number(project.lastBridgeSyncAt || 0) !== Number(nextProject.lastBridgeSyncAt || 0) ||
      Number(project.lastFullProjectPullAt || 0) !== Number(nextProject.lastFullProjectPullAt || 0);
    if (hasProjectChange) {
      const nextStore: RepoProjectStore = {
        ...repoStore,
        projects: repoStore.projects.map((p) => (p.id === project.id ? nextProject : p)),
      };
      await persistRepoStore(nextStore);
    }

    if (project.datawebEnabled) {
      try {
        const existing = await withTimeout(
          invoke("read_project_dataweb", { projectId: project.id }) as Promise<string>,
          1000,
          "read_project_dataweb(bridge_sync)"
        );
        const marker = "## Bridge Sync Metadata";
        const snapshot = [
          marker,
          `- Updated: ${new Date(nowMs).toISOString()}`,
          `- Reason: ${reason}`,
          `- Godot version: ${nextVersion || "unknown"}`,
          `- Full pull refreshed: ${fullPullDue ? "yes" : "no"}`,
          `- Manipulation root: ${rootPath || "(none)"}`,
          projectLayoutNote ? `Layout snapshot:\n${projectLayoutNote}` : "",
        ].filter(Boolean).join("\n");
        const next = existing.includes(marker)
          ? existing.replace(new RegExp(`${marker}[\\s\\S]*?(?=\\n## |$)`, "m"), snapshot)
          : `${existing.trim()}\n\n${snapshot}`.trim();
        await withTimeout(
          invoke("write_project_dataweb", { projectId: project.id, content: next }) as Promise<any>,
          1300,
          "write_project_dataweb(bridge_sync)"
        );
      } catch {}
    }
  }

  async function refreshProjectsForBridgeOpen(mcpId: string, reason: string) {
    const targets = repoStore.projects.filter((p) => p.enabled && (p.mcpIds || []).includes(mcpId));
    for (const p of targets) {
      try {
        await refreshProjectBridgeMetadata(p, { forceFullPull: true, reason });
      } catch {}
    }
  }
  const llmCapabilities = profileCapabilities(llmProfile);
  const lowPowerProfile = llmProfile === "Low" || llmProfile === "Minimal";
  const configuredRouteModels = [
    "iris-organizer",
    ...(modelConfig.coderEnabled ? ["iris-coder"] : []),
    ...(modelConfig.visionEnabled ? ["iris-vision"] : []),
    ...modelConfig.customModels.filter((m) => m.enabled).map((m) => m.filename.replace(/\.txt$/i, "")),
    ...(modelConfig.summarizerEnabled ? ["iris-summarizer"] : []),
  ];
  const configuredRouteSummary = `Configured route: ${configuredRouteModels.join(" -> ")}`;
  const contextPlan = profileContextPlan(llmProfile);
  const organizerFilename = modelfileFilenames.find((name) => name.toLowerCase().includes("organizer")) || "modelfile_organizer.txt";
  const coderFilename = modelfileFilenames.find((name) => name.toLowerCase().includes("coder")) || "modelfile_coder.txt";
  const summarizerFilename = modelfileFilenames.find((name) => name.toLowerCase().includes("summarizer")) || "modelfile_summarizer.txt";
  const visionFilename = modelfileFilenames.find((name) => name.toLowerCase().includes("vision")) || "modelfile_vision.txt";
  const organizerParamsLive = modelfileEdits[organizerFilename] || modelfileDatas[organizerFilename]?.params || [];
  const coderParamsLive = modelfileEdits[coderFilename] || modelfileDatas[coderFilename]?.params || [];
  const summarizerParamsLive = modelfileEdits[summarizerFilename] || modelfileDatas[summarizerFilename]?.params || [];
  const visionParamsLive = modelfileEdits[visionFilename] || modelfileDatas[visionFilename]?.params || [];
  const organizerNumCtxLive = readNumericParam(organizerParamsLive, "num_ctx", contextPlan.organizer);
  const coderNumCtxLive = readNumericParam(coderParamsLive, "num_ctx", contextPlan.coder);
  const summarizerNumCtxLive = readNumericParam(summarizerParamsLive, "num_ctx", contextPlan.summarizer);
  const visionNumCtxLive = readNumericParam(visionParamsLive, "num_ctx", contextPlan.vision);
  const liveTokenBudget = organizerNumCtxLive;
  const livePlannerTokenBudget = derivePlannerTokenBudget(llmProfile, organizerNumCtxLive);
  const reposContextActive = reposEnabled;
  const mcpContextActive = mcpEnabled && contextMcpCount > 0;
  const safeStringify = (v: unknown) => {
    try { return JSON.stringify(v); } catch { return "__ERR__"; }
  };
  const mcpDirty = safeStringify(mcpDraft) !== safeStringify(repoStore.mcps);
  const sshDirty = safeStringify(sshDraft) !== safeStringify(repoStore.sshs);
  const toolDirty = safeStringify(toolDraft) !== safeStringify(repoStore.tools);
  const activeInlinePermission = inlinePermissionQueue.length ? inlinePermissionQueue[0] : null;
  const effectiveFootprint = computeEffectiveContextFootprint({
    profile: llmProfile,
    tokenBudget: liveTokenBudget,
    plannerBudget: livePlannerTokenBudget,
    reposOn: reposContextActive,
    mcpOn: mcpContextActive,
    multiMcp: llmCapabilities.multiMcpEnabled,
    fullRag: llmCapabilities.fullRagEnabled,
    deepReasoning: llmCapabilities.deepReasoningEnabled,
    networkOn: networkEnabled,
    interpretV2On: interpretV2Enabled,
  });

  function shouldAskPermissionForAction(risk: ActionRisk, confidence: number, actionKey?: string): boolean {
    // Hard approval layer: when Autopilot is on (master toggle or "testing" mode),
    // bypass interactive approval pauses deterministically for permitted actions.
    if (permissionSettings.autoApproveEnabled || permissionSettings.mode === "testing") {
      const category = actionKey ? actionKey.split(".")[0] : "";
      const categoryKey = category === "filesystem" || category === "desktop" ? "write"
        : category === "ssh" || category === "mcp" ? "mcp"
        : category === "project" ? "subtasks"
        : category === "network" ? "network"
        : "read";
      if (permissionSettings.autoApproveCategories[categoryKey as keyof typeof permissionSettings.autoApproveCategories]) return false;
    }
    if (permissionSettings.alwaysAllowLowRisk && risk === "low") return false;
    if (permissionSettings.mode === "always_ask") return true;
    if (permissionSettings.mode === "testing" && confidence < permissionSettings.testingConfidenceThreshold) return true;
    if (risk === "high") return true;
    if (risk === "medium" && !permissionSettings.allowIterationWithoutPrompt) return true;
    return false;
  }

  async function requestActionPermission(args: {
    title: string;
    message: string;
    actionKey: string;
    risk: ActionRisk;
    confidence: number;
  }): Promise<boolean> {
    const ask = shouldAskPermissionForAction(args.risk, args.confidence, args.actionKey);
    if (!ask) return true;
    return askInlinePermission({
      title: args.title,
      message: args.message,
      actionKey: args.actionKey,
      risk: args.risk,
      confidence: args.confidence,
    });
  }

  useEffect(() => {
    return () => {
      if (hwToastTimerRef.current) clearTimeout(hwToastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("iris_runtime_notification_prefs", JSON.stringify(runtimeNotificationPrefs));
    } catch {}
  }, [runtimeNotificationPrefs]);

  useEffect(() => {
    try {
      localStorage.setItem(AUTONOMOUS_PANEL_PREFS_KEY, JSON.stringify({
        enabled: autonomousPanelEnabled,
        collapsed: autonomousPanelCollapsed,
      }));
    } catch {}
  }, [autonomousPanelEnabled, autonomousPanelCollapsed]);

  useEffect(() => {
    try {
      localStorage.setItem(COMPANION_PANEL_PREFS_KEY, JSON.stringify({
        enabled: companionPanelEnabled,
        collapsed: companionPanelCollapsed,
      }));
    } catch {}
  }, [companionPanelEnabled, companionPanelCollapsed]);

  useEffect(() => {
    try {
      localStorage.setItem(AUTONOMOUS_TASKS_KEY, JSON.stringify(autonomousTasks));
    } catch {}
  }, [autonomousTasks]);

  useEffect(() => {
    autonomousTasksRef.current = autonomousTasks;
  }, [autonomousTasks]);

  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  useEffect(() => {
    inputValueRef.current = input;
  }, [input]);

  useEffect(() => {
    networkEnabledRef.current = networkEnabled;
  }, [networkEnabled]);

  useEffect(() => {
    menuLockedRef.current = menuLocked;
  }, [menuLocked]);

  useEffect(() => {
    isGeneratingRef.current = isGenerating;
  }, [isGenerating]);

  useEffect(() => {
    if (!isGenerating) return;
    const timer = setInterval(() => setRuntimeNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isGenerating]);

  useEffect(() => {
    autonomousRuntimeByIdRef.current = autonomousRuntimeById;
    try {
      localStorage.setItem(AUTONOMOUS_RUNTIME_KEY, JSON.stringify(autonomousRuntimeById));
    } catch {}
  }, [autonomousRuntimeById]);

  useEffect(() => {
    setAutonomousRuntimeById((prev) => {
      const next: Record<string, AutonomousTaskRuntime> = {};
      for (const task of autonomousTasks) {
        const existing = prev[task.id];
        const runtime = buildRuntimeFromTaskDraft(task, existing);
        next[task.id] = runtime;
      }
      return next;
    });
  }, [autonomousTasks]);

  useEffect(() => {
    autonomousTickRef.current = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const current = autonomousRuntimeByIdRef.current;
      const next = Object.fromEntries(Object.entries(current).map(([taskId, runtime]) => [taskId, advanceTaskClock(runtime, now)]));
      if (Object.keys(next).some((taskId) => next[taskId] !== current[taskId])) {
        autonomousRuntimeByIdRef.current = next;
        setAutonomousRuntimeById(next);
      }
      const dueTaskId = Object.keys(next).find((taskId) => taskIsDue(next[taskId], now));
      if (!dueTaskId) return;
      if (autonomousRunningTaskRef.current) return;
      if (isGeneratingRef.current || activeRustRequestRef.current !== null || menuLockedRef.current) return;

      const dueTask = autonomousTasksRef.current.find((t) => t.id === dueTaskId);
      if (dueTask) {
        void autonomousRunnerRef.current(dueTask, "auto");
      }
    }, 1000);

    return () => clearInterval(timer);
  }, []);

  useEffect(() => { autonomousRunnerRef.current = runAutonomousTask; });

  function updateAutonomousTask(taskId: string, patch: Partial<AutonomousTaskDraft>) {
    setAutonomousTasks((prev) => prev.map((task) => (task.id === taskId ? { ...task, ...patch } : task)));
  }

  function appendAutonomousHistory(taskId: string, line: string) {
    const stamped = `${new Date().toLocaleTimeString()} | ${line}`;
    const existing = autonomousRuntimeByIdRef.current[taskId] || createIdleAutonomousRuntime();
    patchAutonomousRuntime(taskId, { history: [...existing.history, stamped].slice(-60) });
  }

  function appendAutonomousTelemetry(taskId: string, entry: AutonomousRunTelemetry) {
    const existing = autonomousRuntimeByIdRef.current[taskId] || createIdleAutonomousRuntime();
    patchAutonomousRuntime(taskId, { telemetry: [...existing.telemetry, entry].slice(-30) });
  }

  function resolveTaskResourceSnapshot(projectId: string | null): { projectName: string; mcpCount: number; sshCount: number; repoCount: number } {
    if (!projectId) {
      return { projectName: "none", mcpCount: 0, sshCount: 0, repoCount: 0 };
    }
    const project = repoStore.projects.find((p) => p.id === projectId && p.enabled);
    if (!project) {
      return { projectName: "none", mcpCount: 0, sshCount: 0, repoCount: 0 };
    }
    const mcpCount = repoStore.mcps.filter((m) => m.enabled && (project.mcpIds || []).includes(m.id)).length;
    const sshCount = repoStore.sshs.filter((s) => s.enabled && (project.sshIds || []).includes(s.id)).length;
    const repoCount = repoStore.repos.filter((r) => r.enabled && (project.repoIds || []).includes(r.id)).length;
    return { projectName: project.name, mcpCount, sshCount, repoCount };
  }

  function getLatestAssistantMessageText(tabId: number): string {
    const tab = tabsRef.current.find((t) => t.id === tabId && t.type === "chat");
    if (!tab || !Array.isArray(tab.messages)) return "";
    for (let i = tab.messages.length - 1; i >= 0; i--) {
      const msg = tab.messages[i];
      if (msg?.role === "llm" && typeof msg.text === "string") {
        return msg.text;
      }
    }
    return "";
  }

  function parseAutonomousCompletionStatus(text: string): { status: "complete" | "blocked" | "incomplete" | "unknown"; reason: string } {
    return parseTaskOutcome(text);
  }

  function toggleAutonomousRunMode(task: AutonomousTaskDraft) {
    if (autonomousRunningTaskRef.current === task.id) return;
    const next = !task.runToCompletion;
    updateAutonomousTask(task.id, {
      runToCompletion: next,
      cognitiveDoc: task.cognitiveDoc.trim() ? task.cognitiveDoc : autonomousCognitiveDocTemplate(next),
    });
    appendAutonomousHistory(task.id, `run mode -> ${next ? "till completion" : "scheduled recurring"}`);
  }

  async function toggleAutonomousPause(taskId: string) {
    const runtime = autonomousRuntimeByIdRef.current[taskId] || createIdleAutonomousRuntime();
    if (runtime.status === "paused" || runtime.status === "error") {
      if (autonomousRunningTaskRef.current === taskId) return;
      const task = autonomousTasksRef.current.find((item) => item.id === taskId);
      if (!task) return;
      const scheduled = buildRuntimeFromTaskDraft(task, runtime);
      patchAutonomousRuntime(taskId, { ...scheduled, status: "waiting", lastError: "",
        nextRunAt: scheduled.scheduleKind === "countdown" ? Date.now() + runtime.remainingMs : scheduled.nextRunAt });
      appendAutonomousHistory(taskId, "resumed");
      if (scheduled.scheduleKind === "none") void autonomousRunnerRef.current(task, "manual");
      return;
    }
    const clock = advanceTaskClock(runtime, Date.now());
    patchAutonomousRuntime(taskId, { ...clock, status: "paused" });
    appendAutonomousHistory(taskId, "paused; cancelling active work");
    if (autonomousRunningTaskRef.current === taskId && activeRustRequestRef.current === runtime.linkedTabId) {
      try { await invoke("cancel_agent_turn", { tabId: runtime.linkedTabId }); }
      catch (error) { patchAutonomousRuntime(taskId, { lastError: `Cancellation could not be confirmed: ${String(error)}` }); }
    }
  }

  function buildAutonomousExecutionPrompt(task: AutonomousTaskDraft, pass: number, maxPasses: number, priorResult: string): string {
    const resource = resolveTaskResourceSnapshot(task.projectId);
    const modeLine = task.runToCompletion
      ? "Execution mode: ongoing work cycle. Make concrete progress toward the acceptance criteria. Resume saved work when relevant and inspect uncertain external state first. Verify completed work; do not call a draft or an untested change perfect. Stop and report real blockers."
      : "Execution mode: scheduled recurring pass. Perform one bounded high-value iteration and preserve continuity for the next wake.";
    const doc = (task.cognitiveDoc || "").trim();
    const docBlock = `${doc ? `\n\nTask notes:\n${doc}` : ""}${task.runToCompletion ? `\n\nAcceptance criteria:\n${task.acceptanceCriteria}` : ""}`;
    const passContext = task.runToCompletion
      ? `\n\nBounded work cycle ${pass}/${maxPasses}. Further cycles can be scheduled if incomplete.`
      : "";
    const priorBlock = priorResult
      ? `\n\nPrevious pass result (condensed):\n${priorResult.slice(0, 1800)}`
      : "";
    const statusContract = "\n\nEnd with one status line in the form AUTONOMOUS_STATUS: INCOMPLETE - remaining work. Use COMPLETE only when all acceptance criteria are met and verified; use BLOCKED for a real blocker. Never print all three alternatives.";
    return `${modeLine}${passContext}\n\nLinked resources:\n- project: ${resource.projectName}\n- MCP bridges: ${resource.mcpCount}\n- SSH bridges: ${resource.sshCount}\n- Repos: ${resource.repoCount}\n\nPrimary task prompt:\n${String(task.prompt || "").trim()}${docBlock}${priorBlock}${statusContract}`;
  }

  function addAutonomousTask() {
    const created = createBlankAutonomousTask();
    created.cognitiveDoc = autonomousCognitiveDocTemplate(false);
    setAutonomousTasks((prev) => [...prev, created]);
  }

  function confirmDeleteAutonomousTask(taskId: string) {
    if (autonomousRunningTaskRef.current === taskId) return;
    setAutonomousTasks((prev) => {
      const next = prev.filter((task) => task.id !== taskId);
      return next.length ? next : [createBlankAutonomousTask()];
    });
    setAutonomousDeleteConfirmId(null);
  }

  function patchAutonomousRuntime(taskId: string, patch: Partial<AutonomousTaskRuntime>) {
    const previous = autonomousRuntimeByIdRef.current;
    const existing = previous[taskId] || createIdleAutonomousRuntime();
    const next = { ...previous, [taskId]: { ...existing, ...patch, updatedAt: Date.now() } };
    autonomousRuntimeByIdRef.current = next;
    setAutonomousRuntimeById(next);
  }

  async function ensureAutonomousTaskTab(taskId: string, preferredProjectId: string | null): Promise<number> {
    const liveTabs = tabsRef.current;
    const runtime = autonomousRuntimeByIdRef.current[taskId];
    const linkedId = Number(runtime?.linkedTabId || 0);
    if (linkedId > 0 && liveTabs.some((t) => t.id === linkedId && t.type === "chat")) {
      return linkedId;
    }

    const chatCount = liveTabs.filter((t) => t.type === "chat").length;
    if (chatCount >= 8) {
      throw new Error("Close a chat tab to give this task its own workspace. Existing chats will not be reused.");
    }

    const utilityIdx = liveTabs.findIndex((tab) => tab.type !== "chat");
    const newId = liveTabs.length ? Math.max(...liveTabs.map((t) => t.id)) + 1 : 1;
    const newTab: Tab = {
      id: newId,
      title: `Auto Task ${taskId.slice(-4)}`,
      type: "chat",
      messages: [],
      promptHistory: [],
    };

    setTabs((prev) => {
      if (utilityIdx === -1) return [...prev, newTab];
      const next = [...prev];
      next.splice(utilityIdx, 0, newTab);
      return next;
    });

    await persistTabProjectAssociation(newId, preferredProjectId);
    patchAutonomousRuntime(taskId, { linkedTabId: newId });

    try {
      await persistSnapshot(newId, {
        title: newTab.title,
        messages: [],
        associatedProjectId: preferredProjectId,
        microSummary: "",
        dialogueBullets: "",
        summary: "",
        artifacts: [],
        promptHistory: [],
        last_updated: Math.floor(Date.now() / 1000),
      });
    } catch {}

    return newId;
  }

  function waitFor(ms: number) {
    return new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  async function waitForGenerationCycle(maxStartMs = 5000, maxRunMs = 300000): Promise<boolean> {
    const startedAt = Date.now();
    while (!isGeneratingRef.current && Date.now() - startedAt < maxStartMs) {
      await waitFor(120);
    }
    if (!isGeneratingRef.current) return false;
    while (isGeneratingRef.current && Date.now() - startedAt < maxRunMs) {
      await waitFor(280);
    }
    return !isGeneratingRef.current;
  }

  async function runAutonomousTask(task: AutonomousTaskDraft, trigger: "auto" | "manual" = "auto") {
    if (autonomousRunningTaskRef.current || activeRustRequestRef.current !== null || isGeneratingRef.current) return;
    const runtimeBefore = autonomousRuntimeByIdRef.current[task.id] || createIdleAutonomousRuntime();
    if (runtimeBefore.status === "paused" && trigger === "auto") {
      return;
    }
    const prompt = String(task.prompt || "").trim();
    if (!prompt) {
      patchAutonomousRuntime(task.id, { status: "error", lastError: "Task prompt is empty." });
      appendAutonomousHistory(task.id, "failed: task prompt is empty");
      return;
    }
    if (task.runToCompletion && !task.acceptanceCriteria.trim()) {
      patchAutonomousRuntime(task.id, { status: "error", lastError: "Add measurable completion criteria before starting ongoing work." });
      return;
    }
    if (!task.runToCompletion && task.intervalUnit !== "custom" && task.intervalValue.trim() && !parseIntervalValueToMs(task.intervalValue, task.intervalUnit)) {
      patchAutonomousRuntime(task.id, { status: "error", lastError: "Use a positive whole number for the interval." });
      return;
    }
    if (!task.runToCompletion && task.intervalUnit === "custom" && parseCustomSchedulePrompt(task.customSchedulePrompt).kind === "none") {
      patchAutonomousRuntime(task.id, { status: "error", lastError: "Enter a valid date/time or a schedule such as every 2 hours." });
      return;
    }
    if (task.networkAllowed && !networkEnabledRef.current) {
      patchAutonomousRuntime(task.id, { status: "error", lastError: "Network access is off in Settings. Enable it before starting this network-enabled task." });
      return;
    }
    if (menuLockedRef.current) {
      patchAutonomousRuntime(task.id, { status: "error", lastError: "App is still initializing. Try again after startup." });
      appendAutonomousHistory(task.id, "failed: app is initializing");
      return;
    }

    const userDraft = String(inputValueRef.current || "");
    if (trigger === "auto" && userDraft.trim()) {
      const runtime = autonomousRuntimeByIdRef.current[task.id] || createIdleAutonomousRuntime();
      if (runtime.scheduleKind === "datetime") {
        patchAutonomousRuntime(task.id, {
          status: "waiting",
          nextRunAt: Math.max(Date.now() + 15000, runtime.nextRunAt || 0),
        });
        appendAutonomousHistory(task.id, "deferred: user draft detected (datetime schedule)");
      } else if (runtime.scheduleKind === "countdown") {
        patchAutonomousRuntime(task.id, {
          status: "waiting",
          remainingMs: Math.max(15000, runtime.remainingMs || 0),
          nextRunAt: Date.now() + Math.max(15000, runtime.remainingMs || 0),
        });
        appendAutonomousHistory(task.id, "deferred: user draft detected (countdown schedule)");
      }
      return;
    }

    autonomousRunningTaskRef.current = task.id;
    const previousNetworkState = networkEnabledRef.current;
    const forceNetworkOff = !useRustEngine && !task.networkAllowed && previousNetworkState;
    const previousActiveTab = activeTabRef.current;
    const previousInput = userDraft;

    patchAutonomousRuntime(task.id, {
      status: "running",
      lastError: "",
      completionPasses: 0,
    });
    appendAutonomousHistory(task.id, `running (${trigger})`);

    try {
      if (forceNetworkOff) {
        setNetworkEnabled(false);
        setNetworkDraftEnabled(false);
      }

      const tabId = await ensureAutonomousTaskTab(task.id, task.projectId ?? null);
      await persistTabProjectAssociation(tabId, task.projectId ?? null);
      patchAutonomousRuntime(task.id, { linkedTabId: tabId });
      if (autonomousRuntimeByIdRef.current[task.id]?.status === "paused") return;

      const maxCompletionPasses = 1;
      let priorResult = runtimeBefore.lastResult;
      let lastAssistantText = "";
      let completionStatus: "complete" | "blocked" | "incomplete" | "unknown" | "error" = "unknown";
      let completionReason = "";
      let passCount = 0;

      for (let pass = 1; pass <= maxCompletionPasses; pass++) {
        const runtimeLive = autonomousRuntimeByIdRef.current[task.id] || createIdleAutonomousRuntime();
        if (runtimeLive.status === "paused") {
          completionStatus = "unknown";
          completionReason = "paused by user";
          break;
        }

        passCount = pass;
        const passStartTs = Date.now();
        const workStartIndex = (workLogByTabRef.current[tabId] || []).length;
        const actionStartIndex = (actionTraceByTabRef.current[tabId] || []).length;

        let backendTask: AgentTaskProgress | null = null;
        if (useRustEngine) {
          backendTask = await sendRustTurn(
            tabId,
            pass === 1 ? buildAutonomousExecutionPrompt(task, pass, maxCompletionPasses, priorResult) : "Continue the saved task from its notes. Inspect any uncertain action before retrying.",
            [], task.projectId ?? null, task.networkAllowed,
          );
        } else {
          setActiveTab(tabId);
          setInput(buildAutonomousExecutionPrompt(task, pass, maxCompletionPasses, priorResult));
          await waitFor(120);
          chatFormRef.current?.requestSubmit();
          await waitFor(90);
        }

        if (trigger === "auto") {
          if (tabsRef.current.some((t) => t.id === previousActiveTab)) {
            setActiveTab(previousActiveTab);
          }
          if (previousInput.trim()) {
            setInput(previousInput);
            queueMicrotask(() => {
              if (inputRef.current) {
                inputRef.current.style.height = "auto";
              }
            });
          }
        }

        const completed = useRustEngine ? backendTask !== null : await waitForGenerationCycle();
        const assistantText = backendTask?.lastMessage || getLatestAssistantMessageText(tabId);
        const parsed = backendTask
          ? backendTask.status === "completed"
            ? task.runToCompletion ? parseTaskOutcome(assistantText) : { status: "complete" as const, reason: "Work cycle completed." }
            : { status: backendTask.status === "paused" ? "incomplete" as const : "blocked" as const, reason: backendTask.lastMessage || backendTask.status }
          : completed ? parseAutonomousCompletionStatus(assistantText)
            : { status: "error" as const, reason: "no generation cycle observed" };
        if (task.runToCompletion && parsed.status === "incomplete" && assistantText.trim() === runtimeBefore.lastResult.trim()) {
          parsed.status = "blocked";
          parsed.reason = "No new progress since the previous cycle. Review the task before resuming.";
        }
        const actionCount = Math.max(0, (actionTraceByTabRef.current[tabId] || []).length - actionStartIndex);
        const workLogCount = Math.max(0, (workLogByTabRef.current[tabId] || []).length - workStartIndex);
        const resource = resolveTaskResourceSnapshot(task.projectId);
        const latencyMs = Math.max(0, Date.now() - passStartTs);

        appendAutonomousTelemetry(task.id, {
          ts: Math.floor(Date.now() / 1000),
          trigger,
          pass,
          status: parsed.status,
          reason: parsed.reason,
          latencyMs,
          tabId,
          projectName: resource.projectName,
          mcpCount: resource.mcpCount,
          sshCount: resource.sshCount,
          actionCount,
          workLogCount,
          assistantChars: assistantText.length,
        });

        appendAutonomousHistory(
          task.id,
          `pass ${pass}/${maxCompletionPasses}: ${parsed.status}${parsed.reason ? ` (${parsed.reason})` : ""} | ${latencyMs}ms | actions ${actionCount}`
        );

        completionStatus = parsed.status;
        completionReason = parsed.reason;
        priorResult = assistantText;
        lastAssistantText = assistantText; // MAC-R1B: keep the latest bubble text for the Task Notes summary.

        if (!task.runToCompletion) {
          break;
        }
        if (parsed.status === "complete" || parsed.status === "blocked" || parsed.status === "error") {
          break;
        }
        if (pass >= maxCompletionPasses) {
          completionStatus = "incomplete";
          completionReason = parsed.reason;
          break;
        }

        await waitFor(900);
        appendAutonomousHistory(task.id, `continuing completion loop -> pass ${pass + 1}`);
      }

      const now = Date.now();
      const runtime = autonomousRuntimeByIdRef.current[task.id] || createIdleAutonomousRuntime();
      const ranCount = Math.max(0, Number(runtime.runCount || 0)) + Math.max(0, passCount);
      const blockerCount = completionStatus === "blocked"
        ? Math.max(0, Number(runtime.blockerCount || 0)) + 1
        : 0;
      const needsAttention = completionStatus === "blocked" || completionStatus === "error" || completionStatus === "unknown";
      const finished = task.runToCompletion && completionStatus === "complete";
      const nextRunAt = finished ? 0 : task.runToCompletion ? now + 15000 : nextRecurringRun(runtime.nextRunAt, runtime.repeatMs, now);
      // MAC-R1B: record a compact bullet summary in Task Notes instead of copying the
      // raw full bubble, so both user and Iris's next pass stay readable.
      const notesEntry = summarizeAutonomousNotesEntry(lastAssistantText);
      patchAutonomousRuntime(task.id, {
        status: runtime.status === "paused" || needsAttention ? "paused" : nextRunAt > 0 ? "waiting" : "idle",
        nextRunAt, remainingMs: Math.max(0, nextRunAt - now),
        scheduleKind: nextRunAt > 0 ? task.runToCompletion ? "countdown" : runtime.scheduleKind : "none",
        lastRunAt: now, runCount: ranCount, completionPasses: passCount, blockerCount,
        completionModeLastStatus: completionStatus, lastResult: priorResult.slice(-6000),
        lastError: runtime.status === "paused" ? runtime.lastError : needsAttention ? completionReason : "",
        ...(notesEntry && task.cognitiveDoc.trim() ? { cognitiveDoc: `${task.cognitiveDoc.trim()}\n${notesEntry}` } : {}),
      });

      if (completionStatus === "error") {
        appendAutonomousHistory(task.id, "error: no generation cycle observed");
      } else if (task.runToCompletion) {
        appendAutonomousHistory(task.id, `completion mode final: ${completionStatus}${completionReason ? ` (${completionReason})` : ""}`);
      } else {
        appendAutonomousHistory(task.id, `completed run #${ranCount}`);
      }
    } catch (e: any) {
      patchAutonomousRuntime(task.id, {
        status: "error",
        lastError: String(e?.message || e || "autonomous task failed"),
      });
      appendAutonomousHistory(task.id, `error: ${String(e?.message || e || "autonomous task failed")}`);
    } finally {
      if (forceNetworkOff) {
        setNetworkEnabled(previousNetworkState);
        setNetworkDraftEnabled(previousNetworkState);
      }
      autonomousRunningTaskRef.current = null;
    }
  }

  function resizeAutonomousPrompt(el: HTMLTextAreaElement | null) {
    if (!el) return;
    el.style.height = "auto";
    const computed = window.getComputedStyle(el);
    const lineHeight = Number.parseFloat(computed.lineHeight || "20") || 20;
    const maxHeight = lineHeight * 7;
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }

  function showRuntimeToast(message: string, ms = 4500) {
    setHwToast(message);

    if (hwToastTimerRef.current) clearTimeout(hwToastTimerRef.current);
    hwToastTimerRef.current = setTimeout(() => setHwToast(null), ms);
  }

  // MAC-W3A / MAC-W3-UI1: LAN discovery for nearby Iris devices with inline status.
  async function scanForLocalIrisPeers() {
    setIsScanningLan(true);
    setLanScanStatus("Scanning LAN...");
    try {
    const timeoutPromise = new Promise((_, reject) => 
      setTimeout(() => reject(new Error("timeout")), 5000)
    );
      const raw = await Promise.race([
        invoke<Array<Record<string, any>>>("discover_local_iris_peers"),
        timeoutPromise
      ]);
      if (Array.isArray(raw) && raw.length > 0) {
        setDiscoveredPeers(
          raw.map((p) => ({
            displayName: String(p.displayName || p.display_name || "Iris Peer"),
            baseUrl: String(p.baseUrl || p.base_url || ""),
            hostIp: String(p.hostIp || p.host_ip || ""),
            port: Number(p.port ?? 0),
            apiVersion: String(p.apiVersion || p.api_version || "unknown")
          }))
        );
        const msg = `Found ${raw.length} nearby Iris device(s).`;
        setLanScanStatus(msg);
        showRuntimeToast(msg);
      } else {
        setDiscoveredPeers([]);
        const msg = "No other Iris devices found on LAN — check mDNS, Local Network privacy, and Private network profile.";
        setLanScanStatus(msg);
        showRuntimeToast("No nearby Iris devices found.");
      }
    } catch (err: any) {
      if (err.message === "timeout") {
        setDiscoveredPeers([]);
        const msg = "LAN scan timed out after 5s — add devices manually by IP:port.";
        setLanScanStatus(msg);
        showRuntimeToast(msg);
      } else {
        setDiscoveredPeers([]);
        const msg = `LAN scan unavailable: ${err instanceof Error ? err.message : String(err)}`;
        setLanScanStatus(msg);
        showRuntimeToast(msg);
      }

    } finally {
      setIsScanningLan(false);
    }
  }

  function maybeNotifyRuntimeTransition(payload: CognitiveRuntimeStatePayload) {
    const goal = String(payload.goalId || "global");
    const phase = String(payload.phase || "");
    if (!phase) return;

    const previous = runtimePhaseTrackerRef.current[goal];
    runtimePhaseTrackerRef.current[goal] = phase;
    if (!previous || previous === phase) return;
    if (runtimeNotificationPrefs.quietMode) return;

    const model = String(payload.activeModel || "").trim();
    const label = phase.replace(/_/g, " ");
    const message = `Runtime ${label}${model ? ` (${model})` : ""}`;

    if ((phase === "planning" || phase === "executing" || phase === "qa" || phase === "paused") && runtimeNotificationPrefs.notifyMilestones) {
      showRuntimeToast(message, 3200);
      return;
    }
    if (phase === "completed" && runtimeNotificationPrefs.notifyCompletion) {
      showRuntimeToast(message, 5200);
      return;
    }
    if (phase === "failed" && runtimeNotificationPrefs.notifyBlockers) {
      showRuntimeToast(`${message}${payload.failureReason ? ` | ${payload.failureReason}` : ""}`, 6500);
      return;
    }
  }

  function activeRuntimeStateForTab(tabId: number): CognitiveRuntimeStatePayload | null {
    const tabState = runtimeStateByTab[tabId];
    const fallbackState = globalRuntimeState;
    const fallbackTabId = fallbackState ? parseRuntimeTabId(fallbackState.goalId) : null;
    if (tabState) return tabState;
    if (fallbackState && (fallbackTabId == null || fallbackTabId === tabId)) {
      return fallbackState;
    }
    return null;
  }

  function resolveCognitiveGoalForEditor(): string {
    const explicit = cognitiveGoalDraft.trim();
    if (explicit) return explicit;
    const runtimeState = activeRuntimeStateForTab(activeTab);
    if (runtimeState?.goalId?.trim()) return runtimeState.goalId.trim();
    return `tab${activeTab}_planning`;
  }

  function parseCognitiveDocMaxChars(): number {
    const parsed = Number(cognitiveDocMaxCharsDraft);
    if (!Number.isFinite(parsed)) return 6000;
    const normalized = Math.floor(parsed);
    return Math.min(20000, Math.max(240, normalized));
  }

  function updateCognitiveVersionPreview(versions: CognitiveDocVersionPayload[], selectedVersion: number | null) {
    if (!versions.length) {
      setCognitiveDocVersionPreview("");
      setCognitiveDocSelectedVersion(null);
      return;
    }
    const resolvedVersion = selectedVersion ?? versions[versions.length - 1].version;
    const found = versions.find((v) => v.version === resolvedVersion) || versions[versions.length - 1];
    setCognitiveDocSelectedVersion(found.version);
    setCognitiveDocVersionPreview(found.content || "");
  }

  async function loadCognitiveDocSliceFromSettings(options?: { force?: boolean; docTypeOverride?: string }) {
    if (cognitiveDocBusy && !options?.force) return;
    const goal = resolveCognitiveGoalForEditor();
    const docType = String(options?.docTypeOverride ?? cognitiveDocTypeDraft).trim();
    const maxChars = parseCognitiveDocMaxChars();
    try {
      setCognitiveDocBusy(true);
      const slice = await invoke<string>("read_cognitive_doc_context_slice", {
        goalId: goal,
        docType: docType ? docType : undefined,
        maxChars,
      });
      setCognitiveDocSlice(String(slice || ""));
      setCognitiveDocStatus(`Loaded context slice (${maxChars} char cap).`);
    } catch (err: any) {
      setCognitiveDocSlice(`Failed to load slice: ${String(err?.message || err || "unknown error")}`);
      setCognitiveDocStatus("Failed to load context slice.");
    } finally {
      setCognitiveDocBusy(false);
    }
  }

  async function refreshCognitiveDocMetadataFromSettings(options?: { force?: boolean }) {
    if (cognitiveDocBusy && !options?.force) return;
    const goal = resolveCognitiveGoalForEditor();
    const docType = cognitiveDocTypeDraft.trim() || "planning_logs";
    try {
      setCognitiveDocBusy(true);
      const [nodes, versions, latest] = await Promise.all([
        invoke<CognitiveDocNodePayload[]>("list_cognitive_doc_nodes", { goalId: goal }),
        invoke<CognitiveDocVersionPayload[]>("list_cognitive_doc_versions", {
          goalId: goal,
          docType,
          limit: 30,
        }),
        invoke<CognitiveDocVersionPayload | null>("get_latest_cognitive_doc_version", {
          goalId: goal,
          docType,
        }),
      ]);
      const normalizedNodes = Array.isArray(nodes) ? nodes : [];
      const normalizedVersions = Array.isArray(versions) ? versions : [];
      setCognitiveDocNodes(normalizedNodes);
      setCognitiveDocVersions(normalizedVersions);
      if (latest && typeof latest === "object") {
        updateCognitiveVersionPreview(normalizedVersions, latest.version);
      } else {
        updateCognitiveVersionPreview(normalizedVersions, cognitiveDocSelectedVersion);
      }
      setCognitiveDocStatus(`Loaded ${normalizedNodes.length} lane(s), ${normalizedVersions.length} version(s) for ${docType}.`);
    } catch (err: any) {
      setCognitiveDocStatus(`Metadata refresh failed: ${String(err?.message || err || "unknown error")}`);
    } finally {
      setCognitiveDocBusy(false);
    }
  }

  function handleCognitiveVersionSelection(nextVersion: number) {
    if (!Number.isFinite(nextVersion)) return;
    const found = cognitiveDocVersions.find((v) => v.version === nextVersion);
    if (!found) return;
    setCognitiveDocSelectedVersion(found.version);
    setCognitiveDocVersionPreview(found.content || "");
  }

  async function appendCognitiveDocNoteFromSettings() {
    if (cognitiveDocBusy) return;
    const goal = resolveCognitiveGoalForEditor();
    const docType = cognitiveDocTypeDraft.trim() || "planning_logs";
    const content = cognitiveDocAppendText.trim();
    if (!content) return;
    try {
      setCognitiveDocBusy(true);
      await invoke("append_cognitive_doc_version", {
        args: {
          goalId: goal,
          docType,
          author: "user",
          content,
          metadata: { source: "controller_editor" },
        },
      });
      setCognitiveDocAppendText("");
      await refreshCognitiveDocMetadataFromSettings({ force: true });
      await loadCognitiveDocSliceFromSettings({ force: true });
      showRuntimeToast("Cognitive document note appended.", 3200);
      setCognitiveDocStatus(`Appended note to ${docType}.`);
    } catch (err: any) {
      showRuntimeToast(`Append failed: ${String(err?.message || err || "unknown")}`, 5000);
      setCognitiveDocStatus("Append failed.");
    } finally {
      setCognitiveDocBusy(false);
    }
  }

  async function resetRuntimeFromSettings() {
    if (runtimeControlBusy) return;
    const approved = window.confirm("Reset runtime state to idle? This clears the active runtime phase state.");
    if (!approved) return;
    const ok = await runRuntimeControl("reset_idle");
    if (ok) {
      showRuntimeToast("Runtime state reset to idle.", 3200);
      setCognitiveDocStatus("Runtime state reset to idle.");
    } else {
      showRuntimeToast("Runtime reset failed. See runtime status for details.", 5000);
      setCognitiveDocStatus("Runtime reset failed.");
    }
  }

  async function clearCognitiveDocHistoryFromSettings(scope: "lane" | "goal") {
    if (cognitiveDocBusy) return;
    const goal = resolveCognitiveGoalForEditor();
    const docType = cognitiveDocTypeDraft.trim() || "planning_logs";
    const question = scope === "lane"
      ? `Clear cognitive doc history for lane '${docType}' under goal '${goal}'?`
      : `Clear ALL cognitive doc lanes for goal '${goal}'?`;
    const approved = window.confirm(question);
    if (!approved) return;
    try {
      setCognitiveDocBusy(true);
      const cleared = await invoke<number>("clear_cognitive_doc_versions", {
        goalId: goal,
        docType: scope === "lane" ? docType : undefined,
      });
      setCognitiveDocSlice("");
      setCognitiveDocVersionPreview("");
      setCognitiveDocStatus(`Cleared ${Number(cleared) || 0} file(s) from ${scope === "lane" ? `lane ${docType}` : `goal ${goal}`}.`);
      showRuntimeToast(`Cognitive doc ${scope === "lane" ? "lane" : "goal"} history cleared.`, 4200);
      await refreshCognitiveDocMetadataFromSettings({ force: true });
    } catch (err: any) {
      const message = String(err?.message || err || "unknown error");
      setCognitiveDocStatus(`Clear failed: ${message}`);
      showRuntimeToast(`Cognitive doc clear failed: ${message}`, 5200);
    } finally {
      setCognitiveDocBusy(false);
    }
  }

  useEffect(() => {
    if (currentTab?.type !== "agent-stats" || !(window as any).__TAURI_INTERNALS__) return;
    void invoke<{ tools: typeof observedProficiencies }>("get_agent_proficiency")
      .then((result) => setObservedProficiencies(result.tools || {}))
      .catch((error) => setRustEngineStatus(String(error)));
  }, [currentTab?.type]);

  // helper: retry listOpenTabs a few times to be resilient to late Tauri injection
  async function tryListOpenTabs(retries = 4) {
    for (let i = 0; i < retries; i++) {
      console.log("[App] Attempt", i + 1, "to load open tabs");
      try {
        const snaps = await listOpenTabs();
        if (Array.isArray(snaps) && snaps.length) return snaps;
      } catch (e) {
        console.warn("listOpenTabs fail", e);
      }
      await new Promise(r => setTimeout(r, 400 * (i + 1))); // 400,800,1200,1600
    }
    return [];
  }

  useEffect(() => {
    (async () => {
      let done = false;
      const startupTimeout = setTimeout(() => {
        if (!done) {
          setStartupStatus({
            active: false,
            step: "Startup taking longer than expected",
            progress: 100,
          });
          setModelStatus("ready"); // failsafe: don't leave user permanently locked
        }
      }, 30000);

      try {
        setStartupStatus({ active: true, step: "Initializing Tauri runtime...", progress: 10 });
        // be more patient for Tauri injection on slow machines
        await waitForTauri(8000);
        setStartupStatus({ active: true, step: "Runtime ready; loading persisted preferences...", progress: 14 });

        try {
          const flags: any = await invoke("get_setup_flags");
          if (typeof flags?.interpretV2Enabled === "boolean") {
            setInterpretV2Enabled(flags.interpretV2Enabled);
          }
          if (typeof flags?.modelProfile === "string") {
            const raw = String(flags.modelProfile);
            if (["Ultra", "High", "MediumHigh", "Medium", "Low", "Minimal", "MacBalanced", "MacPro32", "MacUltra64", "MacLarge13B", "MacQuality14B"].includes(raw)) {
              setLlmProfile(raw as LlmProfile);
            }
          }
          if (typeof flags?.reposEnabled === "boolean") {
            setReposEnabled(flags.reposEnabled);
          }
          if (typeof flags?.mcpEnabled === "boolean") {
            setMcpEnabled(flags.mcpEnabled);
          }
          if (typeof flags?.desktopToolsEnabled === "boolean") {
            setDesktopToolsEnabled(flags.desktopToolsEnabled);
          }
          if (typeof flags?.desktopDashboardEnabled === "boolean") {
            setDesktopDashboardEnabled(flags.desktopDashboardEnabled);
          }
          if (typeof flags?.assistantName === "string" && String(flags.assistantName).trim()) {
            setAssistantName(String(flags.assistantName));
          }
          if (typeof flags?.permissionMode === "string") {
            const mode = String(flags.permissionMode);
            if (mode === "balanced" || mode === "always_ask" || mode === "testing") {
              setPermissionSettings((prev) => ({ ...prev, mode: mode as PermissionMode }));
            }
          }
          if (typeof flags?.alwaysAllowLowRisk === "boolean") {
            setPermissionSettings((prev) => ({ ...prev, alwaysAllowLowRisk: !!flags.alwaysAllowLowRisk }));
          }
          if (typeof flags?.allowIterationWithoutPrompt === "boolean") {
            setPermissionSettings((prev) => ({ ...prev, allowIterationWithoutPrompt: !!flags.allowIterationWithoutPrompt }));
          }
          if (Number.isFinite(flags?.testingConfidenceThreshold)) {
            setPermissionSettings((prev) => ({ ...prev, testingConfidenceThreshold: clampScore(Number(flags.testingConfidenceThreshold)) }));
          }
          if (typeof flags?.localUserPriority === "boolean" || typeof flags?.dndMode === "boolean") {
            setPeerPolicy((prev) => ({
              localUserPriority: typeof flags?.localUserPriority === "boolean" ? flags.localUserPriority : prev.localUserPriority,
              dndMode: typeof flags?.dndMode === "boolean" ? flags.dndMode : prev.dndMode,
            }));
          }
          if (typeof flags?.autoApproveEnabled === "boolean") {
            setPermissionSettings((prev) => ({ ...prev, autoApproveEnabled: !!flags.autoApproveEnabled }));
          }
          if (flags?.autoApproveCategories && typeof flags.autoApproveCategories === "object") {
            setPermissionSettings((prev) => ({ ...prev, autoApproveCategories: { ...DEFAULT_AUTO_APPROVE_STATE.categories, ...flags.autoApproveCategories } }));
          }
          if (Array.isArray(flags?.terminalAutoApprovePrefixes)) {
            const prefixes = flags.terminalAutoApprovePrefixes
              .map((item: any) => String(item ?? "").trim())
              .filter((item: string) => item.length > 0);
            setPermissionSettings((prev) => ({ ...prev, terminalAutoApprovePrefixes: prefixes.length ? prefixes : [...DEFAULT_TERMINAL_AUTO_APPROVE_PREFIXES] }));
          }
          if (typeof flags?.autoRecoverLoopGuard === "boolean") {
            setPermissionSettings((prev) => ({ ...prev, autoRecoverLoopGuard: !!flags.autoRecoverLoopGuard }));
          }
          if (typeof flags?.agentProficienciesJson === "string" && flags.agentProficienciesJson.trim()) {
            try {
              const parsed = JSON.parse(flags.agentProficienciesJson);
              if (Array.isArray(parsed) && parsed.length) {
                const normalized = parsed.map((item: any) => ({
                  id: String(item?.id || makeId("prof")),
                  name: String(item?.name || "Untitled Skill").trim() || "Untitled Skill",
                  score: clampScore(Number(item?.score ?? 50)),
                }));
                setAgentProficiencies(normalized);
              }
            } catch {}
          }
          if (typeof flags?.themeColor === "string" && String(flags.themeColor).trim()) {
            setCustomThemeColor(String(flags.themeColor));
          }
          if (typeof flags?.themePreset === "string") {
            const rawPreset = String(flags.themePreset);
            if (["Black", "Blue", "Pink", "Purple", "Silver", "Grey", "Custom"].includes(rawPreset)) {
              setThemePreset(rawPreset as ThemePreset);
            }
          }
          if (typeof flags?.networkEnabled === "boolean") {
            setNetworkEnabled(flags.networkEnabled);
            setNetworkDraftEnabled(flags.networkEnabled);
          }
          if (typeof flags?.manualDownloadUrl === "string") {
            setManualDownloadUrl(String(flags.manualDownloadUrl));
          }
          if (typeof flags?.releaseNotesUrl === "string") {
            setReleaseNotesUrl(String(flags.releaseNotesUrl));
          }
          if (typeof flags?.updateFeedUrl === "string") {
            setUpdateFeedUrl(String(flags.updateFeedUrl));
          }
          if (typeof flags?.autoUpdatesEnabled === "boolean") {
            setAutoUpdatesEnabled(!!flags.autoUpdatesEnabled);
          }
          if (typeof flags?.universalDatawebEnabled === "boolean") {
            setUniversalDatawebEnabled(flags.universalDatawebEnabled);
          }
          if (typeof flags?.historyTurnLimit === "number") {
            setHistoryTurnLimit(Math.min(100, Math.max(6, Math.round(flags.historyTurnLimit))));
          }
          if (typeof flags?.completionSoundEnabled === "boolean") {
            setCompletionSoundEnabled(flags.completionSoundEnabled);
            completionSoundRef.current = flags.completionSoundEnabled;
          }
          if (typeof flags?.chatFontScale === "number") {
            const scale = Math.min(135, Math.max(85, Math.round(flags.chatFontScale)));
            setChatFontScale(scale);
            chatFontScaleRef.current = scale;
            document.documentElement.style.setProperty("--chat-font-scale", String(normalizeChatFontScale(scale)));
          }
          if (flags?.colorMode === "light") {
            setColorMode("light");
          }
          agentStatsHydratedRef.current = true;
        } catch {
          agentStatsHydratedRef.current = true;
        }

        try {
          setStartupStatus({ active: true, step: "Loading core persona prompt...", progress: 18 });
          const core = await invoke("get_core_persona_prompt") as string;
          setCorePersonaPrompt(String(core || ""));
        } catch {}

        try {
          const user = await invoke("get_user_persona_prompt") as string;
          setUserPersonaPrompt(String(user || ""));
          setUserPersonaSavedPrompt(String(user || ""));
          setUserPersonaDirty(false);
        } catch {}

        try {
          setStartupStatus({ active: true, step: "Loading repositories and projects...", progress: 22 });
          const store = await invoke("get_repo_project_store") as RepoProjectStore;
          if (store && typeof store === "object") {
            setRepoStore({
              repos: Array.isArray((store as any).repos) ? (store as any).repos : [],
                  mcps: Array.isArray((store as any).mcps)
                    ? (store as any).mcps.map((m: any) => ({
                        id: String(m?.id ?? makeId("mcp")),
                        name: String(m?.name ?? "MCP"),
                        target: typeof m?.target === "string"
                          ? m.target
                          : (m?.target == null ? "" : (typeof m.target === "object" ? JSON.stringify(m.target) : String(m.target))),
                        enabled: !!m?.enabled,
                        notes: String(m?.notes ?? ""),
                        connectionType: m?.connectionType === "stdio" ? "stdio" : "url",
                        launchCommand: typeof m?.launchCommand === "string" ? m.launchCommand : undefined,
                        launchArgs: Array.isArray(m?.launchArgs) ? m.launchArgs.map(String) : undefined,
                      }))
                    : [],
                  sshs: Array.isArray((store as any).sshs)
                    ? (store as any).sshs.map((s: any) => ({
                        id: String(s?.id ?? makeId("ssh")),
                        name: String(s?.name ?? "SSH"),
                        host: String(s?.host ?? ""),
                        port: Number(s?.port ?? 22) || 22,
                        username: String(s?.username ?? ""),
                        privateKeyPath: String(s?.privateKeyPath ?? s?.private_key_path ?? ""),
                        knownHostsPath: String(s?.knownHostsPath ?? s?.known_hosts_path ?? ""),
                        remoteRoot: String(s?.remoteRoot ?? s?.remote_root ?? ""),
                        strictHostKeyChecking: s?.strictHostKeyChecking == null ? true : !!s.strictHostKeyChecking,
                        extraArgs: Array.isArray(s?.extraArgs ?? s?.extra_args) ? (s.extraArgs ?? s.extra_args).map(String) : [],
                        enabled: s?.enabled == null ? true : !!s.enabled,
                        notes: String(s?.notes ?? ""),
                      }))
                    : [],
              projects: Array.isArray((store as any).projects)
                ? (store as any).projects.map((p: any) => ({
                    ...p,
                    id: String(p?.id ?? makeId("proj")),
                    name: String(p?.name ?? "Project"),
                    enabled: p?.enabled == null ? true : !!p.enabled,
                    description: String(p?.description ?? ""),
                    manipulationRootPath: String(p?.manipulationRootPath ?? p?.manipulation_root_path ?? ""),
                    datawebEnabled: p?.datawebEnabled == null ? true : !!p.datawebEnabled,
                    godotVersionCached: String(p?.godotVersionCached ?? p?.godot_version_cached ?? ""),
                    lastBridgeSyncAt: Number(p?.lastBridgeSyncAt ?? p?.last_bridge_sync_at ?? 0) || 0,
                    lastFullProjectPullAt: Number(p?.lastFullProjectPullAt ?? p?.last_full_project_pull_at ?? 0) || 0,
                    repoIds: Array.isArray(p?.repoIds) ? p.repoIds.map(String) : [],
                    entryIds: Array.isArray(p?.entryIds) ? p.entryIds.map(String) : [],
                    mcpIds: Array.isArray(p?.mcpIds) ? p.mcpIds.map(String) : [],
                    sshIds: Array.isArray(p?.sshIds) ? p.sshIds.map(String) : [],
                    connectionPriority: Array.isArray(p?.connectionPriority) ? p.connectionPriority.map(String) : [],
                    appendedProjectIds: normalizeAppendedProjectIds(
                      p?.appendedProjectIds ?? p?.appended_project_ids,
                      String(p?.id ?? ""),
                    ),
                    primaryRoleId: String(p?.primaryRoleId ?? p?.primary_role_id ?? "auto"),
                    secondaryRoleIds: Array.isArray(p?.secondaryRoleIds ?? p?.secondary_role_ids) ? (p?.secondaryRoleIds ?? p?.secondary_role_ids).map(String) : [],
                  }))
                : [],
              tools: Array.isArray((store as any).tools)
                ? (store as any).tools.map((t: any) => normalizeToolDef(t))
                : [],
            });
          }
        } catch {}

        // Step 4.3b: Load roles on startup (safe fallback to minimal auto role if offline/mocked)
        try {
          const rolesList = await invoke<RoleDefinition[]>("list_roles");
          setRoles(Array.isArray(rolesList) ? rolesList : []);
        } catch {
          // Safe fallback: minimal auto role for offline/mocked environments
          setRoles([
            {
              id: "auto",
              name: "Auto",
              badge: "🤖",
              isBuiltin: true,
              systemPrompt: "",
              toolPolicy: "standard",
              handoffContract: "",
              optionalModelOverride: null,
            },
          ]);
        }

        try {
          const cfg = await invoke<any>("get_model_config");
          setModelConfig({
            coderEnabled: cfg?.coderEnabled ?? cfg?.coder_enabled ?? true,
            visionEnabled: cfg?.visionEnabled ?? cfg?.vision_enabled ?? true,
            summarizerEnabled: cfg?.summarizerEnabled ?? cfg?.summarizer_enabled ?? true,
            customModels: Array.isArray(cfg?.customModels ?? cfg?.custom_models)
              ? (cfg.customModels ?? cfg.custom_models).map((m: any) => ({
                  id: String(m?.id ?? ""),
                  filename: String(m?.filename ?? ""),
                  nickname: String(m?.nickname ?? ""),
                  enabled: !!m?.enabled,
                  note: String(m?.note ?? ""),
                }))
              : [],
            modelNotes: (cfg?.modelNotes ?? cfg?.model_notes ?? {}) as Record<string, string>,
            statusVerbs: (cfg?.statusVerbs ?? cfg?.status_verbs ?? {}) as Record<string, string>,
            organizerModel: cfg?.organizerModel ?? cfg?.organizer_model,
            coderModel: cfg?.coderModel ?? cfg?.coder_model,
            visionModel: cfg?.visionModel ?? cfg?.vision_model,
            summarizerModel: cfg?.summarizerModel ?? cfg?.summarizer_model,
            unifiedSingleModel: cfg?.unifiedSingleModel ?? cfg?.unified_single_model,
            keepAlive: cfg?.keepAlive ?? cfg?.keep_alive,
            ollamaBaseUrl: cfg?.ollamaBaseUrl ?? cfg?.ollama_base_url,
            modelParams: cfg?.modelParams ?? cfg?.model_params,
            inferenceProvider: cfg?.inferenceProvider ?? cfg?.inference_provider,
          });
        } catch {}

        setModelStatus("checking");
        setStartupStatus({ active: true, step: "Checking local setup...", progress: 25 });
        
        // Run migration on startup (converts legacy TabMemory to Snapshot format)
        try {
          setStartupStatus({ active: true, step: "Upgrading saved memory format...", progress: 35 });
          const migrated = await migrateOpenTabsToSnapshotFormat();
          if (migrated > 0) {
            console.log("[App] Migrated", migrated, "legacy tab files to Snapshot format");
          }
        } catch (e) {
          console.warn("[App] Migration skipped/failed (non-fatal):", e);
        }

        await Promise.all([
          // universal prompts and open tabs (with retries)
          (async () => {
            setStartupStatus({ active: true, step: "Loading chat tabs from disk...", progress: 55 });
            const snaps = await tryListOpenTabs();
            if (!snaps.length) {
              console.warn("No snapshots yet (Tauri late or store empty).");
              setStartupStatus({ active: true, step: "No previous chats found", progress: 80 });
              return;
            }

            // select freshest up to 8, then render in stable tab-id order for predictable UI order
            const capped = snaps
              .slice()
              .sort((a, b) => (b.last_updated ?? 0) - (a.last_updated ?? 0))
              .slice(0, 8);

            console.log("[App] Loaded", capped.length, "snapshots on startup");
            const tabEntriesRaw = capped.map((snap) => {
              const id = typeof snap.tab_id === "number" ? snap.tab_id : (snap as any).tab_id ?? 1;
              const tab: Tab = {
                id,
                title: String(snap.title || `Tab #${id}`),
                type: "chat",
                messages: normalizeMessages(snap.messages),
                promptHistory: Array.isArray((snap as any).promptHistory) ? (snap as any).promptHistory.map(String) : [],
              };
              return { tab, snap };
            });

            // Deduplicate by tab id (keep most recently updated snapshot), then sort by id.
            const byId = new Map<number, { tab: Tab; snap: Snapshot }>();
            for (const entry of tabEntriesRaw) {
              const existing = byId.get(entry.tab.id);
              const curTs = (entry.snap.last_updated ?? 0);
              const prevTs = (existing?.snap.last_updated ?? 0);
              if (!existing || curTs >= prevTs) {
                byId.set(entry.tab.id, entry);
              }
            }
            const tabEntries = Array.from(byId.values()).sort((a, b) => a.tab.id - b.tab.id);

            const newTabs: Tab[] = tabEntries.map((e) => e.tab);
            const snapById = new Map<number, Snapshot>(tabEntries.map((e) => [e.tab.id, e.snap]));
            const initialProjectMap: Record<number, string | null> = {};
            for (const entry of tabEntries) {
              initialProjectMap[entry.tab.id] = (entry.snap as any)?.associatedProjectId ?? null;
            }

            setTabs(newTabs);
            setTabProjectMap(initialProjectMap);
            setActiveTab(newTabs[0].id);
            setStartupStatus({ active: true, step: "Hydrating recent chat messages...", progress: 75 });

            // Hydration fallback: if frontend messages are missing, try a per-tab read snapshot
            for (const tab of newTabs) {
              const snap = snapById.get(tab.id);
              if (!tab.messages || tab.messages.length === 0) {
                try {
                  if (typeof readTabSnapshot === "function") {
                    const full = await readTabSnapshot((snap as any)?.tab_id ?? (snap as any)?.id ?? tab.id);
                    if (full?.messages?.length) {
                      setTabs(prev =>
                        prev.map(t =>
                          t.id === tab.id ? { ...t, messages: normalizeMessages(full.messages) } : t
                        )
                      );
                    }
                  }
                } catch (e) {
                  console.warn("readTabSnapshot failed:", e);
                }
              }
            }

            // No backend TabMemory restoration; snapshots are the single source of truth
            setStartupStatus({ active: true, step: `Loaded ${newTabs.length} tab(s)`, progress: 90 });
            setStartupStatus({ active: true, step: "Preparing UI state and shortcuts...", progress: 96 });
          })()
        ]);

        setModelStatus("ready");
        setStartupStatus({ active: true, step: "Startup complete", progress: 100 });
        setTimeout(() => {
          setStartupStatus((s) => ({ ...s, active: false }));
        }, 900);
      } catch (e) {
        setModelStatus("error");
        setStartupStatus({ active: true, step: "Startup encountered an error", progress: 100 });
        setTimeout(() => {
          setStartupStatus((s) => ({ ...s, active: false }));
        }, 1800);
        console.error("Tauri never became ready or init failed", e);
      } finally {
        done = true;
        clearTimeout(startupTimeout);
      }
    })();
  }, []);

  // Auto-resolve "Checking model..." if it lingers after startup completes (e.g. Apply+Restart race)
  useEffect(() => {
    if (startupStatus.active || modelStatus !== "checking") return;
    const t = setTimeout(() => setModelStatus((s) => s === "checking" ? "ready" : s), 10000);
    return () => clearTimeout(t);
  }, [startupStatus.active, modelStatus]);


  useLayoutEffect(() => {
    followChatRef.current = true;
    lastChatScrollTopRef.current = 0;
    transcriptSelectedRef.current = false;
    setShowJumpToLatest(false);
  }, [activeTab]);

  useLayoutEffect(() => {
    const historyEl = historyRef.current;
    if (!historyEl) return;
    const selection = window.getSelection();
    const selectingChat = selection && !selection.isCollapsed && historyEl.contains(selection.anchorNode);
    if (followChatRef.current && !selectingChat) {
      historyEl.scrollTop = historyEl.scrollHeight;
      lastChatScrollTopRef.current = historyEl.scrollTop;
    }
    setShowJumpToLatest(historyEl.scrollHeight - historyEl.scrollTop - historyEl.clientHeight > 160);
  }, [activeTab, currentTab?.messages, thinking, isGenerating]);

  useEffect(() => {
    const historyEl = historyRef.current;
    const content = transcriptContentRef.current;
    if (!historyEl || !content) return;
    const observer = new ResizeObserver(() => {
      const selection = window.getSelection();
      const selectingChat = selection && !selection.isCollapsed && historyEl.contains(selection.anchorNode);
      if (followChatRef.current && !selectingChat) {
        historyEl.scrollTop = historyEl.scrollHeight;
        lastChatScrollTopRef.current = historyEl.scrollTop;
      }
      setShowJumpToLatest(historyEl.scrollHeight - historyEl.scrollTop - historyEl.clientHeight > 160);
    });
    observer.observe(content);
    observer.observe(historyEl);
    return () => observer.disconnect();
  }, [activeTab, currentTab?.type]);

  useEffect(() => {
    if (!modelConfig.coderEnabled && useCoder) {
      setUseCoder(false);
    }
  }, [modelConfig.coderEnabled, useCoder]);

  useEffect(() => {
    if (tabs.length === 0) return;
    if (!tabs.some(t => t.id === activeTab)) {
      const firstChat = tabs.find(t => t.type === "chat");
      setActiveTab((firstChat ?? tabs[0]).id);
    }
  }, [tabs, activeTab]);

  useEffect(() => {
    const chatIds = new Set(tabs.filter(t => t.type === "chat").map(t => t.id));
    setTabProjectMap((prev) => {
      const next: Record<number, string | null> = {};
      for (const [k, v] of Object.entries(prev)) {
        const id = Number(k);
        if (chatIds.has(id)) {
          next[id] = v;
        }
      }
      for (const id of chatIds) {
        if (!(id in next)) {
          next[id] = null;
        }
      }
      return shallowEqualTabProjectMap(prev, next) ? prev : next;
    });
  }, [tabs]);

  useEffect(() => {
    // Dirty-guard merge: never overwrite an existing draft (dirty or not) from a
    // background store refresh; only seed drafts for newly added projects.
    setProjectDescriptionDrafts((prev) => mergeProjectDescriptionDrafts(prev, repoStore.projects));
    setProjectManipulationRootDrafts((prev) => mergeProjectManipulationRootDrafts(prev, repoStore.projects));
    setProjectDescriptionDirty((prev) => {
      const drafts = mergeProjectDescriptionDrafts(projectDescriptionDraftsRef.current, repoStore.projects);
      const rootDrafts = mergeProjectManipulationRootDrafts(projectManipulationRootDraftsRef.current, repoStore.projects);
      return computeProjectDescriptionDirty(prev, drafts, rootDrafts, repoStore.projects);
    });
    if (!repoAssistantTargetRepoId && repoStore.repos.length > 0) {
      setRepoAssistantTargetRepoId(repoStore.repos[0].id);
    }
  }, [repoStore.projects, repoStore.repos]);

  // Sync mcpDraft from repoStore.mcps whenever the store is updated externally (load / Add MCP / remove).
  // We compare by IDs so that mid-edit changes to the draft fields are not clobbered.
  useEffect(() => {
    setMcpDraft(prev => {
      const prevIds = new Set(prev.map(m => m.id));
      const storeIds = new Set(repoStore.mcps.map(m => m.id));
      // If the set of IDs changed (add/remove), replace whole draft; otherwise don't clobber user edits.
      const idsMatch = prevIds.size === storeIds.size && [...storeIds].every(id => prevIds.has(id));
      return idsMatch ? prev : [...repoStore.mcps];
    });
  }, [repoStore.mcps]);

  useEffect(() => {
    setSshDraft(prev => {
      const prevIds = new Set(prev.map(s => s.id));
      const storeIds = new Set(repoStore.sshs.map(s => s.id));
      const idsMatch = prevIds.size === storeIds.size && [...storeIds].every(id => prevIds.has(id));
      return idsMatch ? prev : [...repoStore.sshs];
    });
  }, [repoStore.sshs]);

  useEffect(() => {
    setToolDraft(prev => {
      const storeTools = Array.isArray(repoStore.tools) ? repoStore.tools : [];
      const prevIds = new Set(prev.map(t => t.id));
      const storeIds = new Set(storeTools.map(t => t.id));
      const idsMatch = prevIds.size === storeIds.size && [...storeIds].every(id => prevIds.has(id));
      return idsMatch ? prev : storeTools.map((t) => normalizeToolDef(t));
    });
  }, [repoStore.tools]);

  useEffect(() => {
    const label = (assistantName || "Iris").trim() || "Iris";
    setRepoAssistantMessages((prev) => {
      if (!prev.length) return prev;
      const next = [...prev];
      if (next[0].role === "assistant") {
        next[0] = {
          ...next[0],
          text: `${label} repo assistant is available. Ask what repos are useful, or paste a Git URL and ask me to install it into a selected repo folder.`,
        };
      }
      return next;
    });
  }, [assistantName]);

  useEffect(() => {
    if (!agentStatsHydratedRef.current) return;
    invoke("set_setup_flags", {
      args: {
        agentProficienciesJson: JSON.stringify(agentProficiencies),
      },
    }).catch((e) => {
      console.warn("Failed to persist agent proficiencies", e);
    });
  }, [agentProficiencies]);

  useEffect(() => {
    try {
      const rawPerm = localStorage.getItem("iris.permission.settings");
      if (rawPerm) {
        const parsed = JSON.parse(rawPerm);
        const next: PermissionSettings = {
          mode: parsed?.mode === "always_ask" || parsed?.mode === "testing" ? parsed.mode : "balanced",
          alwaysAllowLowRisk: parsed?.alwaysAllowLowRisk == null ? true : !!parsed.alwaysAllowLowRisk,
          allowIterationWithoutPrompt: !!parsed?.allowIterationWithoutPrompt,
          testingConfidenceThreshold: clampScore(Number(parsed?.testingConfidenceThreshold ?? 50)),
          autoApproveEnabled: !!parsed?.autoApproveEnabled,
          autoApproveCategories: { ...DEFAULT_AUTO_APPROVE_STATE.categories, ...(parsed?.autoApproveCategories && typeof parsed.autoApproveCategories === "object" ? parsed.autoApproveCategories : {}) },
          terminalAutoApprovePrefixes: Array.isArray(parsed?.terminalAutoApprovePrefixes) && parsed.terminalAutoApprovePrefixes.length
            ? parsed.terminalAutoApprovePrefixes.map((item: any) => String(item ?? "").trim()).filter((item: string) => item.length > 0)
            : [...DEFAULT_TERMINAL_AUTO_APPROVE_PREFIXES],
          autoRecoverLoopGuard: !!parsed?.autoRecoverLoopGuard,
        };
        setPermissionSettings(next);
      }
      const rawStats = localStorage.getItem("iris.agent.proficiencies");
      if (rawStats) {
        const parsed = JSON.parse(rawStats);
        if (Array.isArray(parsed) && parsed.length) {
          setAgentProficiencies(parsed.map((item: any) => ({
            id: String(item?.id || makeId("prof")),
            name: String(item?.name || "Untitled Skill").trim() || "Untitled Skill",
            score: clampScore(Number(item?.score ?? 50)),
          })));
        }
      }
    } catch {}
    agentStatsHydratedRef.current = true;
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("iris.permission.settings", JSON.stringify(permissionSettings));
    } catch {}
  }, [permissionSettings]);

  useEffect(() => {
    try {
      localStorage.setItem("iris.agent.proficiencies", JSON.stringify(agentProficiencies));
    } catch {}
  }, [agentProficiencies]);

  useEffect(() => {
    if (!thinking) return;
    const interval = setInterval(() => {
      setEllipsis((prev) => (prev.length < 3 ? prev + "." : "."));
    }, 500);
    return () => clearInterval(interval);
  }, [thinking]);

  useEffect(() => {
    if (!showChatBridgeControls) {
      setChatBridgePanelOpen(false);
    }
  }, [showChatBridgeControls]);

  useEffect(() => {
    if (!chatBridgePanelOpen) return;
    if (currentTab?.type !== "chat") return;
    if (!activeProjectId) return;
    void refreshBridgeCapabilities(false);
  }, [chatBridgePanelOpen, currentTab?.type, activeProjectId, activeTab]);

  // Sprint 4C-UI: close the Bridge Servers panel when clicking outside it or pressing Escape.
  useEffect(() => {
    if (!chatBridgePanelOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (chatBridgeRef.current && !chatBridgeRef.current.contains(event.target as Node)) {
        setChatBridgePanelOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setChatBridgePanelOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [chatBridgePanelOpen]);

  useEffect(() => {
    setBridgeCapabilitySnapshot(null);
    setBridgeCapabilityByMcpId({});
  }, [activeProjectId]);

  useEffect(() => {
    if (!activeProject || !isProjectBridgeConnected(activeProject)) return;
    void refreshProjectBridgeMetadata(activeProject, { forceFullPull: false, reason: "project_chat_open" });
  }, [activeProjectId, mcpHealthStatus, mcpLaunchStatus, sshConnectStatus]);

  useEffect(() => {
    const tauriInvoke = (window as any).__TAURI__?.core?.invoke ?? (window as any).__TAURI__?.invoke;
    if (!tauriInvoke) return;
    if (currentTab?.type !== "chat") return;

    const currentTabId = activeTab;
    const rootPath = String(activeProject?.manipulationRootPath || "").trim();
    if (!rootPath) return;

    const normalizedRoot = rootPath.replace(/[\\/]+$/, "");
    const logPath = `${normalizedRoot}\\godot.log`;

    const startWatcher = async () => {
      try {
        await invoke("start_godot_log_watcher", { tabId: currentTabId, logPath });
      } catch {
        try {
          await invoke("start_godot_log_watcher", { tabId: currentTabId, logPath });
        } catch {}
      }
    };

    const stopWatcher = async () => {
      try {
        await invoke("stop_godot_log_watcher", { tabId: currentTabId });
      } catch {
        try {
          await invoke("stop_godot_log_watcher", { tabId: currentTabId });
        } catch {}
      }
    };

    void startWatcher();
    return () => {
      void stopWatcher();
    };
  }, [activeTab, currentTab?.type, activeProject?.id, activeProject?.manipulationRootPath]);

  async function subscribeRustTurn(currentTabId: number): Promise<() => void> {
    const tauriInvoke = (window as any).__TAURI__?.core?.invoke ?? (window as any).__TAURI__?.invoke;
    if (!tauriInvoke) {
      return () => {};
    }
    const eventName = `iris_event_${currentTabId}`;
    return listen<IrisEvent>(eventName, (event) => {
      const incoming = event.payload as IrisEvent;
      if (!incoming || typeof incoming !== "object") return;

      switch (incoming.type) {
        case "Status":
          setRustEngineStatus(String(incoming.payload || ""));
          setAgentStatusByTab((previous) => ({ ...previous, [currentTabId]: String(incoming.payload || "") }));
          // PC-V1-DOTS-FIX: clear streaming state on status boundary and cancel stale timer
          isStreamingTextByTabRef.current[currentTabId] = false;
          lastStreamDeltaAtByTabRef.current[currentTabId] = 0;
          clearStreamStaleTimer(currentTabId);
          setIsStreamingTextByTab((prev) => ({ ...prev, [currentTabId]: false }));
          break;
        case "AgentProgress":
          setAgentProgressByTab((previous) => ({ ...previous, [currentTabId]: incoming.payload }));
          break;
        case "Reasoning":
          appendWorkLog(currentTabId, incoming.payload);
          // PC-V1-DOTS-FIX: clear streaming state on reasoning boundary and cancel stale timer
          isStreamingTextByTabRef.current[currentTabId] = false;
          lastStreamDeltaAtByTabRef.current[currentTabId] = 0;
          clearStreamStaleTimer(currentTabId);
          setIsStreamingTextByTab((prev) => ({ ...prev, [currentTabId]: false }));
          break;
        case "Delta":
          rustHadDeltaByTabRef.current[currentTabId] = true;
          // PC-V1-DOTS-FIX: mark this tab as actively streaming text deltas and arm staleness watchdog
          isStreamingTextByTabRef.current[currentTabId] = true;
          lastStreamDeltaAtByTabRef.current[currentTabId] = Date.now();
          armStreamStaleTimer(currentTabId);
          setIsStreamingTextByTab((prev) => ({ ...prev, [currentTabId]: true }));
          queueRustDelta(currentTabId, String(incoming.payload || ""));
          break;
        case "ResetAnswer":
          stopRustDeltaDrain(currentTabId);
          rustDeltaQueueByTabRef.current[currentTabId] = "";
          rustHadDeltaByTabRef.current[currentTabId] = false;
          // PC-V1-DOTS-FIX: clear streaming state on reset boundary and cancel stale timer
          isStreamingTextByTabRef.current[currentTabId] = false;
          lastStreamDeltaAtByTabRef.current[currentTabId] = 0;
          clearStreamStaleTimer(currentTabId);
          setIsStreamingTextByTab((prev) => ({ ...prev, [currentTabId]: false }));
          updateTabMessages(currentTabId, clearProvisionalReply);
          break;
        case "GodotError": {
          const trace = String(incoming.payload || "").trim();
          if (!trace) break;
          setRustEngineStatus("Godot runtime error detected");
          updateTabMessages(currentTabId, (msgs) => [
            ...msgs,
            {
              role: "llm",
              text: `[Godot Runtime Error]\n\n\`\`\`text\n${trace}\n\`\`\``,
              time: Math.floor(Date.now() / 1000),
            },
          ]);
          break;
        }
        case "PermissionRequest":
          void askInlinePermission({
            title: incoming.payload.action,
            message: incoming.payload.target,
            actionKey: incoming.payload.req_id,
            risk: incoming.payload.risk_level === "critical" ? "high" : "medium",
            confidence: 0,
          }).then((approved) => invoke("resolve_permission", {
            payload: { req_id: incoming.payload.req_id, approved },
          })).catch((error) => setRustEngineStatus(String(error)));
          break;
        case "ToolResult":
          setAgentStatusByTab((previous) => ({ ...previous, [currentTabId]: `${incoming.payload.tool_name.replace(/_/g, " ")} · ${incoming.payload.status}` }));
          appendWorkLog(currentTabId, `${incoming.payload.tool_name}: ${incoming.payload.status}`);
          // PC-V1-DOTS-FIX: clear streaming state on tool boundary and cancel stale timer
          isStreamingTextByTabRef.current[currentTabId] = false;
          lastStreamDeltaAtByTabRef.current[currentTabId] = 0;
          clearStreamStaleTimer(currentTabId);
          setIsStreamingTextByTab((prev) => ({ ...prev, [currentTabId]: false }));
          break;
        case "Error":
          console.log("[RustEngine][Error]", incoming.payload);
          rustStreamDoneByTabRef.current[currentTabId] = false;
          rustDeltaQueueByTabRef.current[currentTabId] = "";
          stopRustDeltaDrain(currentTabId);
          rustHadDeltaByTabRef.current[currentTabId] = true;
          // PC-V1-DOTS-FIX: clear streaming state on error and cancel stale timer
          isStreamingTextByTabRef.current[currentTabId] = false;
          lastStreamDeltaAtByTabRef.current[currentTabId] = 0;
          clearStreamStaleTimer(currentTabId);
          setIsStreamingTextByTab((prev) => ({ ...prev, [currentTabId]: false }));
          // MAC-W1B-1: Clear stop fallback timer on error.
          if (stopFallbackTimerRef.current) { clearTimeout(stopFallbackTimerRef.current); stopFallbackTimerRef.current = null; }
          updateTabMessages(currentTabId, (msgs) => [
            ...msgs,
            {
              role: "llm",
              text: `[Rust Engine Error]\n\n${String(incoming.payload || "Unknown backend error")}`,
              time: Math.floor(Date.now() / 1000),
            },
          ]);
          setRustEngineStatus("");
          setIsGenerating(false);
          break;
        case "Done":
          rustStreamDoneByTabRef.current[currentTabId] = true;
          // PC-V1-DOTS-FIX: clear streaming state on done boundary and cancel stale timer
          isStreamingTextByTabRef.current[currentTabId] = false;
          lastStreamDeltaAtByTabRef.current[currentTabId] = 0;
          clearStreamStaleTimer(currentTabId);
          setIsStreamingTextByTab((prev) => ({ ...prev, [currentTabId]: false }));
          // MAC-W1B-1: Clear stop fallback timer on Done.
          if (stopFallbackTimerRef.current) { clearTimeout(stopFallbackTimerRef.current); stopFallbackTimerRef.current = null; }
          const queued = rustDeltaQueueByTabRef.current[currentTabId] || "";
          if (!rustHadDeltaByTabRef.current[currentTabId] && !queued.length) {
            updateTabMessages(currentTabId, (msgs) => [
              ...msgs,
              {
                role: "llm",
                text: "[No model output received]\n\nThe Rust engine completed without returning response text. Please retry.",
                time: Math.floor(Date.now() / 1000),
              },
            ]);
            rustHadDeltaByTabRef.current[currentTabId] = false;
            rustStreamDoneByTabRef.current[currentTabId] = false;
            setIsGenerating(false);
            setRustEngineStatus("");
            break;
          }
          if (queued.length) {
            setRustEngineStatus("Finalizing response...");
            startRustDeltaDrain(currentTabId);
          } else {
            maybeFinalizeRustStream(currentTabId);
          }
          break;
        default:
          break;
      }
    });
  }

  useEffect(() => {
    if (!(window as any).__TAURI_INTERNALS__) return;
    let disposed = false;
    const listeners: (() => void)[] = [];
    const synchronize = async (tabId: number) => {
      const snapshot = await readTabSnapshot(tabId);
      if (!snapshot || disposed) return;
      setTabs((previous) => {
        const existing = previous.some((tab) => tab.id === tabId);
        const restored: Tab = { id: tabId, type: "chat", title: snapshot.title, messages: normalizeMessages(snapshot.messages), promptHistory: snapshot.promptHistory || [] };
        return existing ? previous.map((tab) => tab.id === tabId ? { ...tab, ...restored } : tab) : [...previous.filter((tab) => tab.type === "chat"), restored, ...previous.filter((tab) => tab.type !== "chat")];
      });
      setTabProjectMap((previous) => ({ ...previous, [tabId]: snapshot.associatedProjectId ?? null }));
    };
    void listen<{ tabId: number; jobId: string; input: string; images?: string[] }>("controller-turn-started", async ({ payload }) => {
      if (disposed || activeRustRequestRef.current !== null || isGeneratingRef.current) return;
      activeRustRequestRef.current = payload.tabId;
      try {
        await synchronize(payload.tabId);
        if (disposed) return;
        remoteTurnSubscriptionsRef.current[payload.tabId] = await subscribeRustTurn(payload.tabId);
        rustHadDeltaByTabRef.current[payload.tabId] = false;
        rustDeltaQueueByTabRef.current[payload.tabId] = "";
        rustStreamDoneByTabRef.current[payload.tabId] = false;
        updateTabMessages(payload.tabId, (messages) => updateMessagesAppendUser(messages, payload.input, payload.images));
        setIsGenerating(true);
        isGeneratingRef.current = true;
        setRespondingTab(payload.tabId);
        setAgentStartedAtByTab((previous) => ({ ...previous, [payload.tabId]: Date.now() }));
        await invoke("controller_frontend_ready", { jobId: payload.jobId });
      } catch (error) {
        remoteTurnSubscriptionsRef.current[payload.tabId]?.();
        delete remoteTurnSubscriptionsRef.current[payload.tabId];
        activeRustRequestRef.current = null;
        setIsGenerating(false);
        setRustEngineStatus(String(error));
      }
    }).then((unlisten) => { if (disposed) unlisten(); else listeners.push(unlisten); });
    void listen<{ tabId: number }>("controller-chat-updated", async ({ payload }) => {
      if (disposed) return;
      if (remoteTurnSubscriptionsRef.current[payload.tabId]) {
        remoteTurnSubscriptionsRef.current[payload.tabId]();
        delete remoteTurnSubscriptionsRef.current[payload.tabId];
        stopRustDeltaDrain(payload.tabId);
        rustDeltaQueueByTabRef.current[payload.tabId] = "";
        activeRustRequestRef.current = null;
        isGeneratingRef.current = false;
        setIsGenerating(false);
        setRespondingTab(null);
      }
      await synchronize(payload.tabId);
      const progress = await invoke<AgentTaskProgress | null>("get_agent_task", { tabId: payload.tabId });
      if (progress && !disposed) setAgentProgressByTab((previous) => ({ ...previous, [payload.tabId]: progress }));
    }).then((unlisten) => { if (disposed) unlisten(); else listeners.push(unlisten); });
    return () => { disposed = true; listeners.forEach((unlisten) => unlisten()); Object.values(remoteTurnSubscriptionsRef.current).forEach((unlisten) => unlisten()); remoteTurnSubscriptionsRef.current = {}; };
  }, []);

  useEffect(() => {
    const tauriInvoke = (window as any).__TAURI__?.core?.invoke ?? (window as any).__TAURI__?.invoke;
    if (!tauriInvoke || !useRustEngine) {
      return;
    }

    let unlistenFn: (() => void) | null = null;

    listen<CognitiveRuntimeStatePayload>("cognitive_runtime_state", (event) => {
      const payload = event.payload as CognitiveRuntimeStatePayload;
      if (!payload || typeof payload !== "object") return;

      setGlobalRuntimeState(payload);
      maybeNotifyRuntimeTransition(payload);

      const tabId = parseRuntimeTabId(payload.goalId);
      if (tabId != null) {
        setRuntimeStateByTab((prev) => ({ ...prev, [tabId]: payload }));
      }
    })
      .then((off) => {
        unlistenFn = off;
      })
      .catch((err) => {
        console.warn("Failed to subscribe to cognitive runtime events", err);
      });

    invoke<CognitiveRuntimeStatePayload>("get_cognitive_runtime_state")
      .then((state) => {
        if (!state || typeof state !== "object") return;
        setGlobalRuntimeState(state);
        const tabId = parseRuntimeTabId(state.goalId);
        if (tabId != null) {
          setRuntimeStateByTab((prev) => ({ ...prev, [tabId]: state }));
        }
      })
      .catch(() => {});

    return () => {
      if (unlistenFn) unlistenFn();
    };
  }, [useRustEngine]);

  async function runRuntimeControl(action: "pause" | "resume" | "reset_idle"): Promise<boolean> {
    if (runtimeControlBusy) return false;
    if (useRustEngine && action === "pause" && activeRustRequestRef.current !== null) {
      const tabId = activeRustRequestRef.current;
      try {
        const cancelled = await invoke<boolean>("cancel_agent_turn", { tabId });
        if (!cancelled) {
          // Sprint 4C-3: Rust had NO active run — force-reset so UI never hangs.
          setIsGenerating(false);
          setRespondingTab(null);
          setIrisStatus("idle");
          setThinkingStep("");
          activeRustRequestRef.current = null;
        } else {
          // MAC-W1B-1: cancel returned true — arm failsafe in case UI gets stuck.
          armStopFallbackTimer(tabId);
        }
        return cancelled;
      } catch (error) {
        // Sprint 4C-3: cancel threw — force-reset so UI never hangs.
        setIsGenerating(false);
        setRespondingTab(null);
        setIrisStatus("idle");
        setThinkingStep("");
        activeRustRequestRef.current = null;
        return false;
      }
    }
    if (useRustEngine && action === "resume") {
      if (activeRustRequestRef.current !== null) return false;
      return (await sendRustTurn(activeTab, "Continue the saved task from its notes. Inspect uncertain state before retrying.", [], tabProjectMap[activeTab] ?? null, networkEnabledRef.current, true)) !== null;
    }
    if (useRustEngine && activeRustRequestRef.current !== null) return false;
    try {
      setRuntimeControlBusy(true);
      const next = await invoke<CognitiveRuntimeStatePayload>("transition_cognitive_runtime_state", {
        args: {
          action,
          reason: action === "pause" ? "paused_from_frontend" : undefined,
        },
      });
      if (next && typeof next === "object") {
        setGlobalRuntimeState(next);
        const tabId = parseRuntimeTabId(next.goalId);
        if (tabId != null) {
          setRuntimeStateByTab((prev) => ({ ...prev, [tabId]: next }));
        }
      }
      setRustEngineStatus(`Runtime control applied: ${action}`);
      return true;
    } catch (err: any) {
      setRustEngineStatus(`Runtime control failed: ${String(err?.message || err || action)}`);
      return false;
    } finally {
      setRuntimeControlBusy(false);
    }
  }

  async function readCurrentRuntimeState(): Promise<CognitiveRuntimeStatePayload | null> {
    try {
      const state = await invoke<CognitiveRuntimeStatePayload>("get_cognitive_runtime_state");
      if (!state || typeof state !== "object") return null;
      return state;
    } catch {
      return null;
    }
  }

  async function waitForRuntimeGate(tabId: number, stepLabel: string): Promise<boolean> {
    let sawPause = false;
    while (true) {
      const runtime = await readCurrentRuntimeState();
      if (!runtime) return true;

      const runtimeTabId = parseRuntimeTabId(runtime.goalId);
      const appliesToTab = runtimeTabId == null || runtimeTabId === tabId;
      if (!appliesToTab) return true;

      if (runtime.phase === "paused") {
        if (!sawPause) {
          appendWorkLog(tabId, `Runtime paused before step: ${stepLabel}`);
        }
        sawPause = true;
        setActiveRoutine((prev) => (prev ? { ...prev, status: "paused" } : prev));
        setThinkingProgress(tabId, `Runtime paused. Waiting to resume before ${stepLabel}...`);
        await new Promise((resolve) => setTimeout(resolve, 450));
        continue;
      }

      if (runtime.phase === "idle" || runtime.phase === "completed" || runtime.phase === "failed") {
        appendWorkLog(tabId, `Runtime ended (${runtime.phase}) before step: ${stepLabel}`);
        return false;
      }

      if (sawPause) {
        appendWorkLog(tabId, `Runtime resumed for step: ${stepLabel}`);
        setActiveRoutine((prev) => (prev ? { ...prev, status: "running" } : prev));
      }
      return true;
    }
  }

  // Poll open windows and system stats while Desktop Dashboard is active
  useEffect(() => {
    if (!desktopDashboardEnabled) return;
    const pollWindows = async () => {
      try {
        const ws = await invoke("list_windows") as WindowInfo[];
        setWindowList(Array.isArray(ws) ? ws : []);
      } catch {
        setWindowList([]);
      }
    };
    const pollStats = async () => {
      try {
        const s = await invoke("get_system_stats") as { cpuPercent: number; memUsedMb: number; memTotalMb: number };
        setSystemStats(s);
      } catch { /* ignore */ }
    };
    pollWindows();
    pollStats();
    const wId = setInterval(pollWindows, 5000);
    const sId = setInterval(pollStats, 4000);
    return () => { clearInterval(wId); clearInterval(sId); };
  }, [desktopDashboardEnabled]);

  // MAC-W2C: Auto-focus the composer textarea when a new chat tab is created/opened.
  useEffect(() => {
    if (!pendingComposerFocusRef.current) return;
    const activeTabObj = tabs.find((tab) => tab.id === activeTab);
    if (activeTabObj?.type !== "chat") return;

    pendingComposerFocusRef.current = false;
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [activeTab, currentTab?.type]);

  // Ctrl+T new tab, Ctrl+Shift+T restore last closed tab, Cmd/Ctrl+Alt+T duplicate tab (MAC-6)
  useEffect(() => {
    const handler = async (e: KeyboardEvent) => {
      if (menuLocked) return;
      // MAC-6: Duplicate Tab shortcut — Cmd/Ctrl + Option/Alt + T (only on an active chat tab)
      if (isDuplicateTabShortcut(e)) {
        e.preventDefault();
        const activeChat = tabs.find((tab) => tab.id === activeTab && tab.type === "chat");
        if (!activeChat) return;
        await handleDuplicateTab(activeChat);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.code === "KeyT" || e.key.toLowerCase() === "t")) {
        e.preventDefault();
        const chatTabs = tabs.filter(tab => tab.type === "chat");
        if (chatTabs.length >= 8) return;
        await handleNewTab();
        return;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        const chatTabs = tabs.filter(tab => tab.type === "chat");
        if (chatTabs.length >= 8) return;
        try {
          const snap = await invoke("restore_last_closed_tab") as Snapshot;
          if (snap && Array.isArray(snap.messages) && snap.messages.length) {
            const usedIds = tabs.map(t => t.id);
            let newId = 1;
            while (usedIds.includes(newId)) newId++;
            const labelNumber = nextChatLabelNumber(tabs);
            const newTab: Tab = {
              id: newId,
              title: String(snap.title || `Tab #${labelNumber}`),
              type: "chat",
              messages: normalizeMessages(snap.messages),
              promptHistory: Array.isArray((snap as any).promptHistory) ? (snap as any).promptHistory.map(String) : [],
            };
            setTabs(prev => [...prev, newTab]);
            setTabProjectMap((prev) => ({ ...prev, [newId]: snap.associatedProjectId ?? null }));
            setActiveTab(newId);
            // Persist the restored snapshot under the new tab id
            await persistSnapshot(newId, {
              title: newTab.title,
              messages: snap.messages,
              associatedProjectId: snap.associatedProjectId ?? null,
              microSummary: snap.microSummary,
              dialogueBullets: snap.dialogueBullets,
              summary: snap.summary,
              artifacts: snap.artifacts,
              promptHistory: Array.isArray((snap as any).promptHistory) ? (snap as any).promptHistory.map(String) : [],
              last_updated: Math.floor(Date.now() / 1000)
            });
          }
        } catch {}
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
    // eslint-disable-next-line
  }, [tabs, activeTab, menuLocked]);

  function updateTabMessages(tabId: number, updater: (msgs: Message[]) => Message[]) {
    setTabs(tabs =>
      tabs.map(tab =>
        tab.id === tabId
          ? { ...tab, messages: updater(tab.messages || []) }
          : tab
      )
    );
  }

  function startTabRename(tabId: number) {
    const tab = tabs.find(t => t.id === tabId && t.type === "chat");
    if (!tab) return;
    setEditingTabId(tabId);
    setEditingTabTitle(tab.title);
  }

  async function commitTabRename(tabId: number) {
    const nextTitle = editingTabTitle.trim() || `Tab #${tabId}`;
    setTabs(prev => prev.map(tab => tab.id === tabId ? { ...tab, title: nextTitle } : tab));
    setEditingTabId(null);
    setEditingTabTitle("");
    try {
      await persistTabSnapshotState(tabId, { title: nextTitle });
    } catch (e) {
      console.warn("Failed to persist tab rename", e);
    }
  }

  function cancelTabRename() {
    setEditingTabId(null);
    setEditingTabTitle("");
  }

  function moveWorkspaceTab(dragTabId: number, targetTabId: number) {
    setTabs(prev => reorderTabs(prev, dragTabId, targetTabId));
  }

  function removeImageFromMessage(tabId: number, msgIndex: number, imageIndex: number) {
    updateTabMessages(tabId, (prev) =>
      prev.map((m, i) => {
        if (i !== msgIndex || !Array.isArray((m as any).images)) return m;
        const nextImgs = ((m as any).images as string[]).filter((_, idx) => idx !== imageIndex);
        return { ...m, ...(nextImgs.length ? { images: nextImgs } : {}) };
      })
    );
  }

  const [thinkingModel, setThinkingModel] = useState<string | null>(null);
  const [irisStatus, setIrisStatus] = useState<"idle" | "thinking" | "summarizing" | "responding" | "coding">("idle");
  const [plannerRoutedModels, setPlannerRoutedModels] = useState<string[]>([]);
  const [plannerRouteSummary, setPlannerRouteSummary] = useState<string>("");
  const [plannerSelectedProfile, setPlannerSelectedProfile] = useState<string>("");
  const [plannerProfileReason, setPlannerProfileReason] = useState<string>("");
  const [plannerPhase, setPlannerPhase] = useState<string>("");
  const [plannerResumeHint, setPlannerResumeHint] = useState<string>("");
  const [plannerCheckpointCount, setPlannerCheckpointCount] = useState<number>(0);
  const [respondingTab, setRespondingTab] = useState<number | null>(null);
  const [thinkingStep, setThinkingStep] = useState<string>("");
  const [thinkingSeconds, setThinkingSeconds] = useState<number>(0);

  // MAC-UX-EMISSION-LOG: Per-tab emission state for underline animation lifecycle.
  // Tracks "idle" | "running" | "complete" per tab; complete clears on user interaction.
  const [tabEmissionStates, setTabEmissionStates] = useState<Record<number, TabEmissionState>>({});

  const { stream } = useOllamaStream();
  function appendWorkLog(tabId: number, text: string) {
    const normalized = String(text || "").trim();
    if (!normalized) return;
    const ts = Date.now();
    const existing = Array.isArray(workLogByTabRef.current[tabId]) ? workLogByTabRef.current[tabId] : [];
    if (existing.length > 0 && existing[existing.length - 1].text === normalized) {
      return;
    }
    const next = [...existing, { ts, text: normalized }].slice(-WORK_LOG_RETENTION_CAP);
    workLogByTabRef.current[tabId] = next;
    setWorkLogByTab((prev) => ({ ...prev, [tabId]: next }));
  }

  function setThinkingProgress(tabId: number, step: string) {
    setThinkingStep(step);
    appendWorkLog(tabId, step);
  }

  function clearWorkLog(tabId: number) {
    workLogByTabRef.current[tabId] = [];
    setWorkLogByTab((prev) => ({ ...prev, [tabId]: [] }));
  }

  function clearActionTrace(tabId: number) {
    actionTraceByTabRef.current[tabId] = [];
    setActionTraceByTab((prev) => ({ ...prev, [tabId]: [] }));
  }

  function buildThinkingLogForReply(args: {
    tabId: number;
    plannerPath: string;
    plannerIntent: string;
    plannerStrategy: string;
    routeSummary: string;
    selectedProfile: string;
    profileReason: string;
    plannerPhase: string;
    plannerResumeHint: string;
    checkpointCount: number;
    suggestedGodotVersion: string;
    responseModel: string;
    prompt: string;
    workLogStartIndex: number;
    actionTraceStartIndex: number;
  }): IrisMessageThinkingLog {
    const workLog = (workLogByTabRef.current[args.tabId] || []).slice(args.workLogStartIndex);
    const actionTrace = (actionTraceByTabRef.current[args.tabId] || []).slice(args.actionTraceStartIndex);
    const runtimeState = activeRuntimeStateForTab(args.tabId);
    const elapsedMs = workLog.length >= 2 ? Math.max(0, workLog[workLog.length - 1].ts - workLog[0].ts) : 0;
    return {
      capturedAt: Math.floor(Date.now() / 1000),
      prompt: args.prompt,
      responseModel: args.responseModel,
      elapsedMs,
      plannerPath: args.plannerPath,
      plannerIntent: args.plannerIntent,
      plannerStrategy: args.plannerStrategy,
      routeSummary: args.routeSummary,
      selectedProfile: args.selectedProfile,
      profileReason: args.profileReason,
      plannerPhase: args.plannerPhase,
      plannerResumeHint: args.plannerResumeHint,
      checkpointCount: args.checkpointCount,
      suggestedGodotVersion: args.suggestedGodotVersion,
      runtimePhase: runtimeState?.phase || "idle",
      workLog,
      actionTrace,
    };
  }

  function openMessageThinkingLog(msg: Message, idx: number) {
    const log = msg.thinkingLog && typeof msg.thinkingLog === "object"
      ? (msg.thinkingLog as IrisMessageThinkingLog)
      : null;
    setMessageLogViewer({
      title: `${assistantLabel} reasoning log / response #${idx + 1}`,
      timestamp: formatMessageTimestamp(msg.time) || "(no timestamp)",
      log,
    });
  }

  // Gather every saved reasoning/activity log in the active chat into one clipboard blob so the
  // user can paste the whole chat's agent trace somewhere (e.g. to report an issue).
  async function copyChatActivityLogs() {
    const tab = tabsRef.current.find((t) => t.id === activeTab) || currentTab;
    const msgs = (tab?.messages || []) as Message[];
    const blocks: string[] = [];
    let responseIndex = 0;
    for (const msg of msgs) {
      if (msg.role !== "llm") continue;
      responseIndex += 1;
      const log = msg.thinkingLog && typeof msg.thinkingLog === "object" ? (msg.thinkingLog as IrisMessageThinkingLog) : null;
      if (!log) continue;
      blocks.push([
        `=== ${assistantLabel} reasoning log / response #${responseIndex} — ${formatMessageTimestamp(msg.time) || "(no timestamp)"} ===`,
        `Planner: ${log.plannerPath || "(n/a)"} | ${log.plannerIntent || "(n/a)"} | ${log.plannerStrategy || "(n/a)"}`,
        `Route: ${log.routeSummary || "(n/a)"}`,
        `Runtime: ${log.runtimePhase || "idle"}${log.responseModel ? ` | ${log.responseModel}` : ""}${formatThinkingDuration(log.elapsedMs) ? ` | answered in ${formatThinkingDuration(log.elapsedMs)}` : ""}`,
        "",
        "Reasoning summaries (time | step duration | step):",
        formatWorkLogLines(log.workLog),
        "",
        "Action trace:",
        log.actionTrace?.length ? log.actionTrace.map((e) => `${new Date(e.ts * 1000).toLocaleTimeString()} | ${e.action} | ${e.reason} | ${e.outcome}`).join("\n") : "(empty)",
        "",
        "Prompt snapshot:",
        log.prompt || "(empty)",
      ].join("\n"));
    }
    if (!blocks.length) {
      showRuntimeToast("No activity logs are saved for this chat yet.");
      return;
    }
    const full = `Activity logs — ${tab?.title || `Tab #${activeTab}`} (${blocks.length} entries)\n\n${blocks.join("\n\n\n")}`;
    try {
      await navigator.clipboard.writeText(full);
      showRuntimeToast(`Copied ${blocks.length} activity log${blocks.length === 1 ? "" : "s"} for this chat to the clipboard.`);
    } catch {
      showRuntimeToast("Couldn't access the clipboard to copy the logs.");
    }
  }

  function setRoutineStepStatus(stepId: string, patch: Partial<RoutineStep>) {
    setActiveRoutine(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        steps: prev.steps.map(s => s.id === stepId ? { ...s, ...patch } : s),
      };
    });
  }

  // MAC-UX-EMISSION-LOG: Clear completed emission only for the active tab on user interaction.
  // Background completed tabs stay glowing until visited and interacted with; active tab
  // stays glowing after finishing until the next pointerdown or non-modifier keydown.
  useEffect(() => {
    const handleClear = () => {
      const currentId = activeTab;
      setTabEmissionStates(prev => {
        if (prev[currentId] !== "complete") return prev;
        return { ...prev, [currentId]: clearTabEmission(prev[currentId]) };
      });
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isNonModifierKey(e.key)) {
        handleClear();
      }
    };

    document.addEventListener("pointerdown", handleClear);
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      document.removeEventListener("pointerdown", handleClear);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [activeTab]);

  async function executeRoutinePlan(planRaw: any, userText: string, tabId: number): Promise<{ images: string[]; windowHint: string }> {
    if (!desktopToolsEnabled) {
      const proceed = await askCenteredConfirm({
        title: "Enable Desktop Investigation?",
        message: "This routine needs desktop window visibility and screenshot capture. Enable Desktop Tools now?",
        confirmLabel: "Enable",
        cancelLabel: "Cancel",
      });
      if (!proceed) {
        return { images: [], windowHint: "Desktop tools disabled by user; no screenshot was captured." };
      }
      setDesktopToolsEnabled(true);
      try {
        await invoke("set_setup_flags", { args: { desktopToolsEnabled: true } });
      } catch {}
    }

    const rawSteps = Array.isArray(planRaw?.steps) ? planRaw.steps : [];
    const steps: RoutineStep[] = rawSteps.map((s: any, idx: number) => ({
      id: String(s?.id ?? `routine_step_${idx + 1}`),
      type: String(s?.stepType ?? s?.step_type ?? "llm_reply") as RoutineStepType,
      label: String(s?.label ?? s?.stepType ?? s?.step_type ?? "step"),
      status: "pending",
    }));
    const routine: ActiveRoutine = {
      id: String(planRaw?.id ?? makeId("routine")),
      goal: String(planRaw?.goal ?? userText),
      steps,
      isLongRunning: !!(planRaw?.isLongRunning ?? planRaw?.is_long_running),
      status: "pending_confirm",
    };
    setActiveRoutine(routine);
    setActiveRoutineTabId(tabId);
    appendWorkLog(tabId, `Routine started: ${routine.goal}`);

    if (routine.isLongRunning) {
      const proceed = await askCenteredConfirm({
        title: "Run Long Routine?",
        message: "Iris wants to run a longer routine (screen analysis + code/action steps). Continue?",
        confirmLabel: "Run",
        cancelLabel: "Cancel",
      });
      if (!proceed) {
        setActiveRoutine(prev => prev ? { ...prev, status: "cancelled" } : prev);
        return { images: [], windowHint: "Routine cancelled by user." };
      }
    }

    setActiveRoutine(prev => prev ? { ...prev, status: "running" } : prev);

    let windows: WindowInfo[] = [];
    let windowHint = "";
    try {
      const ws = await invoke("list_windows") as WindowInfo[];
      windows = Array.isArray(ws) ? ws : [];
      setWindowList(windows);
    } catch {
      windows = [];
      setWindowList([]);
    }

    const lower = userText.toLowerCase();
    const tokens = lower.split(/\W+/).filter(t => t.length >= 4);
    const scored = windows.map((w) => {
      const title = (w.title || "").toLowerCase();
      const proc = (w.processName || "").toLowerCase();
      let score = 0;
      if (lower.includes("godot") && (title.includes("godot") || proc.includes("godot"))) score += 8;
      if (proc.includes("godot")) score += 5;
      if (title.includes("visual studio") || title.includes("vscode")) score += lower.includes("code") ? 4 : 1;
      for (const t of tokens) {
        if (title.includes(t)) score += 1;
      }
      return { w, score };
    }).sort((a, b) => b.score - a.score);
    const pick = scored[0]?.w || windows[0];
    const topScore = scored[0]?.score ?? 0;
    const secondScore = scored[1]?.score ?? Number.NEGATIVE_INFINITY;
    const ambiguousWindowTarget = scored.length > 1 && Math.abs(topScore - secondScore) <= 1;
    if (pick) {
      windowHint = ambiguousWindowTarget
        ? `Window targeting is ambiguous between multiple windows. Trying top candidate first: ${pick.title} (${pick.processName}), score ${topScore}.`
        : `Window target selected: ${pick.title} (${pick.processName}), score ${topScore}.`;
    }

    const capturedImages: string[] = [];
    let sawRoutineError = false;
    let runtimeStoppedRoutine = false;

    for (const step of steps) {
      const canProceed = await waitForRuntimeGate(tabId, step.label);
      if (!canProceed) {
        runtimeStoppedRoutine = true;
        setRoutineStepStatus(step.id, { status: "skipped", error: "runtime gated" });
        appendWorkLog(tabId, `Routine halted by runtime lifecycle gate before: ${step.label}`);
        break;
      }

      setRoutineStepStatus(step.id, { status: "running" });
      appendWorkLog(tabId, `Routine step running: ${step.label}`);
      try {
        if (step.type === "screenshot") {
          let base64 = "";
          if (pick?.id) {
            try {
              base64 = await invoke("take_window_screenshot", { windowId: pick.id }) as string;
            } catch {
              base64 = await invoke("take_screenshot") as string;
            }
          } else {
            base64 = await invoke("take_screenshot") as string;
          }
          const dataUrl = `data:image/png;base64,${base64}`;
          capturedImages.push(dataUrl);
          setRoutineStepStatus(step.id, { status: "done", result: "Screenshot captured", imageData: dataUrl });
          appendWorkLog(tabId, `Routine step done: ${step.label}`);
        } else {
          setRoutineStepStatus(step.id, { status: "done" });
          appendWorkLog(tabId, `Routine step done: ${step.label}`);
        }
      } catch (e: any) {
        sawRoutineError = true;
        setRoutineStepStatus(step.id, { status: "error", error: e?.message || String(e) });
        appendWorkLog(tabId, `Routine step error: ${step.label}`);
      }
    }

    setActiveRoutine(prev => prev ? { ...prev, status: runtimeStoppedRoutine ? "cancelled" : (sawRoutineError ? "error" : "done") } : prev);
    appendWorkLog(
      tabId,
      runtimeStoppedRoutine
        ? "Routine stopped by runtime lifecycle state"
        : (sawRoutineError ? "Routine completed with errors" : "Routine completed")
    );
    return { images: capturedImages, windowHint };
  }

  function editAndResendLastUserMessage(editedText: string) {
    const next = editedText.trim();
    if (!next || currentTab?.type !== "chat" || !Array.isArray(currentTab.messages)) return;

    const msgs = currentTab.messages;
    let lastUserIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx < 0) return;

    updateTabMessages(activeTab, () => msgs.slice(0, lastUserIdx));
    setEditingLastUserMsgIdx(null);
    setEditingLastUserMsgDraft("");
    setInput(next);

    queueMicrotask(() => {
      chatFormRef.current?.requestSubmit();
    });
  }

  async function sendRustTurn(
    requestTabId: number,
    inputText: string,
    images: string[],
    projectId: string | null,
    networkAllowed = networkEnabledRef.current,
    resumeTask = false,
  ): Promise<AgentTaskProgress | null> {
    if (activeRustRequestRef.current !== null) throw new Error("An agent task is already running. Stop it before starting another.");
    activeRustRequestRef.current = requestTabId;
    clearWorkLog(requestTabId);
    clearActionTrace(requestTabId);
    // MAC-W1B-1: Clear stop fallback timer when a new turn starts.
    if (stopFallbackTimerRef.current) { clearTimeout(stopFallbackTimerRef.current); stopFallbackTimerRef.current = null; }
    // Step 4.2c-6: Clear dismissed resume tabs when a fresh run starts in this tab.
    setDismissedResumeTabs((prev) => prev.filter((id) => id !== requestTabId));
    setIsGenerating(true);
    setRespondingTab(requestTabId);
    setTabEmissionStates(prev => ({ ...prev, [requestTabId]: "running" }));
    setRustEngineStatus("Preparing local agent...");
    setAgentStatusByTab((previous) => ({ ...previous, [requestTabId]: "Preparing local agent" }));
    setAgentStartedAtByTab((previous) => ({ ...previous, [requestTabId]: Date.now() }));
    setRuntimeNow(Date.now());
    rustHadDeltaByTabRef.current[requestTabId] = false;
    rustStreamDoneByTabRef.current[requestTabId] = false;
    rustDeltaQueueByTabRef.current[requestTabId] = "";
    stopRustDeltaDrain(requestTabId);
    let unlisten: (() => void) | undefined;
    try {
      unlisten = await subscribeRustTurn(requestTabId);
      updateTabMessages(requestTabId, (messages) => updateMessagesAppendUser(messages, inputText || "Attached image", images));
      if (inputText) updateTabPromptHistory(requestTabId, inputText);
      // Step 4.3b: Resolve role override for this tab (fall back to project default)
      const tabOverride = tabRoleOverrides[requestTabId];
      const project = repoStore.projects.find((p) => p.id === projectId);
      const primaryRoleId = tabOverride?.primaryRoleId ?? project?.primaryRoleId ?? "auto";
      const secondaryRoleIds = tabOverride?.secondaryRoleIds ?? project?.secondaryRoleIds ?? [];
      
      const payload: UserTurnPayload = {
        tab_id: requestTabId, input_text: inputText, images,
        associated_project_id: projectId, network_allowed: networkAllowed, resume_task: resumeTask,
        primary_role_id: primaryRoleId,
        secondary_role_ids: secondaryRoleIds,
      };
      await invoke("submit_turn", { payload });
      const pending = rustDeltaQueueByTabRef.current[requestTabId] || "";
      if (pending) {
        stopRustDeltaDrain(requestTabId);
        rustDeltaQueueByTabRef.current[requestTabId] = "";
        appendRustDelta(requestTabId, pending);
      }
      const progress = await invoke<AgentTaskProgress | null>("get_agent_task", { tabId: requestTabId });
      if (progress) setAgentProgressByTab((previous) => ({ ...previous, [requestTabId]: progress }));
      const saved = await readTabSnapshot(requestTabId).catch(() => null);
      const reply = saved ? normalizeMessages(saved.messages).slice().reverse().find((message) => message.role === "llm") : null;
      if (reply?.thinkingLog) updateTabMessages(requestTabId, (messages) => {
        const last = messages.length - 1;
        return messages.map((message, index) => index === last && message.role === "llm" && message.text === reply.text ? { ...message, thinkingLog: reply.thinkingLog } : message);
      });
      return progress;
    } catch (error) {
      const message = String((error as Error)?.message || error);
      setRustEngineStatus(message);
      updateTabMessages(requestTabId, (messages) => [...messages, {
        role: "llm", text: `Agent error: ${message}`, time: Math.floor(Date.now() / 1000),
      }]);
      return null;
    } finally {
      unlisten?.();
      stopRustDeltaDrain(requestTabId);
      activeRustRequestRef.current = null;
      setIsGenerating(false);
      setRespondingTab(null);
      setTabEmissionStates(prev => ({ ...prev, [requestTabId]: "complete" }));
      setInlinePermissionQueue((pending) => {
        pending.forEach((permission) => {
          inlinePermissionResolverRef.current[permission.id]?.(false);
          delete inlinePermissionResolverRef.current[permission.id];
        });
        return [];
      });
    }
  }

  // PC-5: Trigger smart prompt suggestions after a turn completes or when opening an empty chat.
  async function triggerSuggestedPrompts() {
    if (currentTab?.type !== "chat" || isGenerating) return;

    // PC-V1-SUGGEST-UI: capture the originating tab and a generation epoch so a
    // late response can't clobber suggestions if the user switches tabs or
    // starts a new turn while the LLM call is in flight.
    const requestTabId = activeTab;
    const generationEpoch = (suggestionEpochRef.current += 1);
    // PC-V1-COMPANION-WIRE: read the tab through the ref so a stale closure can't
    // compare an outdated `activeTab` snapshot; the ref tracks live tab switches.
    const isStale = () =>
      generationEpoch !== suggestionEpochRef.current || activeTabRef.current !== requestTabId;

    setSuggestedPromptsLoading(true);
    setSuggestedPromptsVisible(true);

    try {
      // Determine project context for the suggestion.
      // Note: Tab type doesn't have associatedProjectId, so we'll use a default project if available.
      let projectRoot: string | undefined;
      let projectName: string | undefined;
      
      // Use the first project as a fallback for now (could be enhanced later).
      if (repoStore.projects.length > 0) {
        const project = repoStore.projects[0];
        projectRoot = project.manipulationRootPath;
        projectName = project.name;
      }
      
      // Check if this is an empty chat (no messages yet).
      const messages = currentTab.messages || [];
      const isEmptyChat = messages.length === 0;
      
      // Get last turn summary if available.
      const lastTurnSummary = messages.length > 0
        ? summarizeExchange(messages.slice(-2) as any)
        : undefined;
      
      const suggestions = await invoke<SuggestedPromptItem[]>("generate_suggested_prompts", {
        tabId: requestTabId,
        projectRoot,
        projectName,
        isEmptyChat,
        lastTurnSummary,
      });

      // PC-V1-SUGGEST-UI: drop stale responses (tab switch / new generation started).
      if (isStale()) return;
      // PC-V1-SUGGEST-UI: only populate + show when items actually came back;
      // empty-chat starter chips remain available via the render-site fallback.
      if (suggestions.length > 0) {
        setSuggestedPrompts(suggestions);
        setSuggestedPromptsVisible(true);
      } else {
        setSuggestedPrompts([]);
        setSuggestedPromptsVisible(false);
      }
    } catch (error) {
      console.error("Failed to generate suggested prompts:", error);
      if (!isStale()) {
        setSuggestedPrompts([]);
        setSuggestedPromptsVisible(false);
      }
    } finally {
      if (!isStale()) setSuggestedPromptsLoading(false);
    }
  }

  // PC-5: Handle selecting a suggested prompt - populate the composer input.
  function handleSuggestedPromptSelect(prompt: string) {
    setInput(prompt);
    // PC-V1-COMPANION-WIRE: invalidate any in-flight suggestion request so a late
    // response can't repopulate chips after the user already acted.
    suggestionEpochRef.current += 1;
    setSuggestedPromptsVisible(false);
    // Focus the input field.
    setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  }

  // PC-5: Handle dismissing suggested prompts.
  function handleSuggestedPromptDismiss() {
    // PC-V1-COMPANION-WIRE: bump the epoch so an in-flight suggestion request
    // becomes stale and can't re-show chips after an explicit dismiss.
    suggestionEpochRef.current += 1;
    setSuggestedPromptsVisible(false);
  }

  async function sendMessage(e: React.FormEvent) {
    e.preventDefault();
    if (menuLocked) {
      return;
    }
    // Hard guard: never begin a new turn while one is already in flight, so the user can't
    // interrupt Iris mid-thought even if the composer briefly shows the send (not stop) state.
    if (isGeneratingRef.current || activeRustRequestRef.current !== null) {
      return;
    }

    if (useRustEngine) {
      if (currentTab?.type !== "chat") return;

      const tauriInvoke = (window as any).__TAURI__?.core?.invoke ?? (window as any).__TAURI__?.invoke;
      if (!tauriInvoke) {
        setRustEngineStatus("Rust engine requires the Tauri desktop runtime (not browser-only mode).");
        return;
      }

      const inputText = input.trim();
      // Step 4.0a-2: cap vision payloads at 1568px longest side before base64
      // encoding so 8 GB VRAM GPUs (RTX 4060) never see an OOM spike.
      let images = pendingImages.map((img) => img.dataUrl);
      if (!inputText && images.length === 0) return;

      const requestTabId = activeTab;
      promptHistoryIndexRef.current = -1;
      promptHistoryDraftRef.current = "";

      setInput("");
      // MAC-UX-CHIPS-DOTS: a fresh user turn preempts any visible starter chips and
      // resets the assistant-text latch so ThinkingDots shows again for this turn.
      isStreamingTextByTabRef.current[requestTabId] = false;
      lastStreamDeltaAtByTabRef.current[requestTabId] = 0;
      clearStreamStaleTimer(requestTabId);
      setIsStreamingTextByTab((prev) => ({ ...prev, [requestTabId]: false }));
      // PC-V1-COMPANION-WIRE: a fresh submit invalidates in-flight suggestion calls.
      suggestionEpochRef.current += 1;
      setSuggestedPromptsVisible(false);
      queueMicrotask(() => { if (inputRef.current) inputRef.current.style.height = "auto"; });
      setPendingImages([]);
      // Downscale any oversized attachments before they hit the vision pipeline.
      try {
        images = await Promise.all(images.map((url) => resizeImageDataUrl(url, VISION_MAX_DIMENSION)));
      } catch (resizeErr) {
        console.warn("Client-side image resize failed; sending originals", resizeErr);
      }
      await sendRustTurn(requestTabId, inputText, images, tabProjectMap[requestTabId] ?? null);
      return;
    }

    // 1) Validate input and tab BEFORE setting any flags
    const text = input.trim();
    const feedbackDelta = detectFeedbackDelta(text);
    if (feedbackDelta && lastTaskTags.length) {
      applyProficiencyDelta(lastTaskTags, feedbackDelta);
    }
    let hasImages = pendingImages.length > 0;
    const inferredEarlyActions = inferConversationalActions(text);
    const hasConversationalActionIntent = !!(
      inferredEarlyActions.fs ||
      inferredEarlyActions.ssh ||
      inferredEarlyActions.desktop ||
      inferredEarlyActions.mcp ||
      inferredEarlyActions.project
    );
    const bridgeOrFsExplicit = /^\/(mcp|fs|ssh|desktop|project)\b/i.test(text);
    const referentialFollowup = isReferentialFollowup(text);
    const quickMode = !hasImages && !bridgeOrFsExplicit && !hasConversationalActionIntent && isSimpleCasualRequest(text) && !referentialFollowup;
    const taskTags = Array.from(new Set([...detectTaskTags(text), ...(hasImages ? ["desktop tools"] : [])]));
    const confidenceForTurn = computeConfidenceForTags(agentProficiencies, taskTags);
    setLastTaskTags(taskTags);
    setLastTaskConfidence(confidenceForTurn);
    if ((!text && !hasImages) || currentTab?.type !== "chat") return;
    if (hasImages && !modelConfig.visionEnabled) {
      alert("Vision model is disabled. Enable Vision in Settings > LLMs to send images.");
      return;
    }

    // Capture the originating tab id so async work always attributes to the original tab
    const requestTabId = activeTab;
    advanceTabTurn(requestTabId);

    // Clear input and show user bubble immediately when send is pressed.
    setInput("");
    // MAC-UX-CHIPS-DOTS: a fresh user turn preempts any visible starter chips and
    // resets the assistant-text latch so ThinkingDots shows again for this turn.
    isStreamingTextByTabRef.current[requestTabId] = false;
    lastStreamDeltaAtByTabRef.current[requestTabId] = 0;
    clearStreamStaleTimer(requestTabId);
    setIsStreamingTextByTab((prev) => ({ ...prev, [requestTabId]: false }));
    // PC-V1-COMPANION-WIRE: a fresh submit invalidates in-flight suggestion calls.
    suggestionEpochRef.current += 1;
    setSuggestedPromptsVisible(false);
    queueMicrotask(() => { if (inputRef.current) { inputRef.current.style.height = "auto"; }});
    const userDisplayText = text || `Attached ${pendingImages.length} image${pendingImages.length === 1 ? "" : "s"}.`;
    const userImageDataUrls = pendingImages.map((img) => img.dataUrl);
    let allImageDataUrls = [...userImageDataUrls];
    
    // Resize images for vision if this is a vision request and resizing is needed
    if (hasImages && allImageDataUrls.length > 0) {
      try {
        // Check GPU availability to determine if we need more aggressive downscaling
        let gpuAvailable = true;
        try {
          const gpuInfo = await invoke("check_gpu_available") as any;
          gpuAvailable = gpuInfo?.available ?? true;
        } catch (e) {
          gpuAvailable = true; // Assume GPU available on error, safer default
        }
        
        // Step 4.0a-2: hard-cap at 1568px first (VRAM safety), then profile-based downscale.
        const cappedUrls = await Promise.all(
          allImageDataUrls.map(url => resizeImageDataUrl(url, VISION_MAX_DIMENSION))
        );
        const resizedUrls = await Promise.all(
          cappedUrls.map(url => resizeImageForVision(url, llmProfile, gpuAvailable))
        );
        allImageDataUrls = resizedUrls;
      } catch (err) {
        console.warn("Image resizing failed, continuing with original images", err);
      }
    }
    
    // Clear pending images after being processed
    setPendingImages([]);
    
    const promptHistoryForTurn = text.trim()
      ? [text.trim(), ...((currentTab?.promptHistory || []).filter((item) => item !== text.trim()))].slice(0, 60)
      : (currentTab?.promptHistory || []);
    // Use resized images for display, not original images
    updateTabMessages(requestTabId, msgs => updateMessagesAppendUser(msgs, userDisplayText, allImageDataUrls));
    if (text.trim()) {
      updateTabPromptHistory(requestTabId, text);
    }
    promptHistoryIndexRef.current = -1;
    promptHistoryDraftRef.current = "";

    const flowAdjustmentNote = applyFlowAdjustmentFeedback(requestTabId, text);
    const recentActionTrace = actionTraceByTab[requestTabId] || [];
    if (isActionWhyQuestion(text) && recentActionTrace.length) {
      const lines = recentActionTrace.slice(-6).map((a) => {
        const when = new Date(a.ts * 1000).toLocaleTimeString();
        return `- ${when}: ${a.action} | reason: ${a.reason} | args: ${a.argsSummary} | outcome: ${a.outcome}`;
      }).join("\n");
      const replyText = [
        "Here is why I took those steps:",
        lines,
        "I choose actions based on your request context, project links, and available bridge/tool state. If you want a different flow, tell me the preference and I will adapt immediately.",
      ].join("\n");
      updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, replyText));
      try {
        await persistDirectReply({
          requestTabId,
          tabs,
          userDisplayText,
          replyText,
          associatedProjectId: tabProjectMap[requestTabId] ?? null,
          promptHistory: promptHistoryForTurn,
        });
      } catch {}
      return;
    }

    const mentionsVersionMismatch = /(version mismatch|outdated|stale repo|repo.*outdated|gdscript.*outdated|godot.*outdated)/i.test(text);
    if (mentionsVersionMismatch && repoStore.repos.length && networkEnabled) {
      const targetRepo = repoStore.repos.find((r) => r.id === repoAssistantTargetRepoId) || repoStore.repos[0];
      const confidence = computeConfidenceForTags(agentProficiencies, ["network lookup", "project memory"]);
      const approved = await askInlinePermission({
        title: "Check repo freshness?",
        message: `It seems the current repo may be outdated on GitHub. Would you like ${assistantLabel} to check and refresh indexing for ${targetRepo.name}?`,
        actionKey: "organizer.repo.check_update",
        risk: "medium",
        confidence,
      });
      if (approved) {
        const report = await inspectRepoUpdateSignal(targetRepo);
        updateTabMessages(requestTabId, (msgs) => insertLLMBubble(msgs, report));
        try {
          const updateResult = await invoke("update_repo_from_remote", { repoPath: targetRepo.path }) as string;
          await handleRefreshRepo(targetRepo.id);
          updateTabMessages(requestTabId, (msgs) => patchLastLLMBubble(msgs, `\n\n${updateResult}\nLocal indexing refreshed for ${targetRepo.name}.`));
        } catch (updateErr: any) {
          await handleRefreshRepo(targetRepo.id);
          const reason = String(updateErr?.message || updateErr || "unknown error");
          updateTabMessages(requestTabId, (msgs) => patchLastLLMBubble(msgs, `\n\nRemote update was not applied (${reason}). I refreshed local indexing for ${targetRepo.name} instead.`));
        }
      } else {
        updateTabMessages(requestTabId, (msgs) => insertLLMBubble(msgs, `Understood. I will skip repo update checks for now.`));
      }
    }

    // Interpret/routing is owned by backend planner.
    let compiled: {
      microSummary: string,
      dialogueBullets: string,
      recentTranscript: string,
      recentArtifacts: Artifact[]
    } = {
      microSummary: "",
      dialogueBullets: "",
      recentTranscript: "",
      recentArtifacts: []
    };

    let preloadedSnapshot: Snapshot | null = null;
    clearWorkLog(requestTabId);
    const turnWorkLogStartIndex = 0;
    const turnActionTraceStartIndex = (actionTraceByTabRef.current[requestTabId] || []).length;
    setThinkingProgress(requestTabId, "Loading tab memory...");
    try {
      preloadedSnapshot = await readTabSnapshot(requestTabId);
    } catch {}

    const hasTabProjectForPlanner = Object.prototype.hasOwnProperty.call(tabProjectMap, requestTabId);
    const selectedProjectIdForPlanner = hasTabProjectForPlanner
      ? (tabProjectMap[requestTabId] ?? null)
      : ((preloadedSnapshot as any)?.associatedProjectId ?? null);
    const selectedProjectForPlanner = repoStore.projects.find((p) => p.id === selectedProjectIdForPlanner && p.enabled) || null;
    const linkedReposForPlanner = selectedProjectForPlanner
      ? repoStore.repos.filter((r) => selectedProjectForPlanner.repoIds.includes(r.id) && r.enabled)
      : [];
    const selectedEntriesForPlanner = selectedProjectForPlanner
      ? linkedReposForPlanner.flatMap((r) =>
          r.entries.filter((entry) => (selectedProjectForPlanner.entryIds.length
            ? selectedProjectForPlanner.entryIds.includes(entry.id)
            : r.selectedEntryIds.includes(entry.id)))
        )
      : [];
    const linkedSshForPlanner = selectedProjectForPlanner
      ? repoStore.sshs.filter((s) => selectedProjectForPlanner.sshIds?.includes(s.id) && s.enabled)
      : [];
    const plannerTranscriptTail = buildTranscriptTailFromSnapshot(preloadedSnapshot, 16);
    const plannerNeedsLongTermMemory = shouldUseLongTermDataweb(text, plannerTranscriptTail);
    const projectContextForPlanner = selectedProjectForPlanner
      ? [
          `Active project: ${selectedProjectForPlanner.name}`,
          `Description: ${selectedProjectForPlanner.description || "(none)"}`,
          `Godot version (cached): ${selectedProjectForPlanner.godotVersionCached || "unknown"}`,
          `Manipulation root: ${selectedProjectForPlanner.manipulationRootPath || "(none)"}`,
          `Linked repos: ${linkedReposForPlanner.map((r) => r.name).join(", ") || "(none)"}`,
          `Linked SSH: ${linkedSshForPlanner.map((s) => `${s.name} (${s.username ? `${s.username}@` : ""}${s.host}:${s.port || 22})`).join(", ") || "(none)"}`,
          `Selected references (${selectedEntriesForPlanner.length}): ${selectedEntriesForPlanner.slice(0, 20).map((e) => e.path).join(", ") || "(none)"}`,
        ].join("\n")
      : "";
    let projectDatawebForPlanner = "";
    let universalDatawebForPlanner = "";
    if (!quickMode && plannerNeedsLongTermMemory && selectedProjectForPlanner?.datawebEnabled) {
      try {
        projectDatawebForPlanner = await withTimeout(
          invoke("read_project_dataweb", { projectId: selectedProjectForPlanner.id }) as Promise<string>,
          1200,
          "read_project_dataweb(planner)"
        );
      } catch {}
    }
    if (!quickMode && plannerNeedsLongTermMemory && universalDatawebEnabled) {
      try {
        universalDatawebForPlanner = await withTimeout(
          invoke("read_universal_dataweb") as Promise<string>,
          1200,
          "read_universal_dataweb(planner)"
        );
      } catch {}
    }

    let plannerV2: any = null;
    let windowHint = "";
    let plannerPrompt = "";
    let plannerResolverUsed: ResolverKind = "none";
    let plannerPath: "v2" | "legacy" = "legacy";
    let plannerSuggestedGodotVersion = "unspecified";
    const runtimeCaps = profileCapabilities(llmProfile);

    let coderish = useCoder;
    // Select vision model based on profile: use Moondream2 for low/minimal, iris-vision for others
    const visionModel = (llmProfile === "Low" || llmProfile === "Minimal") ? "moondream2:latest" : "iris-vision:latest";
    let primaryModel = hasImages ? visionModel : (coderish ? "iris-coder:latest" : "iris-organizer:latest");

    if (interpretV2Enabled && !quickMode) {
      setThinkingProgress(requestTabId, "Interpreting request...");
      try {
        const tb = livePlannerTokenBudget;
        const enabledCustom = modelConfig.customModels.filter((m) => m.enabled);
        const enabledCustomModels = enabledCustom.map((m) => m.filename.replace(/\.txt$/i, ""));
        const dispatchNote = [
          `Coder: ${modelConfig.coderEnabled ? "ENABLED" : "DISABLED"}`,
          `Vision: ${modelConfig.visionEnabled ? "ENABLED" : "DISABLED"}`,
          `Summarizer: ${modelConfig.summarizerEnabled ? "ENABLED" : "DISABLED"}`,
          `Custom models enabled: ${enabledCustom.length}`,
          ...enabledCustom.map((m) => `- ${m.nickname || m.filename}: ${m.note || "(no note)"}`),
          ...Object.entries(modelConfig.modelNotes || {}).map(([filename, note]) => `- ${filename}: ${note || "(no note)"}`),
        ].join("\n");
        const attempts: any[] = [
          { tabId: requestTabId, userText: text, tokenBudget: tb, useCoder, coderEnabled: modelConfig.coderEnabled, visionEnabled: modelConfig.visionEnabled, summarizerEnabled: modelConfig.summarizerEnabled, customEnabledModels: enabledCustomModels, organizerDispatchNote: dispatchNote },
          {
            tabId: requestTabId,
            userText: text,
            tokenBudget: tb,
            useCoder,
            coderEnabled: modelConfig.coderEnabled,
            visionEnabled: modelConfig.visionEnabled,
            summarizerEnabled: modelConfig.summarizerEnabled,
            customEnabledModels: enabledCustomModels,
            organizerDispatchNote: dispatchNote,
            assistantName: assistantLabel,
            modelProfile: llmProfile,
            networkEnabled,
            reposEnabled: reposContextActive,
            mcpEnabled: mcpContextActive,
            desktopToolsEnabled: desktopToolsEnabled,
            selectedProjectName: selectedProjectForPlanner?.name || "",
            projectContext: projectContextForPlanner,
            projectDataweb: projectDatawebForPlanner.slice(-3000),
            universalDataweb: universalDatawebForPlanner.slice(-3000),
          },
          {
            tab_id: requestTabId,
            user_text: text,
            token_budget: tb,
            use_coder: useCoder,
            coder_enabled: modelConfig.coderEnabled,
            vision_enabled: modelConfig.visionEnabled,
            summarizer_enabled: modelConfig.summarizerEnabled,
            custom_enabled_models: enabledCustomModels,
            organizer_dispatch_note: dispatchNote,
            assistant_name: assistantLabel,
            model_profile: llmProfile,
            network_enabled: networkEnabled,
            repos_enabled: reposContextActive,
            mcp_enabled: mcpContextActive,
            desktop_tools_enabled: desktopToolsEnabled,
            selected_project_name: selectedProjectForPlanner?.name || "",
            project_context: projectContextForPlanner,
            project_dataweb: projectDatawebForPlanner.slice(-3000),
            universal_dataweb: universalDatawebForPlanner.slice(-3000),
          },
          {
            args: {
              tabId: requestTabId,
              userText: text,
              tokenBudget: tb,
              useCoder,
              coderEnabled: modelConfig.coderEnabled,
              visionEnabled: modelConfig.visionEnabled,
              summarizerEnabled: modelConfig.summarizerEnabled,
              customEnabledModels: enabledCustomModels,
              organizerDispatchNote: dispatchNote,
              assistantName: assistantLabel,
              modelProfile: llmProfile,
              networkEnabled,
              reposEnabled: reposContextActive,
              mcpEnabled: mcpContextActive,
              desktopToolsEnabled: desktopToolsEnabled,
              selectedProjectName: selectedProjectForPlanner?.name || "",
              projectContext: projectContextForPlanner,
              projectDataweb: projectDatawebForPlanner.slice(-3000),
              universalDataweb: universalDatawebForPlanner.slice(-3000),
            }
          },
          {
            args: {
              tab_id: requestTabId,
              user_text: text,
              token_budget: tb,
              use_coder: useCoder,
              coder_enabled: modelConfig.coderEnabled,
              vision_enabled: modelConfig.visionEnabled,
              summarizer_enabled: modelConfig.summarizerEnabled,
              custom_enabled_models: enabledCustomModels,
              organizer_dispatch_note: dispatchNote,
              assistant_name: assistantLabel,
              model_profile: llmProfile,
              network_enabled: networkEnabled,
              repos_enabled: reposContextActive,
              mcp_enabled: mcpContextActive,
              desktop_tools_enabled: desktopToolsEnabled,
              selected_project_name: selectedProjectForPlanner?.name || "",
              project_context: projectContextForPlanner,
              project_dataweb: projectDatawebForPlanner.slice(-3000),
              universal_dataweb: universalDatawebForPlanner.slice(-3000),
            }
          },
        ];
        for (const payload of attempts) {
          try {
            const plan = await invoke("interpret_turn_v2", payload) as any;
            if (plan && typeof plan === "object") {
              plannerV2 = plan;
              break;
            }
          } catch {}
        }
        if (plannerV2) {
          plannerPath = "v2";
          coderish = !!(plannerV2.shouldUseCoder ?? coderish);
          primaryModel = hasImages
            ? ((llmProfile === "Low" || llmProfile === "Minimal") ? "moondream2:latest" : "iris-vision:latest")
            : String(plannerV2.model || (coderish ? "iris-coder:latest" : "iris-organizer:latest"));
          plannerPrompt = String(plannerV2.prompt || "");
          plannerResolverUsed = (plannerV2.resolverUsed as ResolverKind) || "none";
          plannerSuggestedGodotVersion = String(plannerV2.suggestedGodotVersion || plannerV2.suggested_godot_version || "unspecified");
          setPlannerRoutedModels(Array.isArray(plannerV2.routedModels ?? plannerV2.routed_models) ? (plannerV2.routedModels ?? plannerV2.routed_models) : []);
          setPlannerRouteSummary(String(plannerV2.routeSummary ?? plannerV2.route_summary ?? ""));
          setPlannerSelectedProfile(String(plannerV2.selectedThinkingProfile ?? plannerV2.selected_thinking_profile ?? ""));
          setPlannerProfileReason(String(plannerV2.profileSelectionReason ?? plannerV2.profile_selection_reason ?? ""));
          setPlannerPhase(String(plannerV2.plannerPhase ?? plannerV2.planner_phase ?? ""));
          setPlannerResumeHint(String(plannerV2.plannerResumeHint ?? plannerV2.planner_resume_hint ?? ""));
          const phaseCheckpoints = plannerV2.plannerPhaseCheckpoints ?? plannerV2.planner_phase_checkpoints;
          setPlannerCheckpointCount(Array.isArray(phaseCheckpoints) ? phaseCheckpoints.length : 0);
          const cc = plannerV2.compiledContext || {};
          compiled = {
            microSummary: cc.microSummary ?? cc.micro_summary ?? compiled.microSummary,
            dialogueBullets: cc.dialogueBullets ?? cc.dialogue_bullets ?? compiled.dialogueBullets,
            recentTranscript: cc.recentTranscript ?? cc.recent_transcript ?? compiled.recentTranscript,
            recentArtifacts: cc.recentArtifacts ?? cc.recent_artifacts ?? compiled.recentArtifacts,
          };

          // Optional routine execution path: screen capture + vision/coder staging.
          // Skip routine if user already attached images (don't re-screenshot for attached image inspection).
          const routinePlan = (hasImages ? null : (plannerV2.routinePlan ?? plannerV2.routine_plan));
          if (routinePlan && typeof routinePlan === "object") {
            const routineRes = await executeRoutinePlan(routinePlan, text, requestTabId);
            if (Array.isArray(routineRes.images) && routineRes.images.length) {
              allImageDataUrls = [...allImageDataUrls, ...routineRes.images];
              hasImages = allImageDataUrls.length > 0;
              primaryModel = (llmProfile === "Low" || llmProfile === "Minimal") ? "moondream2:latest" : "iris-vision:latest";
            }
            windowHint = routineRes.windowHint || "";
          }
        }
      } catch (e) {
        console.warn("interpret_turn_v2 failed; using minimal fallback prompt", e);
      }
    }

    // Show immediate feedback while we run model/server preflight.
    setModelStatus("ready");
    setThinking(true);
    setThinkingSeconds(0);
    setRespondingTab(activeTab);
    setIrisStatus("thinking");
    setIsGenerating(true);
    setThinkingProgress(requestTabId, "Waking local runtime...");

    const weatherRequest = !hasImages && !bridgeOrFsExplicit
      ? parseWeatherRequest(text)
      : null;
    const uvRequest = !hasImages && !bridgeOrFsExplicit
      ? parseUvIndexRequest(text)
      : null;
    const bridgeResyncRequest = !hasImages && !bridgeOrFsExplicit
      ? isBridgeResyncRequest(text)
      : false;

    if (bridgeResyncRequest && selectedProjectForPlanner) {
      const finishBridgeResyncPath = async (replyText: string) => {
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, replyText));
        try {
          await persistDirectReply({
            requestTabId,
            tabs,
            userDisplayText,
            replyText,
            associatedProjectId: selectedProjectForPlanner.id,
            promptHistory: promptHistoryForTurn,
          });
        } catch {}
        setThinking(false);
        setThinkingModel(null);
        setIsGenerating(false);
        setIrisStatus("idle");
        setThinkingStep("");
        setRespondingTab(null);
        abortController.current = null;
      };

      if (!isProjectBridgeConnected(selectedProjectForPlanner)) {
        await finishBridgeResyncPath("I can refresh project metadata, but the linked bridge is not connected. Open Bridge Servers and launch/check your project bridge first.");
        return;
      }
      try {
        setThinkingProgress(requestTabId, "Refreshing project snapshot from bridge...");
        await refreshProjectBridgeMetadata(selectedProjectForPlanner, { forceFullPull: true, reason: "user_requested_resync" });
        const version = selectedProjectForPlanner.godotVersionCached || "unknown";
        await finishBridgeResyncPath(`Bridge resync complete for ${selectedProjectForPlanner.name}. Cached Godot version: ${version}.`);
        return;
      } catch (e: any) {
        await finishBridgeResyncPath(`I could not refresh bridge metadata right now: ${String(e?.message || e || "unknown error")}`);
        return;
      }
    }

    if (uvRequest) {
      const finishUvPath = async (replyText: string) => {
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, replyText));
        try {
          setThinkingProgress(requestTabId, "Saving memory...");
          await persistDirectReply({
            requestTabId,
            tabs,
            userDisplayText,
            replyText,
            associatedProjectId: null,
            promptHistory: promptHistoryForTurn,
          });
        } catch (e) {
          console.warn("[uv-fast-path] snapshot save failed (non-fatal):", e);
        }
        setThinking(false);
        setThinkingModel(null);
        setIsGenerating(false);
        setIrisStatus("idle");
        setThinkingStep("");
        setRespondingTab(null);
        abortController.current = null;
      };

      if (!networkEnabled) {
        await finishUvPath("Network access is currently disabled, so I can't fetch a live UV index. Enable Network in Settings and ask again.");
        return;
      }

      const rememberedLocation = extractLastWeatherLocation(currentTab?.messages || []);
      const location = uvRequest.location || rememberedLocation;
      if (!location) {
        await finishUvPath("I can fetch that, but I need a location. Try: What's the UV index in Durham, NC?");
        return;
      }

      try {
        setThinkingProgress(requestTabId, "Finding UV index...");

        // Attempt 1: weather lookup payload fields
        const weather = await withTimeout(
          invoke("weather_lookup", { location, dayOffset: 0 }) as Promise<any>,
          7000,
          "weather_lookup_uv"
        );
        const uvFromWeather = extractUvFromWeatherPayload(weather);
        if (uvFromWeather !== null) {
          await finishUvPath(`The current UV index for ${location} is ${uvFromWeather}. Source: ${String(weather?.sourceUrl || "weather_lookup")}`);
          return;
        }

        // Attempt 2+: keep searching network sources for UV index
        const uvQueries = [
          `current UV index in ${location}`,
          `UV index ${location} today`,
          `${location} UV forecast`
        ];
        for (const q of uvQueries) {
          setThinkingProgress(requestTabId, `Searching UV sources (${q})...`);
          const net = await withTimeout(
            invoke("network_search", {
              query: q,
              projectContext: "",
            }) as Promise<any>,
            8000,
            "network_search_uv"
          );
          const hits = Array.isArray(net?.hits) ? (net.hits as NetworkHit[]) : [];
          const parsed = extractUvFromNetworkHits(hits);
          if (parsed.value !== null) {
            await finishUvPath(`The current UV index for ${location} is ${parsed.value}. Source: ${parsed.sourceUrl || "network sources"}`);
            return;
          }
        }

        await finishUvPath(`I searched multiple live sources for ${location} but still couldn't find a reliable UV index. Try asking for a nearby city or ZIP code.`);
        return;
      } catch (e) {
        console.warn("uv lookup failed", e);
        await finishUvPath(`I couldn't retrieve the live UV index right now: ${String((e as any)?.message || e || "unknown error")}`);
        return;
      }
    }

    if (weatherRequest) {
      const finishWeatherPath = async (replyText: string) => {
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, replyText));
        try {
          setThinkingProgress(requestTabId, "Saving memory...");
          await persistDirectReply({
            requestTabId,
            tabs,
            userDisplayText,
            replyText,
            associatedProjectId: null,
            promptHistory: promptHistoryForTurn,
          });
        } catch (e) {
          console.warn("[weather-fast-path] snapshot save failed (non-fatal):", e);
        }
        setThinking(false);
        setThinkingModel(null);
        setIsGenerating(false);
        setIrisStatus("idle");
        setThinkingStep("");
        setRespondingTab(null);
        abortController.current = null;
      };

      if (!networkEnabled) {
        await finishWeatherPath("Network access is currently disabled, so I can't fetch a live forecast. Enable Network in Settings and ask again.");
        return;
      }

      try {
        setThinkingProgress(requestTabId, "Fetching forecast...");
        const weather = await withTimeout(
          invoke("weather_lookup", {
            location: weatherRequest.location,
            dayOffset: weatherRequest.dayOffset,
          }) as Promise<any>,
          7000,
          "weather_lookup"
        );
        const weatherReply = buildWeatherReply(weather);
        await finishWeatherPath(weatherReply);
        return;
      } catch (e) {
        console.warn("weather lookup failed", e);
        await finishWeatherPath(`I couldn't retrieve the live forecast right now: ${String((e as any)?.message || e || "unknown error")}`);
        return;
      }
    }

    const sceneEditIntent = !bridgeOrFsExplicit ? parseSceneEditIntent(text) : null;
    if (sceneEditIntent) {
      const rootPath = String(selectedProjectForPlanner?.manipulationRootPath || "").trim();
      if (!selectedProjectForPlanner || !rootPath) {
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, "I can edit that scene, but I need an active project with a configured Manipulation Root first."));
        return;
      }

      const finishSceneEdit = async (replyText: string) => {
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, replyText));
        try {
          await persistDirectReply({
            requestTabId,
            tabs,
            userDisplayText,
            replyText,
            associatedProjectId: selectedProjectForPlanner.id,
            promptHistory: promptHistoryForTurn,
          });
        } catch {}
        setThinking(false);
        setThinkingModel(null);
        setIsGenerating(false);
        setIrisStatus("idle");
        setThinkingStep("");
        setRespondingTab(null);
        abortController.current = null;
      };

      try {
        setThinking(true);
        setIsGenerating(true);
        setIrisStatus("thinking");
        setRespondingTab(activeTab);
        setThinkingProgress(requestTabId, "Locating scene to edit...");
        await ensureOllamaServer();

        let coderReady = false;
        try {
          if (modelConfig.coderEnabled) {
            await ensureModel("iris-coder:latest");
            coderReady = true;
          }
        } catch {
          coderReady = false;
        }
        if (!coderReady) {
          await finishSceneEdit("I couldn't edit the scene because iris-coder is not available right now. Please enable or pull iris-coder and try again.");
          return;
        }

        let cachedLastScenePath = "";
        if (selectedProjectForPlanner.datawebEnabled) {
          try {
            const dataweb = await withTimeout(
              invoke("read_project_dataweb", { projectId: selectedProjectForPlanner.id }) as Promise<string>,
              1200,
              "read_project_dataweb(scene_edit)"
            );
            cachedLastScenePath = parseLastScenePathFromProjectDataweb(dataweb) || "";
          } catch {}
        }

        const chatScenePathHint = recoverLastScenePathFromMessages(currentTab?.messages) || "";
        if (!cachedLastScenePath && chatScenePathHint) {
          cachedLastScenePath = chatScenePathHint;
        }

        const recentScenePaths = getRecentScenePaths(requestTabId, rootPath);
        const candidates = buildSceneEditCandidatePaths(sceneEditIntent, cachedLastScenePath, recentScenePaths);
        let resolvedPath = "";
        let originalContent = "";
        for (const candidate of candidates) {
          try {
            const content = await invoke("fs_read_text", { root: rootPath, path: candidate, maxChars: 250000 }) as string;
            if (content && content.trim()) {
              resolvedPath = candidate;
              originalContent = content;
              break;
            }
          } catch {}
        }

        if (!resolvedPath) {
          await finishSceneEdit(`I couldn't find the scene to edit. I checked: ${candidates.join(", ")}`);
          return;
        }

        setThinkingProgress(requestTabId, `Applying edits to ${resolvedPath}...`);
        const editHints: string[] = [];
        if (sceneEditIntent.cubeSize) editHints.push(`Explicit size requested: ${sceneEditIntent.cubeSize.join("x")}`);
        if (sceneEditIntent.scaleFactor) editHints.push(`Scale factor requested: ${sceneEditIntent.scaleFactor}`);
        if (sceneEditIntent.targetAxis) editHints.push(`Primary axis target: ${sceneEditIntent.targetAxis}`);
        const sceneEditPrompt = [
          "You are editing an existing Godot 4 .tscn scene file.",
          `User request: ${text}`,
          `Target scene path: ${resolvedPath}`,
          "Output rules:",
          "- Output exactly one fenced code block with valid Godot 4 .tscn content.",
          "- Preserve existing scene identity and structure where possible.",
          "- Apply the user's requested geometric change precisely.",
          "- Do not output explanation text outside the code block.",
          editHints.length ? `Parsed edit hints: ${editHints.join(" | ")}` : "Parsed edit hints: none",
          "Current scene:",
          "```tscn",
          normalizeSceneText(originalContent),
          "```",
        ].join("\n\n");

        let editedRaw = "";
        const editController = new AbortController();
        await stream({
          model: "iris-coder:latest",
          prompt: sceneEditPrompt,
          options: { temperature: 0.15, num_predict: 1400 },
          signal: editController.signal,
          onFirstToken: (first) => { editedRaw += first; },
          onTokens: (delta) => { editedRaw += delta; },
        });

        const editedFence = extractFirstCodeFence(editedRaw);
        if (!editedFence) {
          await finishSceneEdit("I found the scene, but the model did not return editable .tscn content. Please retry with the exact file path or a more specific edit instruction.");
          return;
        }
        const finalSceneContent = normalizeSceneText(editedFence);
        if (!looksLikeGodotScene(finalSceneContent)) {
          await finishSceneEdit("I found the scene, but the generated edit was not valid Godot 4 .tscn syntax. Please retry and I will regenerate with stricter constraints.");
          return;
        }

        const result = await invoke("fs_write_text", {
          root: rootPath,
          path: resolvedPath,
          content: finalSceneContent,
          overwrite: true,
          createDirs: true,
        }) as string;
        rememberRecentScenePath(requestTabId, rootPath, resolvedPath, "scene edit");

        if (selectedProjectForPlanner.datawebEnabled) {
          try {
            const existing = await withTimeout(
              invoke("read_project_dataweb", { projectId: selectedProjectForPlanner.id }) as Promise<string>,
              1000,
              "read_project_dataweb(scene_edit_layout_note)"
            );
            const marker = "## Scene Layout Snapshot";
            const stamp = new Date().toISOString();
            const snapshot = `${marker}\n- Updated: ${stamp}\n- Root: ${rootPath}\n- Last scene path: ${resolvedPath}\n${sceneEditIntent.cubeSize ? `- Requested size: ${sceneEditIntent.cubeSize.join("x")}` : ""}${sceneEditIntent.scaleFactor ? `\n- Requested scale factor: ${sceneEditIntent.scaleFactor}` : ""}${sceneEditIntent.targetAxis ? `\n- Requested axis: ${sceneEditIntent.targetAxis}` : ""}`;
            const next = existing.includes(marker)
              ? existing.replace(new RegExp(`${marker}[\\s\\S]*?(?=\\n## |$)`, "m"), snapshot)
              : `${existing.trim()}\n\n${snapshot}`.trim();
            await withTimeout(
              invoke("write_project_dataweb", { projectId: selectedProjectForPlanner.id, content: next }) as Promise<any>,
              1200,
              "write_project_dataweb(scene_edit_layout_note)"
            );
          } catch {}
        }

        await finishSceneEdit(`${result}\n\nUpdated ${resolvedPath} with the requested scene edits.`);
        return;
      } catch (e: any) {
        await finishSceneEdit(`I could not update the scene right now: ${String(e?.message || e || "unknown error")}`);
        return;
      }
    }

    const sceneRepairIntent = !bridgeOrFsExplicit ? parseSceneRepairIntent(text) : null;
    if (sceneRepairIntent) {
      const rootPath = String(selectedProjectForPlanner?.manipulationRootPath || "").trim();
      if (!selectedProjectForPlanner || !rootPath) {
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, "I can repair that scene file, but I need an active project with a configured Manipulation Root first."));
        return;
      }

      const finishSceneRepair = async (replyText: string) => {
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, replyText));
        try {
          await persistDirectReply({
            requestTabId,
            tabs,
            userDisplayText,
            replyText,
            associatedProjectId: selectedProjectForPlanner.id,
            promptHistory: promptHistoryForTurn,
          });
        } catch {}
        setThinking(false);
        setThinkingModel(null);
        setIsGenerating(false);
        setIrisStatus("idle");
        setThinkingStep("");
        setRespondingTab(null);
        abortController.current = null;
      };

      try {
        setThinking(true);
        setIsGenerating(true);
        setIrisStatus("thinking");
        setRespondingTab(activeTab);
        setThinkingProgress(requestTabId, "Locating scene file...");
        await ensureOllamaServer();
        let coderReady = false;
        try {
          if (modelConfig.coderEnabled) {
            await ensureModel("iris-coder:latest");
            coderReady = true;
          }
        } catch {
          coderReady = false;
        }

        const candidates = buildSceneRepairCandidatePaths(sceneRepairIntent.relPathHint);
        let resolvedPath = "";
        let originalContent = "";
        for (const candidate of candidates) {
          try {
            const content = await invoke("fs_read_text", { root: rootPath, path: candidate, maxChars: 250000 }) as string;
            if (content && content.trim()) {
              resolvedPath = candidate;
              originalContent = content;
              break;
            }
          } catch {}
        }

        if (!resolvedPath) {
          await finishSceneRepair(`I couldn't find ${sceneRepairIntent.relPathHint} in your manipulation root. I checked: ${candidates.join(", ")}`);
          return;
        }

        setThinkingProgress(requestTabId, `Repairing ${resolvedPath}...`);
        let finalContent = normalizeSceneText(originalContent);
        if (coderReady) {
          const repairPrompt = [
            "You repair Godot 4 .tscn files so they parse cleanly.",
            `Target file: ${resolvedPath}`,
            "Rules:",
            "- Output exactly one fenced code block containing only valid .tscn text.",
            "- Preserve the scene intent (same object/theme) where possible.",
            "- Use only Godot 4 syntax.",
            "- No explanation text outside the code block.",
            "Broken content:",
            "```tscn",
            originalContent,
            "```",
          ].join("\n\n");

          let repairedRaw = "";
          const repairController = new AbortController();
          await stream({
            model: "iris-coder:latest",
            prompt: repairPrompt,
            options: { temperature: 0.1, num_predict: 900 },
            signal: repairController.signal,
            onFirstToken: (first) => { repairedRaw += first; },
            onTokens: (delta) => { repairedRaw += delta; },
          });
          const repairedFence = extractFirstCodeFence(repairedRaw);
          finalContent = normalizeSceneText(repairedFence || originalContent);
        }
        if (!looksLikeGodotScene(finalContent)) {
          await finishSceneRepair("I could not repair that scene into valid Godot 4 syntax this pass, so I did not overwrite it with a fallback primitive scene.");
          return;
        }

        const result = await invoke("fs_write_text", {
          root: rootPath,
          path: resolvedPath,
          content: finalContent,
          overwrite: true,
          createDirs: true,
        }) as string;
        rememberRecentScenePath(requestTabId, rootPath, resolvedPath, "scene repair");

        await finishSceneRepair(`${result}\n\nRepaired scene at ${resolvedPath}. If Godot still shows stale data, reimport or reopen the scene tab.`);
        return;
      } catch (e: any) {
        await finishSceneRepair(`I could not repair that scene right now: ${String(e?.message || e || "unknown error")}`);
        return;
      }
    }

    const directSceneIntent = !bridgeOrFsExplicit ? parseSceneDraftIntent(text) : null;
    const recoveredSceneIntent = (!directSceneIntent && !bridgeOrFsExplicit && isSceneRetryRequest(text))
      ? recoverRecentSceneIntent(currentTab?.messages, text)
      : null;
    const sceneDraftIntent = directSceneIntent || recoveredSceneIntent;
    if (sceneDraftIntent) {
      const rootPath = String(selectedProjectForPlanner?.manipulationRootPath || "").trim();
      if (!selectedProjectForPlanner || !rootPath) {
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, "I can draft that scene, but I need an active project with a configured Manipulation Root first."));
        return;
      }

      const finishScenePath = async (replyText: string) => {
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, replyText));
        try {
          await persistDirectReply({
            requestTabId,
            tabs,
            userDisplayText,
            replyText,
            associatedProjectId: selectedProjectForPlanner.id,
            promptHistory: promptHistoryForTurn,
          });
        } catch {}
        setThinking(false);
        setThinkingModel(null);
        setIsGenerating(false);
        setIrisStatus("idle");
        setThinkingStep("");
        setRespondingTab(null);
        abortController.current = null;
      };

      try {
        setThinking(true);
        setIsGenerating(true);
        setIrisStatus("thinking");
        setRespondingTab(activeTab);
        setThinkingProgress(requestTabId, `Drafting ${sceneDraftIntent.shape} scene...`);
        await ensureOllamaServer();
        let coderReady = false;
        try {
          if (modelConfig.coderEnabled) {
            await ensureModel("iris-coder:latest");
            coderReady = true;
          }
        } catch {
          coderReady = false;
        }

        let rootEntries: RepoEntry[] = [];
        let projectLayoutNote = "";
        try {
          rootEntries = await invoke("fs_list_dir", { root: rootPath, path: "." }) as RepoEntry[];
          const preview = (Array.isArray(rootEntries) ? rootEntries : [])
            .slice(0, 40)
            .map((e) => `${e.isDir ? "[DIR]" : "[FILE]"} ${e.path}`)
            .join("\n");
          projectLayoutNote = preview.trim()
            ? `Root layout snapshot:\n${preview}`
            : "Root layout snapshot: (empty or inaccessible)";
        } catch {
          projectLayoutNote = "Root layout snapshot: unavailable";
        }

        let inspirationBlock = "";
        if (networkEnabled) {
          try {
            const net = await withTimeout(invoke("network_search", {
              query: `godot 4 ${sceneDraftIntent.shape} scene design inspiration`,
              projectContext: selectedProjectForPlanner.description || "",
            }) as Promise<any>, 3500, "network_search(scene_inspiration)");
            const hits = Array.isArray(net?.hits) ? (net.hits as NetworkHit[]) : [];
            const snippets = hits.slice(0, 3).map((h, i) => `${i + 1}. ${h.title || "Reference"}\n${h.snippet || ""}`).join("\n\n");
            if (snippets.trim()) {
              inspirationBlock = `Inspiration references (optional):\n${snippets}\n\nUse references only as style direction; produce original scene structure.`;
            }
          } catch {}
        }

        const scenePrompt = [
          "You are generating a Godot 4 .tscn scene file for a user request.",
          `User request: ${text}`,
          `Primary shape intent: ${sceneDraftIntent.shape}`,
          "",
          "=== PARSED INTENT PARAMETERS (Apply these to your structure) ===",
          sceneDraftIntent.cubeSize ? `Overall bounding box dimensions: ${sceneDraftIntent.cubeSize[0]} x ${sceneDraftIntent.cubeSize[1]} x ${sceneDraftIntent.cubeSize[2]}` : "(no explicit size given—use aesthetic defaults)",
          sceneDraftIntent.sphereRadius ? `Sphere radius: ${sceneDraftIntent.sphereRadius}` : "",
          sceneDraftIntent.cloudPieceCount ? `Cloud piece count: ${sceneDraftIntent.cloudPieceCount} pieces (distribute across the bounding volume)` : "",
          sceneDraftIntent.cloudScale ? `Cloud scale factor: ${sceneDraftIntent.cloudScale} (enlarge each piece proportionally)` : "",
          sceneDraftIntent.skyscraperFloors ? `Tower height spec: ${sceneDraftIntent.skyscraperFloors} floors (each ~1.8-2.0 units tall)` : "",
          "",
          "=== HOW TO USE PARAMETERS ===",
          sceneDraftIntent.shape === "cloud" ? `Cloud strategy: Place ${sceneDraftIntent.cloudPieceCount} BoxMesh pieces with varied positions spread across a roughly ${sceneDraftIntent.cubeSize?.join("x") || "4x4x4"} volume. Vary x, y, z positions so pieces feel organic and fill the space naturally. Scale all meshes by ${sceneDraftIntent.cloudScale || 1.0}.` : "",
          sceneDraftIntent.shape === "shop" ? `Shop strategy: Build a 3-wall open-front structure. Create walls for left (negative x), right (positive x), and back (positive z). Leave front (negative z) completely open for entry. Add a flat roof at the top. Size to fill roughly the specified volume.` : "",
          sceneDraftIntent.shape === "skyscraper" || sceneDraftIntent.shape === "building" || sceneDraftIntent.shape === "tower" ? `Skyscraper strategy: Create a tall rectangular body. Windows go on front and back faces. Number of window rows = ${sceneDraftIntent.skyscraperFloors! - 2} (floors minus base and top). Arrange ${sceneDraftIntent.windowColumns || 4} columns of windows per face. Keep window sizes consistent and spacing regular.` : "",
          "",
          "Requirements:",
          "- Study the example templates below to understand exact Godot 4 .tscn syntax.",
          "- Output exactly one relative file path line in the format: PATH: <relative/path/to/file.tscn>",
          "- Then output exactly one fenced code block containing strictly valid Godot 4 .tscn content.",
          "- Start the file with [gd_scene format=3].",
          "- Include at least one root [node name=\"...\" type=\"Node3D\"] and one child [node name=\"...\" type=\"MeshInstance3D\" parent=\".\"].",
          "- Path must be project-relative only (no res://, no absolute paths, no drive letters).",
          "- Keep the scene practical and editable; favor clean node naming and extensible structure.",
          "- Infer object structure from common real-world knowledge when possible (for example, a garage-like shop usually has side walls, back wall, open front, and roof).",
          "- For enclosed structures, prefer multi-part node composition over a single box primitive when the request implies openings or interior space.",
          "- Always include a sub_resource for at least one mesh type (BoxMesh, SphereMesh, etc.).",
          "- Do not output explanations outside PATH line and code fence.",
          "",
          "=== REQUIRED EXAMPLE: Minimal Valid Godot 4 Cube Scene ===",
          "",
          "[gd_scene format=3]",
          "",
          "[sub_resource type=\"BoxMesh\" id=\"BoxMesh_1\"]",
          "size = Vector3(1, 1, 1)",
          "",
          "[node name=\"CubeScene\" type=\"Node3D\"]",
          "",
          "[node name=\"Cube\" type=\"MeshInstance3D\" parent=\".\"]",
          "mesh = SubResource(\"BoxMesh_1\")",
          "",
          "=== REQUIRED EXAMPLE: Simple Shop with Open Front ===",
          "",
          "[gd_scene format=3]",
          "",
          "[sub_resource type=\"BoxMesh\" id=\"WallMesh_1\"]",
          "size = Vector3(8, 6, 0.5)",
          "",
          "[sub_resource type=\"BoxMesh\" id=\"RoofMesh_1\"]",
          "size = Vector3(8.5, 0.5, 8.5)",
          "",
          "[node name=\"ShopScene\" type=\"Node3D\"]",
          "",
          "[node name=\"LeftWall\" type=\"MeshInstance3D\" parent=\".\"]",
          "mesh = SubResource(\"WallMesh_1\")",
          "position = Vector3(-4, 0, 0)",
          "",
          "[node name=\"RightWall\" type=\"MeshInstance3D\" parent=\".\"]",
          "mesh = SubResource(\"WallMesh_1\")",
          "position = Vector3(4, 0, 0)",
          "",
          "[node name=\"BackWall\" type=\"MeshInstance3D\" parent=\".\"]",
          "mesh = SubResource(\"WallMesh_1\")",
          "position = Vector3(0, 0, 4)",
          "",
          "[node name=\"Roof\" type=\"MeshInstance3D\" parent=\".\"]",
          "mesh = SubResource(\"RoofMesh_1\")",
          "position = Vector3(0, 6, 0)",
          "",
          "=== END EXAMPLES ===",
          "",
          projectLayoutNote,
          inspirationBlock,
        ].filter(Boolean).join("\n\n");

        const coderSceneGenerationEnabled = coderReady;

        if (!coderSceneGenerationEnabled) {
          await finishScenePath("I couldn't generate the scene because iris-coder is not available right now. Please enable or pull iris-coder and try again.");
          return;
        }

        let rawSceneResponse = "";
        const controller = new AbortController();
        await stream({
          model: "iris-coder:latest",
          prompt: scenePrompt,
          options: { temperature: 0.35, num_predict: 1400 },
          signal: controller.signal,
          onFirstToken: (first) => { rawSceneResponse += first; },
          onTokens: (delta) => { rawSceneResponse += delta; },
        });

        const fallbackFile = `${sceneDraftIntent.filenameStem}.tscn`;
        const sanitizedRelPath = extractScenePathFromModelResponse(rawSceneResponse, fallbackFile);
        const relPath = pickSceneDestinationPath(rootEntries, sanitizedRelPath);
        let sceneContent = extractSceneContentFromModelResponse(rawSceneResponse);
        if (!sceneContent) {
          setThinkingProgress(requestTabId, "Regenerating with strict output constraints...");
          const strictPrompt = [
            "Generate only a Godot 4 .tscn scene for this request.",
            `User request: ${text}`,
            `Primary shape intent: ${sceneDraftIntent.shape}`,
            "Output format requirements:",
            "- First line exactly: PATH: <relative/path/to/file.tscn>",
            "- Then exactly one ```tscn fenced block with the full scene.",
            "- No extra text before or after.",
            "- Scene must start with [gd_scene format=3].",
          ].join("\n\n");
          let strictRaw = "";
          const strictController = new AbortController();
          await stream({
            model: "iris-coder:latest",
            prompt: strictPrompt,
            options: { temperature: 0.05, num_predict: 1400 },
            signal: strictController.signal,
            onFirstToken: (first) => { strictRaw += first; },
            onTokens: (delta) => { strictRaw += delta; },
          });
          sceneContent = extractSceneContentFromModelResponse(strictRaw);
          if (strictRaw.trim()) {
            rawSceneResponse = strictRaw;
          }
        }
        if (!sceneContent) {
          setThinkingProgress(requestTabId, "Using safe fallback scene generator...");
          sceneContent = buildMinimalValidGodotScene(sceneDraftIntent.shape);
        }

        setThinkingProgress(requestTabId, "Validating scene syntax...");
        let finalSceneContent = normalizeSceneText(sceneContent);
        const repairPrompt = [
          "You normalize and repair Godot 4 .tscn files to ensure parser-safe syntax.",
          `Target path: ${relPath || fallbackFile}`,
          "Rules:",
          "- Output exactly one fenced code block containing only valid .tscn text.",
          "- Keep scene intent and structure, but fix invalid syntax.",
          "- Use Godot 4 syntax only.",
          "- No explanation text outside the code block.",
          "Candidate content:",
          "```tscn",
          normalizeSceneText(sceneContent),
          "```",
        ].join("\n\n");

        let repairedRaw = "";
        const repairController = new AbortController();
        await stream({
          model: "iris-coder:latest",
          prompt: repairPrompt,
          options: { temperature: 0.1, num_predict: 1200 },
          signal: repairController.signal,
          onFirstToken: (first) => { repairedRaw += first; },
          onTokens: (delta) => { repairedRaw += delta; },
        });
        const repairedContent = extractSceneContentFromModelResponse(repairedRaw);
        finalSceneContent = normalizeSceneText(repairedContent || sceneContent);
        if (!looksLikeGodotScene(finalSceneContent)) {
          setThinkingProgress(requestTabId, "Using safe fallback scene generator...");
          finalSceneContent = buildMinimalValidGodotScene(sceneDraftIntent.shape);
        }

        const result = await invoke("fs_write_text", {
          root: rootPath,
          path: relPath || fallbackFile,
          content: finalSceneContent,
          overwrite: true,
          createDirs: true,
        }) as string;
        rememberRecentScenePath(requestTabId, rootPath, relPath || fallbackFile, "scene create");

        if (selectedProjectForPlanner.datawebEnabled) {
          try {
            const existing = await withTimeout(
              invoke("read_project_dataweb", { projectId: selectedProjectForPlanner.id }) as Promise<string>,
              1000,
              "read_project_dataweb(scene_layout_note)"
            );
            const marker = "## Scene Layout Snapshot";
            const stamp = new Date().toISOString();
            const snapshot = `${marker}\n- Updated: ${stamp}\n- Root: ${rootPath}\n- Last scene path: ${relPath || fallbackFile}\n${projectLayoutNote}`;
            const next = existing.includes(marker)
              ? existing.replace(new RegExp(`${marker}[\\s\\S]*?(?=\\n## |$)`, "m"), snapshot)
              : `${existing.trim()}\n\n${snapshot}`.trim();
            await withTimeout(
              invoke("write_project_dataweb", { projectId: selectedProjectForPlanner.id, content: next }) as Promise<any>,
              1200,
              "write_project_dataweb(scene_layout_note)"
            );
          } catch {}
        }

        await finishScenePath(`${result}\n\nScene saved as ${relPath || fallbackFile} in your project manipulation root. Refresh Godot's FileSystem dock if it is already open.`);
        return;
      } catch (e: any) {
        await finishScenePath(`I could not complete scene creation right now: ${String(e?.message || e || "unknown error")}`);
        return;
      }
    }

    try {
      await ensureOllamaServer();
      setThinkingProgress(requestTabId, "Checking selected model...");
      await ensureModel(primaryModel);
    } catch (err: any) {
      try {
        await invoke("set_setup_flags", { args: { modelsVerified: false } });
      } catch {}
      setThinking(false);
      setIsGenerating(false);
      setIrisStatus("idle");
      setThinkingStep("");
      setRespondingTab(null);
      updateTabMessages(requestTabId, msgs => [
        ...msgs,
        { role: "llm", text: `[Setup error: ${err?.message || err}]` }
      ]);
      return;
    }

    // Create a local controller and assign it once
    const controller = new AbortController();
    abortController.current = controller;
    // reset stopped flag when starting a new send
    stoppedRef.current = false;

    // already marked as thinking above during preflight

    // message already appended above

    try {
      setThinkingProgress(requestTabId, "Gathering context...");
      // get_compiled_context: use planner-prepared context when available; otherwise legacy fetch.
      if (!plannerV2?.compiledContext) {
        try {
          const _tb = livePlannerTokenBudget;
          const attempts: any[] = [
            { tabId: requestTabId, tokenBudget: _tb },
            { tab_id: requestTabId, token_budget: _tb },
            { args: { tabId: requestTabId, tokenBudget: _tb } },
            { args: { tab_id: requestTabId, token_budget: _tb } },
          ];

          let result: any = null;
          let lastErr: unknown = null;
          for (const payload of attempts) {
            try {
              result = await invoke("get_compiled_context", payload);
              if (result && typeof result === "object") break;
            } catch (err) {
              lastErr = err;
            }
          }

          if (result && typeof result === "object") {
            compiled = {
              microSummary: result.microSummary ?? result.micro_summary ?? "",
              dialogueBullets: result.dialogueBullets ?? result.dialogue_bullets ?? "",
              recentTranscript: result.recentTranscript ?? result.recent_transcript ?? "",
              recentArtifacts: result.recentArtifacts ?? result.recent_artifacts ?? []
            };
          } else if (lastErr) {
            console.error("get_compiled_context failed", lastErr);
          }
        } catch (e) {
          console.error("get_compiled_context failed", e);
        }
      }

      let { microSummary, dialogueBullets: compiledDialogueBullets, recentTranscript, recentArtifacts } = compiled;
      let memorySnapshot: Snapshot | null = preloadedSnapshot;

      // Fallback: if compiled context is empty, rebuild transcript from disk snapshot.
      if (!recentTranscript?.trim()) {
        try {
          const snap = memorySnapshot || await readTabSnapshot(requestTabId);
          memorySnapshot = snap;
          if (snap?.messages?.length) {
            const transcriptTail = runtimeCaps.deepReasoningEnabled ? 36 : 24;
            const rebuilt = snap.messages
              .slice(-transcriptTail)
              .map((m: any) => `${m.role === "user" ? "User" : "Iris"}: ${String(m.text ?? "")}`)
              .join("\n");
            if (rebuilt.trim()) {
              recentTranscript = rebuilt;
              if (!microSummary?.trim()) microSummary = snap.microSummary || "";
              if (!compiledDialogueBullets?.trim()) compiledDialogueBullets = snap.dialogueBullets || "";
            }
          }
        } catch {}
      }

      if (!memorySnapshot) {
        try {
          memorySnapshot = await readTabSnapshot(requestTabId);
        } catch {}
      }

      const activeArtifact = pickActiveArtifact(
        recentArtifacts,
        memorySnapshot?.artifacts as Artifact[] | undefined
      );
      const plannerLanes = plannerV2?.memoryLanes || plannerV2?.memory_lanes;
      const memoryLanes = plannerLanes
        ? {
            project: plannerLanes.project ?? "",
            coding: plannerLanes.coding ?? "",
            recall: plannerLanes.recall ?? "",
          }
        : buildMemoryLanes({
        transcript: recentTranscript,
        microSummary: microSummary || "",
        dialogueBullets: compiledDialogueBullets || "",
        summary: memorySnapshot?.summary || "",
        activeArtifact,
      });

      const hasTabProject = Object.prototype.hasOwnProperty.call(tabProjectMap, requestTabId);
      const selectedProjectId = hasTabProject
        ? (tabProjectMap[requestTabId] ?? null)
        : ((preloadedSnapshot as any)?.associatedProjectId ?? (memorySnapshot as any)?.associatedProjectId ?? null);
      const selectedProject = repoStore.projects.find((p) => p.id === selectedProjectId && p.enabled) || null;
      const projectIdeationFastPath = !!selectedProject && !hasImages && isProjectIdeationRequest(text);
      const engineeringTaskRequest = !!selectedProject && !hasImages && !quickMode && /(create|build|implement|add|make|refactor|fix)/i.test(text) && /(project|scene|node|godot|feature|system|cloud|effect)/i.test(text);
      let activeManipulationRoot: { name: string; path: string } | null = null;
      let activeMcps: McpConnection[] = [];
      let projectContext = "";
      let deterministicProjectReply = "";
      const enabledProjects = quickMode ? [] : repoStore.projects.filter((p) => p.enabled);
      const projectRegistryContext = enabledProjects
        .map((p) => {
          const repoNames = reposContextActive
            ? repoStore.repos.filter((r) => p.repoIds.includes(r.id)).map((r) => r.name)
            : [];
          const mcpNames = mcpContextActive
            ? repoStore.mcps.filter((m) => p.mcpIds?.includes(m.id)).map((m) => m.name)
            : [];
          const sshNames = mcpContextActive
            ? repoStore.sshs.filter((s) => p.sshIds?.includes(s.id)).map((s) => s.name)
            : [];
          return `- ${p.name}: ${p.description || "(no description)"} | repos: ${repoNames.join(", ") || "(none)"} | mcps: ${mcpNames.join(", ") || "(none)"} | ssh: ${sshNames.join(", ") || "(none)"}`;
        })
        .join("\n");
      if (selectedProject) {
        const linkedRepos = reposContextActive
          ? repoStore.repos.filter((r) => selectedProject.repoIds.includes(r.id) && r.enabled)
          : [];
        if ((selectedProject.manipulationRootPath || "").trim()) {
          activeManipulationRoot = {
            name: selectedProject.name,
            path: selectedProject.manipulationRootPath.trim(),
          };
        }
        const linkedMcpsRaw = mcpContextActive
          ? repoStore.mcps.filter((m) => selectedProject.mcpIds?.includes(m.id) && m.enabled)
          : [];
        const linkedMcps = runtimeCaps.multiMcpEnabled ? linkedMcpsRaw : linkedMcpsRaw.slice(0, 1);
        const linkedSshs = mcpContextActive
          ? repoStore.sshs.filter((s) => selectedProject.sshIds?.includes(s.id) && s.enabled)
          : [];
        activeMcps = linkedMcps;
        const selectedEntries = linkedRepos.flatMap((r) =>
          r.entries.filter((e) => (selectedProject.entryIds.length ? selectedProject.entryIds.includes(e.id) : r.selectedEntryIds.includes(e.id)))
        );
        const previewLimit = runtimeCaps.fullRagEnabled ? 24 : 12;
        const entriesPreview = selectedEntries.slice(0, previewLimit).map((e) => `- ${e.isDir ? "[DIR]" : "[FILE]"} ${e.path} (${formatBytes(e.sizeBytes)})`).join("\n");

        const lowerText = text.toLowerCase();
        const projectNameLower = selectedProject.name.toLowerCase();
        const asksProjectOverview =
          /what\s+do\s+you\s+know|information\s+do\s+you\s+have|tell\s+me\s+about|project\s+overview|summari[sz]e\s+our\s+project|again\s+what\s+you\s+know/i.test(text) ||
          (lowerText.includes("project") && lowerText.includes(projectNameLower));

        let excerptBlock = "";
        const textFiles = runtimeCaps.fullRagEnabled
          ? selectedEntries.filter((e) => !e.isDir).slice(0, 4)
          : [];
        // For high-level project questions, do not inject repo tutorial excerpts into context.
        if (!asksProjectOverview && textFiles.length) {
          const snippets: string[] = [];
          for (const f of textFiles) {
            try {
              const excerpt = await invoke("read_repo_entry_excerpt", { path: f.path, maxChars: 1200 }) as string;
              snippets.push(`[${f.name}]\n${excerpt}`);
            } catch {}
          }
          if (snippets.length) {
            excerptBlock = `\n\nReference excerpts:\n${snippets.join("\n\n---\n\n")}`;
          }
        }

  projectContext = `Active project: ${selectedProject.name}\nDescription: ${selectedProject.description || "(none)"}\nGodot version (cached): ${selectedProject.godotVersionCached || "unknown"}\nManipulation root: ${selectedProject.manipulationRootPath || "(none)"}\nLinked repos: ${linkedRepos.map((r) => r.name).join(", ") || "(none)"}\nLinked MCPs: ${linkedMcps.map((m) => `${m.name} (${m.target})`).join(", ") || "(none)"}\nLinked SSH: ${linkedSshs.map((s) => `${s.name} (${s.username ? `${s.username}@` : ""}${s.host}:${s.port || 22}${s.remoteRoot ? ` root=${s.remoteRoot}` : ""})`).join(", ") || "(none)"}\nSelected references:\n${entriesPreview || "(none)"}${excerptBlock}`;

        const asksProjectMemory = asksProjectOverview;
        if (asksProjectMemory) {
          const topRefLimit = runtimeCaps.fullRagEnabled ? 5 : 3;
          const topRefList = selectedEntries.slice(0, topRefLimit).map((e) => e.name || e.path);
          const extraRefCount = Math.max(0, selectedEntries.length - topRefList.length);
          const topRefs = topRefList.join(", ");
          deterministicProjectReply = [
            `Here is what I currently know about ${selectedProject.name}:`,
            `- Description: ${selectedProject.description || "(no description saved yet)"}`,
            `- Godot version (cached): ${selectedProject.godotVersionCached || "unknown"}`,
            `- Manipulation root: ${selectedProject.manipulationRootPath || "(none configured yet)"}`,
            `- Linked repositories: ${linkedRepos.map((r) => r.name).join(", ") || "(none)"}`,
            `- Linked MCP connections: ${linkedMcps.map((m) => m.name).join(", ") || "(none)"}`,
            `- Linked SSH connections: ${linkedSshs.map((s) => s.name).join(", ") || "(none)"}`,
            `- Selected references: ${selectedEntries.length}`,
            topRefs
              ? `- Top reference names: ${topRefs}${extraRefCount > 0 ? ` (+${extraRefCount} more)` : ""}`
              : "- Top reference names: (none selected)",
            `If you want, I can break this into goals, systems, and next implementation tasks.`
          ].join("\n");
        }
      } else {
        activeMcps = [];
      }

      // Fast path: high-level project overview questions should not run heavy MCP/dataweb/network orchestration.
      if (deterministicProjectReply) {
        setIrisStatus("responding");
        setThinkingStep("Applying backend rule...");
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, deterministicProjectReply));

        if (!stoppedRef.current) {
          try {
            setThinkingStep("Saving memory...");
            const tabObj = tabs.find(t => t.id === requestTabId);
            const nowTs = Math.floor(Date.now() / 1000);
            const uiMsgs = (tabObj?.messages || []).map((m: any) => ({
              role: m.role,
              text: m.text,
              time: (m as any).time ?? nowTs,
            }));
            const messagesForSnapshot: { role: 'user' | 'llm'; text: string; time: number }[] = [...uiMsgs];

            if (!messagesForSnapshot.length || messagesForSnapshot[messagesForSnapshot.length - 1].role !== 'user' ||
                messagesForSnapshot[messagesForSnapshot.length - 1].text !== userDisplayText) {
              messagesForSnapshot.push({ role: 'user', text: userDisplayText, time: nowTs } as any);
            }
            if (!messagesForSnapshot.length || messagesForSnapshot[messagesForSnapshot.length - 1].role !== 'llm' ||
                messagesForSnapshot[messagesForSnapshot.length - 1].text !== deterministicProjectReply) {
              messagesForSnapshot.push({ role: 'llm', text: deterministicProjectReply, time: nowTs });
            }

            await withTimeout(persistSnapshot(requestTabId, {
              title: tabObj?.title ?? `Tab #${requestTabId}`,
              messages: capSnapshotMessages(messagesForSnapshot),
              associatedProjectId: tabProjectMap[requestTabId] ?? null,
              microSummary: microSummary ?? "",
              dialogueBullets: compiledDialogueBullets ?? "",
              summary: serializeMemoryLanes(memoryLanes),
              artifacts: [],
              promptHistory: promptHistoryForTurn,
              last_updated: nowTs,
            }), 3200, "persistSnapshot(project-fast-path)");
          } catch (e) {
            console.warn("[project-fast-path] snapshot save failed (non-fatal):", e);
          }
        }

        setIrisStatus("idle");
        setThinkingStep("");
        setRespondingTab(null);
        setPendingImages([]);
        return;
      }

      if (!projectIdeationFastPath && !quickMode && selectedProject && projectRegistryContext.trim()) {
        projectContext = `${projectContext ? `${projectContext}\n\n` : ""}Project registry (enabled):\n${projectRegistryContext}`;
      }

      let projectDatawebText = "";
      let universalDatawebText = "";
      const transcriptForLongTermGate = recentTranscript || plannerTranscriptTail;
      const shouldAttachLongTermMemory = !projectIdeationFastPath && !quickMode && shouldUseLongTermDataweb(text, transcriptForLongTermGate);
      if (shouldAttachLongTermMemory && selectedProject?.datawebEnabled) {
        try {
          projectDatawebText = await withTimeout(
            invoke("read_project_dataweb", { projectId: selectedProject.id }) as Promise<string>,
            1500,
            "read_project_dataweb"
          );
        } catch {}
      }
        if (shouldAttachLongTermMemory && universalDatawebEnabled) {
        try {
          universalDatawebText = await withTimeout(
            invoke("read_universal_dataweb") as Promise<string>,
            1500,
            "read_universal_dataweb"
          );
        } catch {}
      }

      let mcpToolCatalog: McpToolDescriptor[] = [];
      let mcpToolExecutionLog = "";
      let fsExecutionLog = "";
      let sshExecutionLog = "";
      let desktopExecutionLog = "";
      let projectExecutionLog = "";
      const inferredActions = inferConversationalActions(text);
      const projectAction = parseExplicitProjectCall(text) || inferredActions.project;
      const fsAction = parseExplicitFsCall(text) || inferredActions.fs;
      const sshAction = parseExplicitSshCall(text) || inferredActions.ssh;
      const desktopAction = parseExplicitDesktopCall(text) || inferredActions.desktop;
      if (projectAction) {
        const rootPath = String(projectAction.args.root || projectAction.args.projectRoot || activeManipulationRoot?.path || "").trim();
        if (!selectedProject) {
          projectExecutionLog = "- Project checkpoint command requested, but no enabled project is selected for this tab.";
        } else if (!rootPath) {
          projectExecutionLog = "- Project checkpoint command requested, but no project manipulation root is configured.";
        } else {
          const projectRisk: ActionRisk = projectAction.action === "restore" ? "high" : (projectAction.action === "checkpoint" ? "medium" : "low");
          const approved = await requestActionPermission({
            title: "Allow project action?",
            message: `${assistantLabel} wants to run project.${projectAction.action} for ${selectedProject.name}.`,
            actionKey: `project.${projectAction.action}`,
            risk: projectRisk,
            confidence: confidenceForTurn,
          });
          if (!approved) {
            projectExecutionLog = `- Project ${projectAction.action} was skipped because permission was denied.`;
            appendActionTrace(requestTabId, {
              action: `project.${projectAction.action}`,
              reason: "Permission denied by user",
              argsSummary: JSON.stringify(projectAction.args || {}),
              outcome: "denied",
            });
          } else {
          try {
            if (projectAction.action === "checkpoint") {
              const label = String(projectAction.args.label || projectAction.args.name || "").trim() || null;
              const meta = await invoke("capture_project_checkpoint", {
                projectId: selectedProject.id,
                root: rootPath,
                label,
              }) as any;
              projectExecutionLog = `- Captured checkpoint ${String(meta?.id || "(unknown)")} for ${selectedProject.name} (${Number(meta?.fileCount || 0)} files).`;
              appendActionTrace(requestTabId, {
                action: "project.checkpoint",
                reason: "User requested project state capture",
                argsSummary: JSON.stringify({ projectId: selectedProject.id, root: rootPath, label }),
                outcome: "ok",
              });
            } else if (projectAction.action === "checkpoints") {
              const items = await invoke("list_project_checkpoints", {
                projectId: selectedProject.id,
                root: rootPath,
              }) as any[];
              const preview = (Array.isArray(items) ? items : []).slice(0, 8).map((cp) => {
                const label = String(cp?.label || "").trim();
                const ts = Number(cp?.createdAt || 0);
                const when = ts > 0 ? new Date(ts * 1000).toLocaleString() : "unknown time";
                return `- ${String(cp?.id || "(unknown)")}${label ? ` (${label})` : ""} | ${when} | files=${Number(cp?.fileCount || 0)}`;
              }).join("\n");
              projectExecutionLog = `- Available checkpoints for ${selectedProject.name}:\n${preview || "(none)"}`;
              appendActionTrace(requestTabId, {
                action: "project.checkpoints",
                reason: "User requested available checkpoints",
                argsSummary: JSON.stringify({ projectId: selectedProject.id, root: rootPath }),
                outcome: "ok",
              });
            } else if (projectAction.action === "restore") {
              let checkpointId = String(projectAction.args.checkpointId || projectAction.args.id || "").trim();
              if (!checkpointId || checkpointId.toLowerCase() === "latest") {
                const items = await invoke("list_project_checkpoints", {
                  projectId: selectedProject.id,
                  root: rootPath,
                }) as any[];
                const pick = Array.isArray(items) ? items[0] : null;
                checkpointId = String(pick?.id || "").trim();
              }
              if (!checkpointId) {
                projectExecutionLog = `- Restore requested for ${selectedProject.name}, but no checkpoints were found.`;
              } else {
                const clean = !!(projectAction.args.clean ?? false);
                const result = await invoke("restore_project_checkpoint", {
                  projectId: selectedProject.id,
                  root: rootPath,
                  checkpointId,
                  clean,
                }) as string;
                projectExecutionLog = `- ${result}`;
                appendActionTrace(requestTabId, {
                  action: "project.restore",
                  reason: "User requested rollback/restore",
                  argsSummary: JSON.stringify({ projectId: selectedProject.id, checkpointId, clean }),
                  outcome: "ok",
                });
              }
            }
          } catch (err: any) {
            projectExecutionLog = `- Project ${projectAction.action} failed in ${selectedProject.name}: ${String(err?.message || err || "unknown error")}`;
            appendActionTrace(requestTabId, {
              action: `project.${projectAction.action}`,
              reason: "Action execution failed",
              argsSummary: JSON.stringify(projectAction.args || {}),
              outcome: String(err?.message || err || "error"),
            });
          }
        }
        }
      }

      if (fsAction) {
        const rootPath = String(fsAction.args.root || fsAction.args.projectRoot || activeManipulationRoot?.path || "").trim();
        const rootName = String(fsAction.args.project || fsAction.args.projectName || activeManipulationRoot?.name || "project").trim();
        if (!rootPath) {
          fsExecutionLog = "- FS command requested, but no project manipulation root is configured for the current project.";
        } else {
          const relPath = String(fsAction.args.path || fsAction.args.relPath || fsAction.args.file || "");
          const fsRisk: ActionRisk = (fsAction.action === "write" || fsAction.action === "move" || fsAction.action === "delete")
            ? "high"
            : (fsAction.action === "mkdir" ? "medium" : "low");
          const approved = await requestActionPermission({
            title: "Allow filesystem action?",
            message: `${assistantLabel} wants to run filesystem.${fsAction.action}${relPath ? ` on ${relPath}` : ""}.`,
            actionKey: `filesystem.${fsAction.action}`,
            risk: fsRisk,
            confidence: confidenceForTurn,
          });
          if (!approved) {
            fsExecutionLog = `- FS ${fsAction.action} was skipped because permission was denied.`;
            appendActionTrace(requestTabId, {
              action: `filesystem.${fsAction.action}`,
              reason: "Permission denied by user",
              argsSummary: JSON.stringify(fsAction.args || {}),
              outcome: "denied",
            });
          } else {
            try {
            if (fsAction.action === "list") {
              const items = await invoke("fs_list_dir", { root: rootPath, path: relPath || "." }) as RepoEntry[];
              const preview = (Array.isArray(items) ? items : []).slice(0, 80).map((i) => `${i.isDir ? "[DIR]" : "[FILE]"} ${i.path}`).join("\n");
              fsExecutionLog = `- FS list on ${rootName}${relPath ? `/${relPath}` : ""}:\n${preview || "(empty)"}`;
            } else if (fsAction.action === "read") {
              const maxChars = Number(fsAction.args.maxChars ?? fsAction.args.max_chars ?? 20000);
              const content = await invoke("fs_read_text", { root: rootPath, path: relPath, maxChars }) as string;
              fsExecutionLog = `- FS read ${rootName}/${relPath}:\n${content}`;
            } else if (fsAction.action === "write") {
              const content = String(fsAction.args.content ?? "");
              const overwrite = fsAction.args.overwrite == null ? true : !!fsAction.args.overwrite;
              const createDirs = fsAction.args.createDirs == null ? true : !!fsAction.args.createDirs;
              const result = await invoke("fs_write_text", { root: rootPath, path: relPath, content, overwrite, createDirs }) as string;
              fsExecutionLog = `- ${result}`;
            } else if (fsAction.action === "delete") {
              const recursive = !!(fsAction.args.recursive ?? false);
              const result = await invoke("fs_delete_path", { root: rootPath, path: relPath, recursive }) as string;
              fsExecutionLog = `- ${result}`;
            } else if (fsAction.action === "move") {
              const fromPath = String(fsAction.args.from || fsAction.args.fromPath || "");
              const toPath = String(fsAction.args.to || fsAction.args.toPath || "");
              const result = await invoke("fs_move_path", { root: rootPath, fromPath, toPath }) as string;
              fsExecutionLog = `- ${result}`;
            } else if (fsAction.action === "mkdir") {
              const result = await invoke("fs_make_dir", { root: rootPath, path: relPath }) as string;
              fsExecutionLog = `- ${result}`;
            }
            appendActionTrace(requestTabId, {
              action: `filesystem.${fsAction.action}`,
              reason: "Action inferred from user request",
              argsSummary: JSON.stringify(fsAction.args || {}),
              outcome: "ok",
            });
          } catch (err: any) {
            fsExecutionLog = `- FS ${fsAction.action} failed in ${rootName}: ${String(err?.message || err || "unknown error")}`;
            appendActionTrace(requestTabId, {
              action: `filesystem.${fsAction.action}`,
              reason: "Action execution failed",
              argsSummary: JSON.stringify(fsAction.args || {}),
              outcome: String(err?.message || err || "error"),
            });
          }
        }
        }
      }

      if (desktopAction) {
        if (!desktopToolsEnabled) {
          desktopExecutionLog = "- Desktop command requested, but Desktop Tools is disabled.";
        } else if (!activeManipulationRoot?.path) {
          desktopExecutionLog = "- Desktop command requested, but no project manipulation root is configured.";
        } else {
          const rootPath = activeManipulationRoot.path;
          const relPath = String(desktopAction.args.path || desktopAction.args.relPath || desktopAction.args.file || "");
          const desktopRisk: ActionRisk = (desktopAction.action === "write" || desktopAction.action === "move" || desktopAction.action === "delete")
            ? "high"
            : (desktopAction.action === "mkdir" ? "medium" : "low");
          const approved = await requestActionPermission({
            title: "Allow desktop action?",
            message: `${assistantLabel} wants to run desktop.${desktopAction.action}${relPath ? ` on ${relPath}` : ""}.`,
            actionKey: `desktop.${desktopAction.action}`,
            risk: desktopRisk,
            confidence: confidenceForTurn,
          });
          if (!approved) {
            desktopExecutionLog = `- Desktop ${desktopAction.action} was skipped because permission was denied.`;
            appendActionTrace(requestTabId, {
              action: `desktop.${desktopAction.action}`,
              reason: "Permission denied by user",
              argsSummary: JSON.stringify(desktopAction.args || {}),
              outcome: "denied",
            });
          } else {
            try {
            if (desktopAction.action === "list") {
              const items = await invoke("fs_list_dir", { root: rootPath, path: relPath || "." }) as RepoEntry[];
              const preview = (Array.isArray(items) ? items : []).slice(0, 80).map((i) => `${i.isDir ? "[DIR]" : "[FILE]"} ${i.path}`).join("\n");
              desktopExecutionLog = `- Desktop list ${relPath || "."}:\n${preview || "(empty)"}`;
            } else if (desktopAction.action === "read") {
              const maxChars = Number(desktopAction.args.maxChars ?? desktopAction.args.max_chars ?? 20000);
              const content = await invoke("fs_read_text", { root: rootPath, path: relPath, maxChars }) as string;
              desktopExecutionLog = `- Desktop read ${relPath}:\n${content}`;
            } else if (desktopAction.action === "write") {
              const content = String(desktopAction.args.content ?? "");
              const overwrite = desktopAction.args.overwrite == null ? true : !!desktopAction.args.overwrite;
              const createDirs = desktopAction.args.createDirs == null ? true : !!desktopAction.args.createDirs;
              const result = await invoke("fs_write_text", { root: rootPath, path: relPath, content, overwrite, createDirs }) as string;
              desktopExecutionLog = `- ${result}`;
            } else if (desktopAction.action === "delete") {
              const recursive = !!(desktopAction.args.recursive ?? false);
              const result = await invoke("fs_delete_path", { root: rootPath, path: relPath, recursive }) as string;
              desktopExecutionLog = `- ${result}`;
            } else if (desktopAction.action === "move") {
              const fromPath = String(desktopAction.args.from || desktopAction.args.fromPath || "");
              const toPath = String(desktopAction.args.to || desktopAction.args.toPath || "");
              const result = await invoke("fs_move_path", { root: rootPath, fromPath, toPath }) as string;
              desktopExecutionLog = `- ${result}`;
            } else if (desktopAction.action === "mkdir") {
              const result = await invoke("fs_make_dir", { root: rootPath, path: relPath }) as string;
              desktopExecutionLog = `- ${result}`;
            }
            appendActionTrace(requestTabId, {
              action: `desktop.${desktopAction.action}`,
              reason: "Action inferred from user request",
              argsSummary: JSON.stringify(desktopAction.args || {}),
              outcome: "ok",
            });
          } catch (err: any) {
            desktopExecutionLog = `- Desktop ${desktopAction.action} failed: ${String(err?.message || err || "unknown error")}`;
            appendActionTrace(requestTabId, {
              action: `desktop.${desktopAction.action}`,
              reason: "Action execution failed",
              argsSummary: JSON.stringify(desktopAction.args || {}),
              outcome: String(err?.message || err || "error"),
            });
          }
          }
        }
      }

      const activeSshs = !projectIdeationFastPath && !quickMode && mcpContextActive && selectedProject
        ? repoStore.sshs.filter((s) => (selectedProject.sshIds || []).includes(s.id) && s.enabled)
        : [];

      if (sshAction) {
        const requestedConnection = String(sshAction.args.connectionId || sshAction.args.connection || sshAction.args.sshId || "").trim();
        const pick = requestedConnection
          ? activeSshs.find((s) => s.id === requestedConnection || s.name.toLowerCase() === requestedConnection.toLowerCase())
          : activeSshs[0];
        if (!pick) {
          sshExecutionLog = "- SSH command requested, but no enabled SSH connection is associated with the current project (or requested connection was not found).";
        } else {
          const sshRisk: ActionRisk = (sshAction.action === "read" || sshAction.action === "list")
            ? "low"
            : (sshAction.action === "mkdir" ? "medium" : "high");
          const approved = await requestActionPermission({
            title: "Allow SSH action?",
            message: `${assistantLabel} wants to run ssh.${sshAction.action} on ${pick.name}.`,
            actionKey: `ssh.${sshAction.action}`,
            risk: sshRisk,
            confidence: confidenceForTurn,
          });
          if (!approved) {
            sshExecutionLog = `- SSH ${pick.name}.${sshAction.action} was skipped because permission was denied.`;
            appendActionTrace(requestTabId, {
              action: `ssh.${sshAction.action}`,
              reason: `Permission denied for SSH connection ${pick.name}`,
              argsSummary: JSON.stringify(sshAction.args || {}),
              outcome: "denied",
            });
          } else {
            try {
              const raw = await withTimeout(invoke("ssh_tool_call", {
                connection: pick,
                action: sshAction.action,
                arguments: sshAction.args,
              }) as Promise<any>, 12000, `ssh_tool_call:${sshAction.action}`);
              const pretty = (() => {
                try {
                  return JSON.stringify(raw, null, 2);
                } catch {
                  return String(raw);
                }
              })();
              sshExecutionLog = `- Executed SSH ${pick.name}.${sshAction.action} with args ${JSON.stringify(sshAction.args)}\n${pretty}`;
              appendActionTrace(requestTabId, {
                action: `ssh.${sshAction.action}`,
                reason: `Action inferred for SSH connection ${pick.name}`,
                argsSummary: JSON.stringify(sshAction.args || {}),
                outcome: "ok",
              });
            } catch (err: any) {
              sshExecutionLog = `- SSH ${pick.name}.${sshAction.action} failed: ${String(err?.message || err || "unknown error")}`;
              appendActionTrace(requestTabId, {
                action: `ssh.${sshAction.action}`,
                reason: `Action failed for SSH connection ${pick.name}`,
                argsSummary: JSON.stringify(sshAction.args || {}),
                outcome: String(err?.message || err || "error"),
              });
            }
          }
        }
      }

      if (!projectIdeationFastPath && !quickMode && mcpContextActive && activeMcps.length) {
        setThinkingProgress(requestTabId, "Connecting MCP tools...");
        for (const mcp of activeMcps) {
          const parsed = parseMcpTarget(mcp.target);
          const connectionType = parsed.type;
          const command = mcp.launchCommand || parsed.command;
          const args = Array.isArray(mcp.launchArgs) ? mcp.launchArgs.map(String) : (parsed.args ?? []);
          const target = typeof mcp.target === "string" ? mcp.target : "";
          try {
            const cacheKey = `${mcp.id}::${command || ""}::${args.join(" ")}`;
            const cached = mcpToolCacheRef.current[cacheKey];
            const recentlyCached = !!cached && (Date.now() - cached.ts) < 120000;
            if (recentlyCached && cached.tools.length) {
              appendWorkLog(requestTabId, `MCP ${mcp.name}: using cached tool list (${cached.tools.length})`);
              mcpToolCatalog = [...mcpToolCatalog, ...cached.tools];
              setMcpHealthStatus((prev) => ({
                ...prev,
                [mcp.id]: { state: "connected", message: `connected (${cached.tools.length} tools · cache)`, toolCount: cached.tools.length },
              }));
              continue;
            }

            const conn = await withTimeout(invoke("connect_mcp_server", {
              mcpId: mcp.id,
              target,
              connectionType,
              command: connectionType === "stdio" ? command : (parsed.url || target),
              args,
            }) as Promise<{ connected: boolean; pid?: number | null }>, 1600, `connect_mcp_server:${mcp.name}`);
            if (conn?.connected && typeof conn?.pid === "number" && conn.pid > 0) {
              setMcpLaunchStatus((prev) => ({ ...prev, [mcp.id]: { pid: conn.pid!, launched: true } }));
            }
            if (conn?.connected) {
              appendWorkLog(requestTabId, `MCP ${mcp.name}: connected, listing tools...`);
              setMcpHealthStatus((prev) => ({ ...prev, [mcp.id]: { state: "bridge_up", message: "connected, checking tools..." } }));
            }

            const tools = await withTimeout(invoke("mcp_list_tools", {
              mcpId: mcp.id,
              target,
              connectionType,
              command: connectionType === "stdio" ? command : (parsed.url || target),
              args,
            }) as Promise<Array<{ name: string; description?: string; inputSchema?: any }>>, 2200, `mcp_list_tools:${mcp.name}`);
            const normalized = (Array.isArray(tools) ? tools : []).map((t) => ({
              mcpId: mcp.id,
              mcpName: mcp.name,
              connectionType,
              target,
              command,
              args,
              toolName: String(t?.name || "").trim(),
              description: String(t?.description || ""),
              inputSchema: t?.inputSchema,
            })).filter((t) => t.toolName.length > 0);
            mcpToolCacheRef.current[cacheKey] = { tools: normalized, ts: Date.now() };
            mcpToolCatalog = [...mcpToolCatalog, ...normalized];
            appendWorkLog(requestTabId, `MCP ${mcp.name}: ${normalized.length} tools ready`);
            setMcpHealthStatus((prev) => ({
              ...prev,
              [mcp.id]: {
                state: "connected",
                message: normalized.length ? `connected (${normalized.length} tools)` : "connected (0 tools)",
                toolCount: normalized.length,
              },
            }));
          } catch (err: any) {
            const msg = String(err?.message || err || "unknown MCP error");
            mcpToolExecutionLog += `${mcpToolExecutionLog ? "\n" : ""}- ${mcp.name}: connection failed (${msg})`;
            appendWorkLog(requestTabId, `MCP ${mcp.name}: connection failed (${msg})`);
            setMcpHealthStatus((prev) => ({ ...prev, [mcp.id]: { state: "error", message: msg } }));
          }
        }

        const explicitCall = parseExplicitMcpCall(text) || inferredActions.mcp;
        if (explicitCall) {
          const match = resolveMcpToolMatch(mcpToolCatalog, explicitCall.toolName);
          if (!match) {
            const available = mcpToolCatalog.map((t) => `${t.mcpName}.${t.toolName}`).join(", ");
            mcpToolExecutionLog += `${mcpToolExecutionLog ? "\n" : ""}- Requested MCP tool '${explicitCall.toolName}' was not found. Available tools: ${available || "(none)"}`;
          } else {
            setThinkingProgress(requestTabId, `Running MCP tool: ${match.toolName}`);
            try {
              const raw = await withTimeout(invoke("mcp_call_tool", {
                mcpId: match.mcpId,
                target: match.target,
                connectionType: match.connectionType,
                command: match.connectionType === "stdio" ? match.command : match.target,
                args: match.args ?? [],
                toolName: match.toolName,
                arguments: explicitCall.args,
              }), 6000, `mcp_call_tool:${match.toolName}`);
              const pretty = (() => {
                try {
                  return JSON.stringify(raw, null, 2);
                } catch {
                  return String(raw);
                }
              })();
              mcpToolExecutionLog += `${mcpToolExecutionLog ? "\n" : ""}- Executed ${match.mcpName}.${match.toolName} with args ${JSON.stringify(explicitCall.args)}\n${pretty}`;
              appendWorkLog(requestTabId, `MCP tool done: ${match.mcpName}.${match.toolName}`);
              appendActionTrace(requestTabId, {
                action: `mcp.${match.toolName}`,
                reason: `Tool execution on ${match.mcpName}`,
                argsSummary: JSON.stringify(explicitCall.args || {}),
                outcome: "ok",
              });
            } catch (err: any) {
              const msg = String(err?.message || err || "tool call failed");
              mcpToolExecutionLog += `${mcpToolExecutionLog ? "\n" : ""}- Tool call ${match.mcpName}.${match.toolName} failed: ${msg}`;
              appendWorkLog(requestTabId, `MCP tool failed: ${match.mcpName}.${match.toolName}`);
              appendActionTrace(requestTabId, {
                action: `mcp.${match.toolName}`,
                reason: `Tool execution failed on ${match.mcpName}`,
                argsSummary: JSON.stringify(explicitCall.args || {}),
                outcome: msg,
              });
            }
          }
        }
      }

      // If an engineering task was requested but every MCP failed to connect, tell the user
      // how to fix it rather than letting the LLM loop endlessly with no tools.
      if (engineeringTaskRequest && mcpContextActive && activeMcps.length > 0 && mcpToolCatalog.length === 0) {
        const mcpNames = activeMcps.map((m) => m.name).join(", ");
        const warn = [
          `⚠️ **MCP bridge not running** — I can't reach the project tools for **${mcpNames}**.`,
          "",
          "To execute tasks on your Godot project I need the bridge active:",
          "1. Open **Bridge Servers** in the top chat bar",
          `2. Find \`${mcpNames}\` → click **▶ Launch**`,
          "3. Send your message again",
          "",
          "Without the bridge I can answer questions but cannot create or edit project files.",
        ].join("\n");
        updateTabMessages(requestTabId, (msgs) => insertLLMBubble(msgs, warn));
        setThinkingStep("");
        setIrisStatus("idle");
        clearWorkLog(requestTabId);
        return;
      }

      if (DEBUG_MEMORY) {
        console.log("[DEBUG] Compiled context:", {
          microSummaryLen: microSummary?.length,
          dialogueBulletsLen: compiledDialogueBullets?.length,
          recentTranscriptLen: recentTranscript?.length,
          recentTranscriptPreview: recentTranscript?.substring(0, 200)
        });
      }

      const organizerPredictBudget = adaptiveResponseTokenBudget({
        userText: text,
        quickMode,
        hasImages,
        engineeringTask: engineeringTaskRequest,
        profile: llmProfile,
      });
      const plannerReviewNumCtx = Math.max(
        1024,
        Math.min(organizerNumCtxLive, Math.max(4096, Math.round(livePlannerTokenBudget * 1.4)))
      );
      const organizerOpts = {
        num_ctx: organizerNumCtxLive, num_keep: 24, num_predict: organizerPredictBudget,
        temperature: 0.25, top_p: 0.9, top_k: 40,
        repeat_penalty: 1.06,
        num_thread: 8, num_batch: 80, num_gpu: 999
      };
      const coderOpts = {
        num_ctx: coderNumCtxLive, num_keep: 32, num_predict: 384,
        temperature: 0.20, top_p: 0.90, top_k: 40,
        repeat_penalty: 1.06, repeat_last_n: 128,
        num_thread: 8, num_batch: 8, num_gpu: 100
      };
      // Vision model optimization: use smaller context for faster image analysis
      const visionOpts = {
        num_ctx: visionNumCtxLive, num_keep: 0, num_predict: 512,
        temperature: 0.32, top_p: 0.9, top_k: 40,
        repeat_penalty: 1.06,
        num_thread: 8, num_batch: 8, num_gpu: 999  // Max GPU for vision
      };
      const model = primaryModel;
      const options = hasImages ? visionOpts : (coderish ? coderOpts : organizerOpts);
      setThinkingModel((primaryModel || "iris-organizer:latest").replace(/:latest$/i, ""));
      setThinkingProgress(requestTabId, "Preparing response...");

      let prompt = plannerPrompt;
      if (projectIdeationFastPath && selectedProject) {
        prompt = [
          `You are helping brainstorm creative game ideas for an in-game environment.`,
          `Project: ${selectedProject.name}`,
          `Project description: ${selectedProject.description || "(none provided)"}`,
          `User request: ${text}`,
          `Answer directly with 8 concise environment ideas or directions for the game world.`,
          `Focus on in-game setting, mood, landmarks, traversal, hazards, and visual identity.`,
          `Do not switch into project planning, roadmaps, implementation plans, or process advice unless the user asks for that explicitly.`
        ].join("\n\n");
      }
      if (!prompt) {
        // Minimal fallback when planner is unavailable; no client-side resolver logic.
        if (quickMode) {
          prompt = `User request:\n${text || "Give a short helpful response."}\n\nReply directly and naturally. If asked for a joke or random number, provide one immediately. Do not redirect to project planning unless the user explicitly asks for project help.`;
        } else {
          prompt = `Conversation memory:\n${recentTranscript || "(empty)"}\n\nUser request:\n${text || "Describe the attached image(s) and provide basic useful observations."}`;
        }
      }

      if (hasImages) {
        const imageGuidance = text.trim()
          ? `Attached image input is present. First inspect the image carefully, then answer the user's request using only visible evidence from this exact image. Do not describe tools, windows, or settings unless they are clearly visible in the provided image. Call out uncertainty briefly.`
          : `Attached image input is present. Describe only what is visibly present in this exact image: layout, objects, readable text, and uncertainty. Do not infer hidden windows or unrelated app state.`;
        prompt = `${prompt}\n\n${imageGuidance}`;
        if (!plannerRoutedModels.includes("iris-vision")) {
          setPlannerRoutedModels(["iris-organizer", "iris-vision", "iris-summarizer"]);
          setPlannerRouteSummary("Planner route: iris-organizer -> iris-vision -> iris-summarizer");
        }
      }

      if (windowHint) {
        const enabledMcpSummary = mcpContextActive
          ? repoStore.mcps
              .filter((m) => m.enabled)
              .map((m) => `${m.name} (${m.target})`)
              .join(", ")
          : "";
        prompt = `${prompt}\n\nDesktop context:\n- ${windowHint}\n- A screenshot has already been captured for this request. Do not ask whether to proceed with capture. Use the current screenshot first, and only request another screenshot if the user says the image is wrong or insufficient.\n- Use visible screenshot evidence first, then combine with project/MCP context.${enabledMcpSummary ? `\n- Enabled MCP connections: ${enabledMcpSummary}` : ""}`;
      }

      if (mcpContextActive && mcpToolCatalog.length) {
        const toolLines = mcpToolCatalog
          .map((t) => `- ${t.mcpName}.${t.toolName}${t.description ? `: ${t.description}` : ""}`)
          .join("\n");
        const toolCallNote = engineeringTaskRequest
          ? `\nTo call a tool, output exactly this on its own line:\nTOOL_CALL: {"tool": "exact_tool_name", "args": {"key": "value"}}\nYou will receive a TOOL_RESULT for each call. Use tool calls to ACT — do not just describe what to do.`
          : `\nOnly claim MCP tool output if it appears under MCP execution results.`;
        prompt = `${prompt}\n\nLive MCP tools available right now:\n${toolLines}${toolCallNote}`;
      }

      if (activeManipulationRoot?.path) {
        prompt = `${prompt}\n\nDirect project access:\n- Project manipulation root: ${activeManipulationRoot.path}\n- Prefer direct filesystem actions through the manipulation root for normal file edits, file moves, and folder operations.\n- Prefer MCP only when it gives project-engine-specific leverage that direct filesystem access does not.`;
      }

      const actionTraceLines = (actionTraceByTab[requestTabId] || [])
        .slice(-8)
        .map((a) => `- ${new Date(a.ts * 1000).toLocaleTimeString()}: ${a.action} | reason=${a.reason} | outcome=${a.outcome}`)
        .join("\n");
      const flowAdjustments = flowAdjustmentsByTab[requestTabId] || [];
      const allFlowAdjustments = [
        ...(flowAdjustments || []),
        ...(flowAdjustmentNote ? [flowAdjustmentNote] : []),
      ];
      if (!hasImages) {
        prompt = `${prompt}\n\n${buildToolCatalogPrompt(toolDraft)}`;
        if (actionTraceLines.trim()) {
          prompt = `${prompt}\n\nRecent internal action trace:\n${actionTraceLines}`;
        }
        if (allFlowAdjustments.length) {
          prompt = `${prompt}\n\nUser feedback adjustments currently active:\n${allFlowAdjustments.map((n) => `- ${n}`).join("\n")}`;
        }
      }

      if (fsExecutionLog.trim()) {
        prompt = `${prompt}\n\nFilesystem execution results:\n${fsExecutionLog}`;
      }

      if (mcpToolExecutionLog.trim()) {
        prompt = `${prompt}\n\nMCP execution results:\n${mcpToolExecutionLog}`;
      }

      if (activeSshs.length) {
        const sshLines = activeSshs
          .map((s) => `- ${s.name}: ${s.username ? `${s.username}@` : ""}${s.host}:${s.port || 22}${s.remoteRoot ? ` (root: ${s.remoteRoot})` : ""}`)
          .join("\n");
        prompt = `${prompt}\n\nProject SSH connections available right now:\n${sshLines}\nUse SSH call results when present; do not claim SSH output that was not executed.`;
      }

      if (sshExecutionLog.trim()) {
        prompt = `${prompt}\n\nSSH execution results:\n${sshExecutionLog}`;
      }

      if (desktopExecutionLog.trim()) {
        prompt = `${prompt}\n\nDesktop execution results:\n${desktopExecutionLog}`;
      }

      if (projectExecutionLog.trim()) {
        prompt = `${prompt}\n\nProject checkpoint results:\n${projectExecutionLog}`;
      }

      if (projectContext && !projectIdeationFastPath) {
        const gatingRules = !reposContextActive && !mcpContextActive
          ? "- Repos and MCP context toggles are OFF; do not fabricate tool outputs."
          : !reposContextActive
            ? "- Repo context toggle is OFF; do not use repo excerpts or file-grounded claims."
            : !mcpContextActive
              ? "- MCP context toggle is OFF; avoid MCP/tool orchestration."
          : runtimeCaps.fullRagEnabled
            ? "- Full RAG and multi-MCP are enabled; combine repo excerpts + MCP context for grounded execution."
            : "- Basic repo context + single-tool MCP only; keep plans concise and avoid deep multi-tool fan-out.";

        const loopDepthRule = runtimeCaps.deepReasoningEnabled
          ? "- Use deeper reasoning loops (plan -> execute -> self-check -> iterate) until a satisfactory result is reached."
          : "- Use one short plan/execute/check loop and ask before deeper iteration.";

        prompt = `${prompt}\n\nProject Dataweb Context:\n${projectContext}\n\nContext routing rules:\n- If user asks for project overview/status, answer from project description + registry + selected references summary.\n- Do not output raw tutorial steps unless user explicitly asks for implementation steps.\n- Use repository excerpts only for concrete implementation/debug requests.\n- Use MCP mentions only when execution/integration is requested.\n- Treat recent chat transcript as primary memory; consult long-term dataweb memory only when transcript is insufficient or the user explicitly references prior notes/sessions.\n${gatingRules}\n\nExecution loop contract:\n- Plan with project dataweb (repos + MCPs when enabled).\n- Execute one concrete step.\n- Self-check results.\n${loopDepthRule}\n- Provide concise progress updates while working, then summarize completed work and next steps.\n${engineeringTaskRequest ? "- CRITICAL: Use TOOL_CALL directives to actually execute actions — do not just describe what to do. Format: TOOL_CALL: {\\\"tool\\\": \\\"exact_tool_name\\\", \\\"args\\\": {\\\"key\\\": \\\"value\\\"}} — one per line. Phases: Inspect (list_directory/read_file) → Plan → Execute (write_file/create_scene/etc via TOOL_CALLs) → Verify → Polish. Keep issuing TOOL_CALLs until the task is done." : ""}\n\nUse this project context for grounding when relevant.`;
      }

      if (!projectIdeationFastPath && selectedProject?.datawebEnabled && projectDatawebText.trim()) {
        prompt = `${prompt}\n\nProject dataweb memory (${selectedProject.name}):\n${projectDatawebText.slice(-5000)}`;
      }
      if (!projectIdeationFastPath && universalDatawebEnabled && universalDatawebText.trim()) {
        prompt = `${prompt}\n\nUniversal dataweb memory:\n${universalDatawebText.slice(-5000)}`;
      }

      let networkHits: NetworkHit[] = [];
      const networkQuery = normalizeConversationalQuery(text);
      if (!projectIdeationFastPath && networkEnabled && shouldUseNetworkForPrompt(networkQuery)) {
        try {
          setThinkingProgress(requestTabId, "Searching network sources...");
          const net = await withTimeout(invoke("network_search", {
            query: networkQuery,
            projectContext: projectContext || "",
          }) as Promise<any>, 7000, "network_search");
          networkHits = Array.isArray(net?.hits) ? net.hits as NetworkHit[] : [];
          const evidence = networkHits
            .slice(0, 6)
            .map((h, i) => `${i + 1}. ${h.title || "Source"}\nSnippet: ${h.snippet || "(none)"}\nURL: ${h.url || "(none)"}`)
            .join("\n\n");
          if (evidence.trim()) {
            prompt = `${prompt}\n\nNetwork Assist (fresh internet context):\n${evidence}\n\nWhen the user asks for weather/news/current events, answer directly from these snippets first and do not claim you lack real-time access.`;
            setThinkingProgress(requestTabId, "Network context merged");
          }
        } catch (e) {
          console.warn("network_lookup failed", e);
          setThinkingProgress(requestTabId, "Network lookup unavailable; continuing offline");
        }
      }

      const plannerBridgeNote = String(plannerV2?.bridgeNote || plannerV2?.bridge_note || "").trim();
      if (plannerBridgeNote) {
        prompt = `${prompt}\n\nPlanner bridge-back note:\n${plannerBridgeNote}`;
      }

      let fullText = "";
      let streamedText = "";
      let resolverUsed: ResolverKind = plannerResolverUsed;

      const deterministicReply = String(deterministicProjectReply || plannerV2?.deterministicReply || plannerV2?.deterministic_reply || "").trim();
      if (deterministicReply) {
        setIrisStatus("responding");
        setThinkingProgress(requestTabId, "Applying backend rule...");
        streamedText = deterministicReply;
        updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, deterministicReply));
      } else {
        // Log diagnostic info about memory context being sent
        const chatHistory = currentTab?.messages || [];
        const conversationMessageCount = chatHistory.length;
        const systemPromptLength = prompt.length;
        const diagnosticNote = `[Memory: ${conversationMessageCount} prior exchanges, ${systemPromptLength}B context]`;
        
        setThinkingProgress(requestTabId, hasImages ? "🔄 Analyzing image..." : `Generating response... ${diagnosticNote}`);
        let tokenCount = 0;
        const progressStartTime = Date.now();
        const SOFT_TIMEOUT_MS = Math.max(60000, Math.max(effectiveVisionTimeout, visionTimeoutMinutes) * 60 * 1000); // Use customizable timeout (or profile default if larger)
        let softTimeoutShown = false;
        let hasReceivedFirstToken = false;
        let progressUpdateCounter = 0;
        
        // Check cognitive footprint and VRAM for vision requests
        if (hasImages) {
          try {
            // Attempt to check GPU/VRAM availability
            const gpuInfo = await invoke("check_gpu_available") as any;
            if (!gpuInfo?.available && (llmProfile === "Low" || llmProfile === "Minimal")) {
              setThinkingProgress(requestTabId, "⚠️ GPU not available - Vision on CPU will be slower");
            }
          } catch (e) {
            console.warn("Could not check GPU availability", e);
          }
          
          if (llmProfile === "Low" || llmProfile === "Minimal") {
            const footprint = computeEffectiveContextFootprint({
              profile: llmProfile,
              tokenBudget: liveTokenBudget,
              plannerBudget: livePlannerTokenBudget,
              reposOn: reposContextActive,
              mcpOn: mcpContextActive,
              multiMcp: false,
              fullRag: false,
              deepReasoning: false,
              networkOn: networkEnabled,
              interpretV2On: interpretV2Enabled,
            });
            if (footprint.level === "Heavy" || footprint.level === "Very Heavy") {
              setThinkingProgress(requestTabId, `⚠️ Cognitive Footprint: ${footprint.level} - Vision may be slow on ${llmProfile} profile`);
            }
          }
        }
        
        const streamPromise = stream({
          model,
          prompt: undefined,
          messages: buildConversationMessages(currentTab?.messages || [], prompt, text),
          images: hasImages ? allImageDataUrls.map((img) => img.split(",")[1]).filter(Boolean) : undefined,
          options,
          signal: controller.signal,
          onHeaders: () => {
            setIrisStatus(hasImages ? "responding" : (coderish ? "coding" : "responding"));
            if (hasImages) {
              setThinkingProgress(requestTabId, `👁️ Vision processing started...`);
            }
          },
          onFirstToken: (first) => {
            tokenCount += 1;
            streamedText += first;
            // MAC-UX-CHIPS-DOTS: latch real assistant text so ThinkingDots stays hidden
            // even if a later status/reasoning tick would otherwise re-show it.
            isStreamingTextByTabRef.current[requestTabId] = true;
            lastStreamDeltaAtByTabRef.current[requestTabId] = Date.now();
            armStreamStaleTimer(requestTabId);
            setIsStreamingTextByTab((prev) => ({ ...prev, [requestTabId]: true }));
            updateTabMessages(requestTabId, msgs => insertLLMBubble(msgs, first));
            if (hasImages && tokenCount === 1) {
              setThinkingProgress(requestTabId, `✍️ Writing response...`);
            }
            hasReceivedFirstToken = true;
          },
          onTokens: (delta) => {
            tokenCount += 1;
            streamedText += delta;
            updateTabMessages(requestTabId, msgs => patchLastLLMBubble(msgs, delta));
            // Update progress with detailed percentage if enabled
            if (hasImages) {
              progressUpdateCounter++;
              if (progressUpdateCounter % 8 === 0) { // Update every 8 tokens
                const elapsedSec = Math.round((Date.now() - progressStartTime) / 1000);
                if (detailedProgressEnabled) {
                  // Show estimated progress percentage
                  const estimatedPercent = Math.min(98, 20 + Math.floor((tokenCount / 500) * 60));
                  setThinkingProgress(requestTabId, `✍️ Writing response... (${estimatedPercent}% - ${elapsedSec}s)`);
                } else {
                  setThinkingProgress(requestTabId, `✍️ Writing response... (${elapsedSec}s)`);
                }
              }
            }
          },
          onDone: () => {
            // No message replacement here; streamedText already has the full reply
          },
        });
        
        // Soft timeout check: non-blocking dialog after customizable time if no tokens yet
        const softTimeoutHandle = setTimeout(() => {
          if (!softTimeoutShown && !hasReceivedFirstToken) {
            softTimeoutShown = true;
            // Non-blocking: show modal but don't await it
            const timeoutDisplay = Math.max(effectiveVisionTimeout, visionTimeoutMinutes);
            askCenteredConfirm({
              title: "Response Taking Longer Than Expected",
              message: `This response is taking longer than expected. Continue waiting or cancel the request. Timeout is set to ${Math.round(timeoutDisplay * 10) / 10} minutes (${llmProfile} profile).`,
              confirmLabel: "Keep Waiting",
              cancelLabel: "Cancel Request",
            }).then((confirmed) => {
              if (!confirmed) {
                controller.abort();
              }
            }).catch(() => {
              // Dialog dismissed, continue waiting
            });
          }
        }, SOFT_TIMEOUT_MS);
        
        try {
          await streamPromise;
        } finally {
          clearTimeout(softTimeoutHandle);
        }

        // --- Agentic MCP tool-use loop ---
        // If the model emitted TOOL_CALL directives, execute them and continue.
        if (!stoppedRef.current && engineeringTaskRequest && mcpToolCatalog.length > 0) {
          const MAX_AGENT_ITERS = 5;
          let agentContext = prompt;
          let agentResponse = streamedText;
          let agentActionsRan = 0;
          for (let agentIter = 0; agentIter < MAX_AGENT_ITERS; agentIter++) {
            if (stoppedRef.current) break;
            let pendingCalls = parseToolCallsFromText(agentResponse);
            if (pendingCalls.length === 0 && agentIter === 0) {
              setThinkingProgress(requestTabId, "Planning concrete tool calls...");
              const toolInventory = mcpToolCatalog
                .slice(0, 40)
                .map((t) => `- ${t.mcpName}.${t.toolName}${t.description ? `: ${t.description}` : ""}`)
                .join("\n");
              let forcedCallsText = "";
              await stream({
                model: "iris-organizer:latest",
                prompt: [
                  "You are an execution planner for MCP tools.",
                  "Return only tool calls. Do not return prose.",
                  `User request:\n${text}`,
                  `Available MCP tools:\n${toolInventory}`,
                  "Output format (one per line, max 3 lines):",
                  "TOOL_CALL: {\"tool\":\"exact_tool_name\",\"args\":{}}",
                  "If no tool can help, output exactly: NO_TOOL_CALL",
                ].join("\n\n"),
                options: {
                  num_ctx: plannerReviewNumCtx,
                  num_keep: 24,
                  num_predict: 220,
                  temperature: 0.1,
                  top_p: 0.9,
                  top_k: 40,
                  repeat_penalty: 1.06,
                },
                signal: controller.signal,
                onFirstToken: (first) => {
                  forcedCallsText += first;
                },
                onTokens: (delta) => {
                  forcedCallsText += delta;
                },
              });
              pendingCalls = parseToolCallsFromText(forcedCallsText);
              if (pendingCalls.length === 0) {
                appendWorkLog(requestTabId, "No actionable tool calls generated");
                break;
              }
            }
            if (pendingCalls.length === 0) break;

            // Execute each tool call and collect results
            let toolResultsBlock = "";
            for (const tc of pendingCalls) {
              const match = resolveMcpToolMatch(mcpToolCatalog, tc.toolName);
              if (!match) {
                const avail = mcpToolCatalog.map((t) => `${t.mcpName}.${t.toolName}`).slice(0, 20).join(", ");
                toolResultsBlock += `\nTOOL_RESULT [${tc.toolName}]: Error - tool not found. Available: ${avail || "(none)"}`;
                appendWorkLog(requestTabId, `Tool not found: ${tc.toolName}`);
                continue;
              }
              setThinkingProgress(requestTabId, `Executing: ${match.toolName}...`);
              try {
                const raw = await withTimeout(
                  invoke("mcp_call_tool", {
                    mcpId: match.mcpId,
                    target: match.target,
                    connectionType: match.connectionType,
                    command: match.connectionType === "stdio" ? match.command : match.target,
                    args: match.args ?? [],
                    toolName: match.toolName,
                    arguments: tc.args,
                  }) as Promise<unknown>,
                  14000,
                  `agentic_tool:${match.toolName}`
                );
                const resultText = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
                toolResultsBlock += `\nTOOL_RESULT [${tc.toolName}]:\n${resultText.slice(0, 3000)}`;
                appendWorkLog(requestTabId, `ok ${match.toolName}`);
                agentActionsRan += 1;
                appendActionTrace(requestTabId, {
                  action: `mcp.${match.toolName}`,
                  reason: "Agentic tool execution",
                  argsSummary: JSON.stringify(tc.args || {}),
                  outcome: "ok",
                });
              } catch (err: unknown) {
                const errMsg = String((err as any)?.message || err || "tool failed");
                toolResultsBlock += `\nTOOL_RESULT [${tc.toolName}]: Error - ${errMsg}`;
                appendWorkLog(requestTabId, `fail ${match.toolName}: ${errMsg.slice(0, 80)}`);
                appendActionTrace(requestTabId, {
                  action: `mcp.${match.toolName}`,
                  reason: "Agentic tool failed",
                  argsSummary: JSON.stringify(tc.args || {}),
                  outcome: errMsg,
                });
              }
            }
            if (!toolResultsBlock.trim()) break;

            // Append tool results divider to the displayed bubble
            const divider = `\n\n---\n${toolResultsBlock.trim()}\n\n`;
            updateTabMessages(requestTabId, (msgs) => {
              const copy = [...msgs];
              for (let i = copy.length - 1; i >= 0; --i) {
                if (copy[i].role === "llm") {
                  copy[i] = { ...copy[i], text: copy[i].text + divider };
                  break;
                }
              }
              return copy;
            });

            // Build continuation prompt
            agentContext = [
              agentContext,
              `\nPrevious assistant response:\n${agentResponse.slice(0, 2000)}`,
              `\nTool execution results:${toolResultsBlock}`,
              `\nContinue. Output more TOOL_CALL lines if needed, or provide a final completion summary when the task is verified done.`,
            ].join("\n");

            setThinkingProgress(requestTabId, `Agent pass ${agentIter + 2}...`);
            let nextText = "";
            await stream({
              model,
              prompt: agentContext,
              options: { ...options, num_predict: Math.max(900, Math.floor(organizerPredictBudget * 0.8)) },
              signal: controller.signal,
              onFirstToken: (t) => {
                nextText += t;
                updateTabMessages(requestTabId, (msgs) => patchLastLLMBubble(msgs, t));
              },
              onTokens: (delta) => {
                nextText += delta;
                updateTabMessages(requestTabId, (msgs) => patchLastLLMBubble(msgs, delta));
              },
            });
            if (!nextText.trim()) break;
            streamedText += divider + nextText;
            agentResponse = nextText;
            if (!agentResponse.includes("TOOL_CALL:")) break;
          }

          if (agentActionsRan === 0) {
            appendWorkLog(requestTabId, "No MCP actions executed; returned guidance only");
          }
        }

        const likelyComprehensiveRequest = /\b(build|create|design|implement|project|campaign|system|workflow|architecture|roadmap|plan|script)\b/i.test(text)
          && text.trim().length > 28;
        const looksLikeSkeletonOnly = /\b(skeleton|outline|phase\s*1|phase\s*2|milestone|todo|next steps?)\b/i.test(streamedText)
          && !/```/.test(streamedText);
        const shouldRunAutonomousContinuation = !hasImages
          && !quickMode
          && streamedText.trim().length > 0
          && likelyComprehensiveRequest
          && (looksLikeSkeletonOnly || plannerPath === "v2");

        if (shouldRunAutonomousContinuation) {
          const maxAutonomyPasses = looksLikeSkeletonOnly ? 3 : 2;
          let autonomousDraft = streamedText;
          for (let pass = 1; pass <= maxAutonomyPasses; pass++) {
            if (stoppedRef.current) break;
            setThinkingProgress(requestTabId, `Autonomous continuation ${pass}/${maxAutonomyPasses}...`);
            let continuationRaw = "";
            await stream({
              model: "iris-organizer:latest",
              prompt: [
                "You are Iris continuing work on a single user request.",
                "Decide whether the current draft fully completes the user's request.",
                "Output strictly one of:",
                "COMPLETE:<final user-facing answer only>",
                "CONTINUE:<improved user-facing answer that executes the next needed steps now; do not return only a plan>",
                "No extra labels, no analysis sections.",
                "",
                `User request:\n${text}`,
                "",
                `Current draft:\n${autonomousDraft}`,
              ].join("\n"),
              options: {
                num_ctx: plannerReviewNumCtx,
                num_keep: 24,
                num_predict: Math.max(700, Math.floor(organizerPredictBudget * 0.9)),
                temperature: 0.2,
                top_p: 0.9,
                top_k: 40,
                repeat_penalty: 1.06,
              },
              signal: controller.signal,
              onFirstToken: (first) => {
                continuationRaw += first;
              },
              onTokens: (delta) => {
                continuationRaw += delta;
              },
            });

            const normalized = continuationRaw.replace(/<\/?final>/gi, "").trim();
            if (!normalized) break;
            if (/^COMPLETE:/i.test(normalized)) {
              const next = sanitizeAssistantOutput(normalized.replace(/^COMPLETE:\s*/i, "").trim());
              if (next) autonomousDraft = next;
              break;
            }
            if (/^CONTINUE:/i.test(normalized)) {
              const next = sanitizeAssistantOutput(normalized.replace(/^CONTINUE:\s*/i, "").trim());
              if (!next || next === autonomousDraft) break;
              autonomousDraft = next;
              continue;
            }
            const fallback = sanitizeAssistantOutput(normalized);
            if (!fallback || fallback === autonomousDraft) break;
            autonomousDraft = fallback;
          }
          streamedText = autonomousDraft;
        }

        const iterationBudget = iterationBudgetForProfile(llmProfile);
        if (!hasImages && !quickMode && iterationBudget > 1 && streamedText.trim()) {
          let workingDraft = streamedText;
          for (let iter = 2; iter <= iterationBudget; iter++) {
            if (stoppedRef.current) break;
            setThinkingProgress(requestTabId, `Self-review pass ${iter}/${iterationBudget}...`);
            const reviewPrompt = [
              "You are performing an internal quality-control pass before finalizing a user response.",
              "Output strictly in one of these forms only:",
              "DONE",
              "REVISE:<final user-facing answer only>",
              "No analysis headings, no intent summaries, no commentary.",
              "",
              `User request:\n${text}`,
              "",
              `Current draft:\n${workingDraft}`,
            ].join("\n");

            let decision = "";
            await stream({
              model: "iris-organizer:latest",
              prompt: reviewPrompt,
              options: {
                num_ctx: plannerReviewNumCtx,
                num_keep: 24,
                num_predict: 600,
                temperature: 0.15,
                top_p: 0.9,
                top_k: 40,
                repeat_penalty: 1.06,
              },
              signal: controller.signal,
              onFirstToken: (first) => {
                decision += first;
              },
              onTokens: (delta) => {
                decision += delta;
              },
            });

            const trimmed = decision.replace(/<\/?final>/gi, "").trim();
            if (!trimmed || /^DONE\s*$/i.test(trimmed)) {
              break;
            }
            if (!/^REVISE:/i.test(trimmed)) {
              break;
            }
            const revised = sanitizeAssistantOutput(trimmed.replace(/^REVISE:\s*/i, "").trim());
            if (!revised) {
              break;
            }
            workingDraft = revised;
          }
          streamedText = workingDraft;
        }
      }

      // --- Artifact extraction and filename sniff ---
      fullText = streamedText;
      let deliveredText = sanitizeAssistantOutput(fullText);
      if (networkHits.length) {
        const sourcesBlock = networkHits
          .slice(0, 4)
          .map((h, i) => `- [${i + 1}] ${h.title || "Source"}${h.url ? ` - ${h.url}` : ""}`)
          .join("\n");
        deliveredText = `${deliveredText}\n\nSources consulted:\n${sourcesBlock}`;
      }
      const selfFailure = /(failed|error|unable|could not|denied)/i.test(deliveredText);
      if (lastTaskTags.length) {
        applyProficiencyDelta(lastTaskTags, selfFailure ? -0.6 : 0.25);
      }
      let artifacts = extractArtifacts(deliveredText);
      const filenameMatch = deliveredText.match(/(?:here's|file|save as|edit)\s+`([^`]+)`/i);
      if (filenameMatch && artifacts[0]) artifacts[0].filename = filenameMatch[1];
      const thinkingLog = buildThinkingLogForReply({
        tabId: requestTabId,
        plannerPath,
        plannerIntent: String(plannerV2?.primaryIntent || plannerV2?.primary_intent || "legacy"),
        plannerStrategy: String(plannerV2?.strategy || "legacy"),
        routeSummary: String(plannerV2?.routeSummary ?? plannerV2?.route_summary ?? plannerRouteSummary ?? ""),
        selectedProfile: String(plannerV2?.selectedThinkingProfile ?? plannerV2?.selected_thinking_profile ?? plannerSelectedProfile ?? ""),
        profileReason: String(plannerV2?.profileSelectionReason ?? plannerV2?.profile_selection_reason ?? plannerProfileReason ?? ""),
        plannerPhase: String(plannerV2?.plannerPhase ?? plannerV2?.planner_phase ?? plannerPhase ?? ""),
        plannerResumeHint: String(plannerV2?.plannerResumeHint ?? plannerV2?.planner_resume_hint ?? plannerResumeHint ?? ""),
        checkpointCount: Array.isArray(plannerV2?.plannerPhaseCheckpoints ?? plannerV2?.planner_phase_checkpoints)
          ? (plannerV2?.plannerPhaseCheckpoints ?? plannerV2?.planner_phase_checkpoints).length
          : plannerCheckpointCount,
        suggestedGodotVersion: plannerSuggestedGodotVersion,
        responseModel: model,
        prompt,
        workLogStartIndex: turnWorkLogStartIndex,
        actionTraceStartIndex: turnActionTraceStartIndex,
      });

      updateTabMessages(requestTabId, msgs => {
        const copy = [...msgs];
        for (let i = copy.length - 1; i >= 0; --i) {
          if (copy[i].role === "llm") {
            copy[i] = { ...copy[i], text: deliveredText, thinkingLog };
            break;
          }
        }
        return copy;
      });

      const now = Math.floor(Date.now() / 1000);
      const artifactsWithTs = artifacts.map((a: Artifact) => ({ ...a, ts: now }));
      const activeArtifactAfterReply = pickActiveArtifact(
        artifactsWithTs,
        memorySnapshot?.artifacts as Artifact[] | undefined
      );
      const lanesSerialized = serializeMemoryLanes(memoryLanes);

      setMemoryDebug({
        lastResolver: resolverUsed,
        plannerPath,
        plannerStrategy: String(plannerV2?.strategy || "legacy"),
        plannerIntent: String(plannerV2?.primaryIntent || plannerV2?.primary_intent || "legacy"),
        suggestedGodotVersion: plannerSuggestedGodotVersion,
        lastNumericAnchor: extractLastAssistantNumber(recentTranscript),
        activeArtifactLabel: activeArtifactAfterReply
          ? `${activeArtifactAfterReply.filename || "(unsaved snippet)"}${activeArtifactAfterReply.lang ? ` [${activeArtifactAfterReply.lang}]` : ""}`
          : "(none)",
        laneProject: memoryLanes.project,
        laneCoding: memoryLanes.coding,
        laneRecall: memoryLanes.recall,
        transcriptChars: (recentTranscript || "").length,
        updatedAt: now,
      });

      // If the user hit Stop, don't write memory
      if (stoppedRef.current) return;

      // Persist project-specific and universal dataweb logs when enabled.
      try {
        const enablePostTurnDatawebWrites = false;
        if (!enablePostTurnDatawebWrites) {
          throw new Error("post-turn dataweb writes disabled temporarily");
        }
        const ts = new Date().toISOString();
        const compactAssistant = deliveredText.replace(/\s+/g, " ").slice(0, 1400);
        const entry = `[${ts}]\nUser: ${text || "(image-only message)"}\nIris: ${compactAssistant}\n\n`;
        if (selectedProject?.datawebEnabled) {
          const prev = await withTimeout(
            invoke("read_project_dataweb", { projectId: selectedProject.id }) as Promise<string>,
            1200,
            "read_project_dataweb(save)"
          );
          const next = `${String(prev || "")}${entry}`.slice(-120000);
          await withTimeout(
            invoke("write_project_dataweb", { projectId: selectedProject.id, content: next }) as Promise<any>,
            1200,
            "write_project_dataweb"
          );
        }
        if (universalDatawebEnabled) {
          const prevUniversal = await withTimeout(
            invoke("read_universal_dataweb") as Promise<string>,
            1200,
            "read_universal_dataweb(save)"
          );
          const nextUniversal = `${String(prevUniversal || "")}${entry}`.slice(-180000);
          await withTimeout(
            invoke("write_universal_dataweb", { content: nextUniversal }) as Promise<any>,
            1200,
            "write_universal_dataweb"
          );
        }
      } catch (e) {
        console.warn("dataweb persistence failed (non-fatal)", e);
      }

      // Persist memory to disk first (desktop-safe, crash-resistant).
      // Summaries are updated in a background step after raw transcript is safely written.
      try {
        setThinkingProgress(requestTabId, "Saving memory...");
        const tabObj = tabs.find(t => t.id === requestTabId);
        const nowTs = Math.floor(Date.now() / 1000);
        // Build from in-memory UI messages only to avoid disk read/write contention.
        const uiMsgs = (tabObj?.messages || []).map((m: any) => ({
          role: m.role,
          text: m.text,
          time: (m as any).time ?? nowTs,
          ...(m?.thinkingLog ? { thinkingLog: m.thinkingLog } : {}),
        }));
        const baseMsgs = uiMsgs;

        const messagesForSnapshot: Array<{ role: 'user' | 'llm'; text: string; time: number; thinkingLog?: IrisMessageThinkingLog | null }> = [...baseMsgs];

        // Ensure last user message is present
        if (!messagesForSnapshot.length || messagesForSnapshot[messagesForSnapshot.length - 1].role !== 'user' ||
            messagesForSnapshot[messagesForSnapshot.length - 1].text !== userDisplayText) {
          messagesForSnapshot.push({ role: 'user', text: userDisplayText, time: nowTs, ...(allImageDataUrls.length ? { images: allImageDataUrls } : {}) } as any);
        }

        // Ensure last LLM message is present/updated
        if (!messagesForSnapshot.length || messagesForSnapshot[messagesForSnapshot.length - 1].role !== 'llm' ||
            messagesForSnapshot[messagesForSnapshot.length - 1].text !== deliveredText) {
          messagesForSnapshot.push({ role: 'llm', text: deliveredText, time: nowTs, thinkingLog });
        }

        const boundedSnapshotMessages = capSnapshotMessages(messagesForSnapshot);

        await withTimeout(persistSnapshot(requestTabId, {
          title: tabObj?.title ?? `Tab #${requestTabId}`,
          messages: boundedSnapshotMessages,
          associatedProjectId: tabProjectMap[requestTabId] ?? null,
          microSummary: microSummary ?? "",
          dialogueBullets: compiledDialogueBullets ?? "",
          summary: lanesSerialized,
          artifacts: artifactsWithTs ?? [],
          promptHistory: promptHistoryForTurn,
          last_updated: nowTs,
        }), 3200, "persistSnapshot(primary)");

        // Background summarization: non-blocking and non-fatal.
        const shouldRunBackgroundSummary = false;

        if (shouldRunBackgroundSummary) {
          setIsSummarizing(true);
          setThinkingModel("iris-summarizer");
          setThinkingStep("Summarizing in background...");
        }

        void (async () => {
          if (!shouldRunBackgroundSummary) {
            setIsSummarizing(false);
            return;
          }
          try {
            await ensureModel(SUMMARY_MODEL);

            const transcriptWithLatest = [
              recentTranscript || "",
              `User: ${text}`,
              `Iris: ${(deliveredText || "").slice(0, 4000)}`,
            ].filter(Boolean).join("\n");

            const boundedTranscript = transcriptWithLatest.length > 9000
              ? transcriptWithLatest.slice(transcriptWithLatest.length - 9000)
              : transcriptWithLatest;

            const microSummaryPrompt = `
Current rolling memory summary:
${microSummary || "(empty)"}

Current memory lanes:
${lanesSerialized}

Recent transcript:
${boundedTranscript || "(empty)"}

Latest exchange:
User: ${text}
Iris: ${(deliveredText || "").slice(0, 4000)}

Update the rolling memory summary in 1-2 sentences.
Preserve important facts, prior values, user preferences, unresolved tasks, and references that future turns may depend on.
Do not discard earlier useful context just because a new message arrived.
`;

            const projectSummaryPrompt = `
Current project summary:
${memorySnapshot?.summary || lanesSerialized || "(empty)"}

Current compressed notes:
${compiledDialogueBullets || "(empty)"}

Recent transcript:
${boundedTranscript || "(empty)"}

Latest exchange:
User: ${text}
Iris: ${(deliveredText || "").slice(0, 4000)}

Return an updated project summary that preserves ongoing context and prior important facts.
Keep lane sections in this exact format with concise content:
[PROJECT]
...
[CODING]
...
[RECALL]
...
`;

            const dialogueBulletsPrompt = `
Current compressed notes:
${compiledDialogueBullets || "(empty)"}

Recent transcript:
${boundedTranscript || "(empty)"}

Latest exchange:
User: ${text}
Iris: ${(deliveredText || "").slice(0, 4000)}

Update the notes into <=6 bullets, preserving names, files, decisions, remembered values, and unresolved tasks.
`;

            const { microSummary: newMicroSummary, projectSummary: newProjectSummary, dialogueBullets: newDialogueBullets } =
              await withTimeout(
                summarizeExchange({ model: SUMMARY_MODEL, microSummaryPrompt, projectSummaryPrompt, dialogueBulletsPrompt }),
                7000,
                "summarizeExchange"
              );

            if (stoppedRef.current) return;

            const refreshedLanes = buildMemoryLanes({
              transcript: transcriptWithLatest,
              microSummary: newMicroSummary || microSummary || "",
              dialogueBullets: newDialogueBullets || compiledDialogueBullets || "",
              summary: newProjectSummary || lanesSerialized || "",
              activeArtifact: activeArtifactAfterReply,
            });

            await withTimeout(persistSnapshot(requestTabId, {
              title: tabObj?.title ?? `Tab #${requestTabId}`,
              messages: boundedSnapshotMessages,
              associatedProjectId: tabProjectMap[requestTabId] ?? null,
              microSummary: newMicroSummary || microSummary || "",
              dialogueBullets: newDialogueBullets || compiledDialogueBullets || "",
              summary: serializeMemoryLanes(refreshedLanes),
              artifacts: artifactsWithTs ?? [],
              promptHistory: promptHistoryForTurn,
              last_updated: Math.floor(Date.now() / 1000),
            }), 3200, "persistSnapshot(background)");

            setMemoryDebug((prev) => ({
              ...prev,
              laneProject: refreshedLanes.project,
              laneCoding: refreshedLanes.coding,
              laneRecall: refreshedLanes.recall,
              updatedAt: Math.floor(Date.now() / 1000),
            }));
          } catch (e) {
            console.warn("[background summarize] failed (non-fatal):", e);
          } finally {
            setIsSummarizing(false);
          }
        })();
        setPendingImages([]);
      } catch (e) {
        console.warn("[persistSnapshot] failed (non-fatal):", e);
      } finally {
        setIrisStatus("idle");
        setThinkingStep("");
        setRespondingTab(null);
      }

    } catch (err: any) {
      setThinking(false);
      setIsGenerating(false);
      setIrisStatus("idle");
      setThinkingStep("");
      setRespondingTab(null);
      setIsSummarizing(false);

      updateTabMessages(requestTabId, msgs => [
        ...msgs,
        { role: "llm", text: `[Error: ${err?.message || err}]` }
      ]);
    } finally {
      setThinking(false);
      setThinkingModel(null);
      setIsGenerating(false);
      setThinkingStep("");
      abortController.current = null;
    }
  }

  function handleStop(e: React.FormEvent) {
    e.preventDefault();
    
    // MAC-W2A: Set pending state immediately for UI feedback
    setStopPendingAction("stopping");
    
    if (useRustEngine && activeRustRequestRef.current !== null) {
      setRustEngineStatus("Stopping agent; saving progress...");
      const tabId = activeRustRequestRef.current;
      // Sprint 4C-3: Unbreakable Stop — always call cancel_agent_turn, and if it
      // returns false (no active run in Rust) or throws, force-reset frontend state
      // so clicking Stop ALWAYS unblocks the UI.
      invoke<boolean>("cancel_agent_turn", { tabId })
        .then((cancelled) => {
          setStopPendingAction(null); // Clear pending on success
          if (!cancelled) {
            // Rust had NO active run for this tab — force-reset so UI never hangs.
            setRustEngineStatus("Agent had no active run; resetting UI.");
            setIsGenerating(false);
            setRespondingTab(null);
            setIrisStatus("idle");
            setThinkingStep("");
            activeRustRequestRef.current = null;
          } else {
            // MAC-W1B-1: cancel returned true — arm failsafe in case UI gets stuck.
            armStopFallbackTimer(tabId);
          }
        })
        .catch((error) => {
          setStopPendingAction(null); // Clear pending on error too
          // cancel_agent_turn threw — force-reset so UI never hangs.
          setRustEngineStatus(`Cancel failed (${String(error)}); resetting UI.`);
          setIsGenerating(false);
          setRespondingTab(null);
          setIrisStatus("idle");
          setThinkingStep("");
          activeRustRequestRef.current = null;
        });
      return;
    }
    // mark stopped so in-flight async work can bail early
    stoppedRef.current = true;
    if (abortController.current) {
      abortController.current.abort();
      setIsGenerating(false);
      setIrisStatus("idle");
      setThinkingStep("");
      setRespondingTab(null);
      setIsSummarizing(false);
    }
  }

  useEffect(() => {
    if (!thinking) {
      setThinkingSeconds(0);
      return;
    }
    const id = setInterval(() => {
      setThinkingSeconds((s) => s + 1);
    }, 1000);
    return () => clearInterval(id);
  }, [thinking]);

  async function handleNewTab() {
    if (menuLocked) return;
    // MAC-W2D-2: toast when chat tab limit reached (utility macro-tabs are never blocked).
    if (!canAddChatTab) {
      showRuntimeToast(`Chat tab limit (${maxChatTabs}) reached — adjust in Settings → General`);
      return;
    }

    // MAC-W2C: arm pending-focus so the composer auto-focuses after this new tab becomes active.
    pendingComposerFocusRef.current = true;

    const utilityIdx = tabs.findIndex(tab => tab.type !== "chat");
    const newId = nextTabId(tabs);
    const labelNumber = nextChatLabelNumber(tabs);
    const newTab: Tab = { id: newId, title: `Tab #${labelNumber}`, type: "chat", messages: [], promptHistory: [] };

    if (utilityIdx === -1) {
      setTabs([...tabs, newTab]);
      setActiveTab(newId);
    } else {
      const newTabs = [...tabs];
      newTabs.splice(utilityIdx, 0, newTab);
      setTabs(newTabs);
      setActiveTab(newId);
    }
    // Persist an initial empty snapshot for the new tab
    try {
      await persistSnapshot(newId, {
        title: newTab.title,
        messages: [],
        associatedProjectId: null,
        microSummary: "",
        dialogueBullets: "",
        summary: "",
        artifacts: [],
        promptHistory: [],
        last_updated: Math.floor(Date.now() / 1000)
      });
    } catch {}
  }

  // MAC-6: Duplicate the active chat tab — carry over only opted-in fields via
  // buildDuplicatedTabPayload (never live step counters, Evidence traces, or loop-guard state).
  async function handleDuplicateTab(sourceTab: Tab) {
    if (menuLocked) return;
    // MAC-W2D-2: toast when chat tab limit reached.
    if (!canAddChatTab) {
      showRuntimeToast(`Chat tab limit (${maxChatTabs}) reached — adjust in Settings → General`);
      return;
    }
    if (sourceTab.type !== "chat") return;

    // MAC-W2C: arm pending-focus so the composer auto-focuses after this duplicated tab becomes active.
    pendingComposerFocusRef.current = true;

    const carryOver = duplicateTabCarryOverRef.current;
    const payload = buildDuplicatedTabPayload({
      sourceMessages: sourceTab.messages || [],
      sourceProjectId: tabProjectMap[sourceTab.id] ?? null,
      sourceRoleOverride: tabRoleOverrides[sourceTab.id],
      sourceNetworkAllowed: networkEnabledRef.current,
      sourceSummary: "",
      sourceTaskNotes: "",
      carryOver,
    });

    const utilityIdx = tabs.findIndex(tab => tab.type !== "chat");
    const newId = nextTabId(tabs);
    const labelNumber = nextChatLabelNumber(tabs);
    const newTab: Tab = {
      id: newId,
      title: `Tab #${labelNumber}`,
      type: "chat",
      messages: Array.isArray(payload.messages) ? normalizeMessages(payload.messages as any[]) : [],
      promptHistory: [],
    };

    if (utilityIdx === -1) {
      setTabs([...tabs, newTab]);
    } else {
      const newTabs = [...tabs];
      newTabs.splice(utilityIdx, 0, newTab);
      setTabs(newTabs);
    }
    setActiveTab(newId);

    // Carry over the opted-in project linkage + role overrides
    if (carryOver.project && payload.projectId) {
      await persistTabProjectAssociation(newId, String(payload.projectId));
    }
    if (carryOver.overrides && payload.roleOverride) {
      setTabRoleOverrides((prev) => ({ ...prev, [newId]: payload.roleOverride as any }));
    }

    // Persist the duplicated snapshot under the new tab id
    try {
      await persistSnapshot(newId, {
        title: newTab.title,
        messages: newTab.messages || [],
        associatedProjectId: carryOver.project ? (payload.projectId as string) ?? null : null,
        microSummary: "",
        dialogueBullets: "",
        summary: carryOver.summary ? String(payload.summary || "") : "",
        artifacts: [],
        promptHistory: [],
        last_updated: Math.floor(Date.now() / 1000),
      });
    } catch {}
  }

  // Step 1.2: Settings, Workspace, and Runtimes are three completely separate
  // top-level macrotabs, each with its own independent child-tab state so
  // switching tabs never leaks content across macrotabs.
  const [settingsTab, setSettingsTab] = useState<SettingsChildTab>("General");
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceChildTab>("Projects");
  const [lastCreatedProjectName, setLastCreatedProjectName] = useState<string | null>(null);

  // Open-or-focus helper: opens the macrotab as its own closeable tab in the
  // top tab bar (or focuses it if already open) without touching any other
  // open macrotab. `subTab` deep-links to a specific child tab.
  function openMacrotab(macrotab: MacrotabType, subTab?: SettingsChildTab | WorkspaceChildTab) {
    if (menuLocked) return;
    if (macrotab === "settings") setSettingsTab(sanitizeChildTabForMacrotab("settings", subTab) as SettingsChildTab);
    if (macrotab === "workspace") setWorkspaceTab(sanitizeChildTabForMacrotab("workspace", subTab) as WorkspaceChildTab);
    const existing = tabs.find(tab => tab.type === macrotab);
    if (existing) {
      if (tabs[tabs.length - 1].id !== existing.id) {
        setTabs([
          ...tabs.filter(tab => tab.id !== existing.id),
          existing
        ]);
      }
      setActiveTab(existing.id);
      return;
    }
    if (tabs.length >= 10) return;
    const newId = nextTabId(tabs);
    const title = macrotab === "settings" ? "Settings" : macrotab === "workspace" ? "Workspace" : (macrotab as string) === "companion" ? "Companion" : "Runtimes";
    setTabs([...tabs, { id: newId, title, type: macrotab }]);
    setActiveTab(newId);
  }

  function openSettingsTab(subTab?: SettingsChildTab) {
    openMacrotab("settings", subTab);
  }

  function openWorkspaceTab(subTab?: WorkspaceChildTab) {
    openMacrotab("workspace", subTab);
  }

  function openRuntimesTab() {
    openMacrotab("runtimes");
  }

  function openCompanionTab() {
    openMacrotab("companion" as MacrotabType);
  }

  // C-1: Hydrate companion profile from disk on startup (safe fallback when offline/mocked)
  useEffect(() => {
    void (async () => {
      try {
        const profile = await invoke<{ companionName: string; personaPrompt: string; completionSoundEnabled: boolean; avatars: Record<string, string> }>("get_companion_profile", {});
        setCompanionName(profile.companionName || "Iris");
        setCompanionPersonaPrompt(profile.personaPrompt || "");
        setCompanionCompletionSound(profile.completionSoundEnabled ?? true);
        setCompanionAvatars(profile.avatars || {});
        setAssistantName(profile.companionName || "Iris");
      } catch {
        // Offline/mocked: keep defaults
      }
    })();
  }, []);

  // C-1: Persist companion profile fields (name, persona, chime) to disk
  async function persistCompanionProfile(name: string, persona: string, sound: boolean) {
    try {
      await invoke("save_companion_profile", { companionName: name, personaPrompt: persona, completionSoundEnabled: sound });
      setCompanionSavedHint("Saved");
      setTimeout(() => setCompanionSavedHint(undefined), 2000);
    } catch (err) {
      showRuntimeToast(`Failed to save companion profile: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function handlePersonaBlur() {
    void persistCompanionProfile(companionName, companionPersonaPrompt, companionCompletionSound);
  }

  function handleSaveCompanion() {
    setAssistantName(companionName);
    void persistCompanionProfile(companionName, companionPersonaPrompt, companionCompletionSound);
  }


  // MAC-UX-CHIME: Handle custom chime change - persist to localStorage
  function handleCustomChimeChange(dataUrl: string | null) {
    setCompanionCustomChime(dataUrl);
    try {
      if (dataUrl) {
        localStorage.setItem("iris-companion-custom-chime", dataUrl);
      } else {
        localStorage.removeItem("iris-companion-custom-chime");
      }
    } catch {
      // Silently ignore storage failures
    }
  }

  // MAC-UX-CHIME: Load custom chime from localStorage on mount
  useEffect(() => {
    try {
      const storedChime = localStorage.getItem("iris-companion-custom-chime");
      if (storedChime) {
        setCompanionCustomChime(storedChime);
      }
    } catch {
      // Silently ignore storage errors
    }
  }, []);

  // MAC-W2B: Load paired devices on mount and whenever opening Workspace -> Devices.
  useEffect(() => {
    void invoke("list_paired_devices").then((devices) => {
      setPairedDevices(normalizePeerDevicesFromBackend(devices));
    }).catch(() => {
      // Silently ignore errors — panel will show empty state.
    });
  }, [workspaceTab]);

  // MAC-W3A: Poll peer heartbeats while Workspace -> Devices or chat Devices popover is open.
  usePeerHeartbeatPolling(
    tabs.find((t) => t.id === activeTab) ?? null,
    workspaceTab,
    chatDevicesPanelOpen,
    setPeerCards
  );

  // C-1: Handle avatar change — persist to disk via save_companion_avatar / delete_companion_avatar
  async function handleCompanionAvatarChange(state: CompanionAvatarState, dataUrl: string | null) {
    try {
      if (dataUrl) {
        await invoke("save_companion_avatar", { state, dataUrl });
      } else {
        await invoke("delete_companion_avatar", { state });
      }
      // Re-hydrate avatars from the returned profile
      const profile = await invoke<{ avatars: Record<string, string> }>("get_companion_profile", {});
      setCompanionAvatars(profile.avatars || {});
    } catch {
      // Silently ignore
    }
  }

  // Load codebase index status when the Workspace -> Repos tab is open.
  useEffect(() => {
    if (workspaceTab !== "Repos" || repoStore.repos.length === 0) return;
    void (async () => {
      try {
        const status = await invoke<{ totalChunks: number; connected: boolean; detail: string }> ("get_codebase_index_status", {});
        const next: Record<string, { totalChunks: number; repoChunks: number; detail: string; connected: boolean }> = {};
        for (const repo of repoStore.repos) {
          const repoStatus = await invoke<{ totalChunks: number; repoChunks: number; detail: string; connected: boolean }> ("get_codebase_index_status", { repoId: repo.id });
          next[repo.id] = { totalChunks: status.totalChunks, repoChunks: repoStatus.repoChunks, detail: repoStatus.detail, connected: repoStatus.connected };
        }
        setCodebaseIndexStatus(next);
      } catch {
        // Silently ignore; status will remain "unknown"
      }
    })();
  }, [workspaceTab, repoStore.repos.length]);

  function handleToolsCenter() {
    if (menuLocked) return;
    const existingToolsTab = tabs.find(tab => tab.type === "tools");
    if (existingToolsTab) {
      if (tabs[tabs.length - 1].id !== existingToolsTab.id) {
        setTabs([
          ...tabs.filter(tab => tab.id !== existingToolsTab.id),
          existingToolsTab
        ]);
      }
      setActiveTab(existingToolsTab.id);
    } else {
      if (tabs.length >= 10) return;
      const newId = nextTabId(tabs);
      const newToolsTab: Tab = { id: newId, title: "Tools Center", type: "tools" };
      setTabs([...tabs, newToolsTab]);
      setActiveTab(newId);
    }
  }

  function handleAgentStats() {
    if (menuLocked) return;
    const existingStatsTab = tabs.find(tab => tab.type === "agent-stats");
    if (existingStatsTab) {
      if (tabs[tabs.length - 1].id !== existingStatsTab.id) {
        setTabs([
          ...tabs.filter(tab => tab.id !== existingStatsTab.id),
          existingStatsTab
        ]);
      }
      setActiveTab(existingStatsTab.id);
    } else {
      if (tabs.length >= 10) return;
      const newId = nextTabId(tabs);
      const newStatsTab: Tab = { id: newId, title: "Agent Stats", type: "agent-stats" };
      setTabs([...tabs, newStatsTab]);
      setActiveTab(newId);
    }
  }

  async function handleClose() {
    if (window.__TAURI__?.invoke) {
      await window.__TAURI__?.invoke("close_window");
    }
  }

  async function handleOpenModelfiles() {
    try {
      await invoke("open_modelfiles_folder");
    } catch (e: any) {
      alert("Failed to open modelfiles folder: " + (e?.message || e));
    }
  }

  async function handleApplyModelsAndRestart() {
    try {
      setThinking(false);
      setIsGenerating(false);
      setIsSummarizing(false);
      setIrisStatus("idle");
      setThinkingStep("");
      setRespondingTab(null);
      await invoke("set_setup_flags", { args: { modelsVerified: false, modelProfile: llmProfile } });
      await invoke("restart_app");
    } catch (e: any) {
      alert("Failed to apply model changes: " + (e?.message || e));
    }
  }

  useEffect(() => {
    try {
      const rawHistory = localStorage.getItem(MODEFILE_HISTORY_STORAGE_KEY);
      if (rawHistory) {
        const parsed = JSON.parse(rawHistory);
        if (parsed && typeof parsed === "object") {
          setModelfileHistory(parsed as Record<string, ModelfileSnapshot[]>);
        }
      }
    } catch {}
    try {
      const rawLog = localStorage.getItem(MODEFILE_CHANGELOG_STORAGE_KEY);
      if (rawLog) {
        const parsed = JSON.parse(rawLog);
        if (parsed && typeof parsed === "object") {
          modelfileChangeLogRef.current = parsed as Record<string, ModelfileChangeEntry[]>;
        }
      }
    } catch {}
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(MODEFILE_HISTORY_STORAGE_KEY, JSON.stringify(modelfileHistory));
    } catch {}
  }, [modelfileHistory]);

  useEffect(() => {
    const onBeforeUnload = () => {
      for (const filename of modelfileFilenames) {
        const snap = currentModelfileSnapshot(filename, "session-close");
        const currentHash = modelfileHash(snap);
        const baselineHash = modelfileBaselineHashRef.current[filename] || "";
        const changed = baselineHash !== currentHash;
        appendModelfileChangeLog(filename, "session_close", changed ? "changed" : "unchanged");
      }
      try {
        localStorage.setItem(MODEFILE_HISTORY_STORAGE_KEY, JSON.stringify(modelfileHistory));
        localStorage.setItem(MODEFILE_CHANGELOG_STORAGE_KEY, JSON.stringify(modelfileChangeLogRef.current));
      } catch {}
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [modelfileFilenames, modelfileHistory, modelfileDatas, modelfileEdits, modelfileFromEdits]);

  useEffect(() => {
    if (settingsTab !== "LLMs" || modelfileLoadedRef.current) return;
    let cancelled = false;

    (async () => {
      try {
        setModelfileLoadError(null);
        const listed = await invoke<string[]>("list_modelfiles");
        const preferredOrder = [
          "modelfile_organizer.txt",
          "modelfile_coder.txt",
          "modelfile_summarizer.txt",
          "modelfile_vision.txt",
        ];

        const normalized = Array.isArray(listed) ? listed : [];
        const ordered = [
          ...preferredOrder.filter((name) => normalized.includes(name)),
          ...normalized.filter((name) => !preferredOrder.includes(name)),
        ];

        const rows = await Promise.all(
          ordered.map(async (filename) => {
            const paramRow = await invoke<any>("read_modelfile_params", { filename });
            let fullRow: any = null;
            try {
              fullRow = await invoke<any>("read_modelfile_data", { filename });
            } catch {
              fullRow = null;
            }
            return {
              filename: String(fullRow?.filename ?? paramRow?.filename ?? filename),
              displayName: String(fullRow?.displayName ?? fullRow?.display_name ?? filename),
              nickname: String(fullRow?.nickname ?? fullRow?.displayName ?? fullRow?.display_name ?? filename),
              fromModel: String(paramRow?.fromModel ?? paramRow?.from_model ?? fullRow?.fromModel ?? fullRow?.from_model ?? ""),
              systemPrompt: String(fullRow?.systemPrompt ?? fullRow?.system_prompt ?? ""),
              params: Array.isArray(paramRow?.params)
                ? paramRow.params.map((p: any) => ({ key: String(p?.key ?? ""), value: String(p?.value ?? "") }))
                : [],
            } as ModelfileDataFE;
          })
        );

        if (cancelled) return;

        const dataMap: Record<string, ModelfileDataFE> = {};
        const paramsMap: Record<string, ModelfileParamFE[]> = {};
        const fromMap: Record<string, string> = {};
        const baselineHashMap: Record<string, string> = {};
        const cleanFlags: Record<string, boolean> = {};
        for (const row of rows) {
          dataMap[row.filename] = row;
          paramsMap[row.filename] = row.params.map((p) => ({ ...p }));
          fromMap[row.filename] = row.fromModel;
          baselineHashMap[row.filename] = modelfileHash({
            fromModel: row.fromModel,
            params: row.params,
            systemPrompt: row.systemPrompt,
            nickname: row.nickname,
          });
          cleanFlags[row.filename] = false;
          appendModelfileChangeLog(row.filename, "session_open", "loaded");
        }

        setModelfileDatas(dataMap);
        setModelfileEdits(paramsMap);
        setModelfileFromEdits(fromMap);
        setModelfileDirty(cleanFlags);
        setModelfileSavedStatus(cleanFlags);
        modelfileBaselineHashRef.current = baselineHashMap;
        setModelfileFilenames(ordered);
        if (ordered.length > 0) setModelfileSubTab(ordered[0]);
        modelfileLoadedRef.current = true;
      } catch (err: any) {
        if (!cancelled) {
          setModelfileLoadError(err?.message || String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [settingsTab]);

  function updateModelfileParam(filename: string, key: string, nextValue: string) {
    recordModelfileStep(filename, `param:${key}`);
    // Sanitize numeric params: strip commas and whitespace before storing
    let sanitized = nextValue;
    if (/^(num_|top_|repeat_)/i.test(key)) {
      sanitized = nextValue.replace(/[,\s]/g, "");
    }
    setModelfileEdits((prev) => ({
      ...prev,
      [filename]: (prev[filename] || []).map((p) => (p.key === key ? { ...p, value: sanitized } : p)),
    }));
    markModelfileDirtyState(filename);
  }

  async function saveModelfile(filename: string, opts?: { systemPrompt?: string; nickname?: string }) {
    const params = modelfileEdits[filename] || [];
    const fromModel = (modelfileFromEdits[filename] || "").trim();
    if (!fromModel) {
      alert("FROM model cannot be empty.");
      return;
    }
    try {
      setModelfileSaving((prev) => ({ ...prev, [filename]: true }));
      const hasExtendedFields = typeof opts?.systemPrompt === "string" || typeof opts?.nickname === "string";
      if (hasExtendedFields) {
        await invoke("save_modelfile_data", {
          args: {
            filename,
            fromModel,
            params,
            systemPrompt: opts?.systemPrompt,
            nickname: opts?.nickname,
          },
        });
      } else {
        await invoke("save_modelfile_params", {
          args: {
            filename,
            fromModel,
            params,
          },
        });
      }

      setModelfileDatas((prev) => {
        const current = prev[filename];
        if (!current) return prev;
        return {
          ...prev,
          [filename]: {
            ...current,
            nickname: opts?.nickname ?? current.nickname,
            displayName: opts?.nickname ?? current.displayName,
            fromModel,
            systemPrompt: opts?.systemPrompt ?? current.systemPrompt,
            params: params.map((p) => ({ ...p })),
          },
        };
      });
      const savedSnapshot: ModelfileSnapshot = {
        fromModel,
        params: params.map((p) => ({ ...p })),
        systemPrompt: String(opts?.systemPrompt ?? modelfileDatas[filename]?.systemPrompt ?? ""),
        nickname: String(opts?.nickname ?? modelfileDatas[filename]?.nickname ?? ""),
        ts: Math.floor(Date.now() / 1000),
        reason: "save",
      };
      modelfileBaselineHashRef.current = {
        ...modelfileBaselineHashRef.current,
        [filename]: modelfileHash(savedSnapshot),
      };
      setModelfileDirty((prev) => ({ ...prev, [filename]: false }));
      setModelfileSavedStatus((prev) => ({ ...prev, [filename]: true }));
      appendModelfileChangeLog(filename, "save", "Saved modelfile");
      setModelfileLoadError(null);
    } catch (err: any) {
      alert("Failed to save modelfile: " + (err?.message || String(err)));
    } finally {
      setModelfileSaving((prev) => ({ ...prev, [filename]: false }));
    }
  }

  async function addCustomModel() {
    const nickname = window.prompt("Nickname for the new model:", "Custom Model")?.trim();
    if (!nickname) return;
    const fileBase = nickname.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "custom_model";
    const filename = `modelfile_${fileBase}.txt`;
    try {
      await invoke("create_custom_modelfile", { filename, nickname });
      const row = await invoke<any>("read_modelfile_data", { filename });
      const loaded: ModelfileDataFE = {
        filename: String(row?.filename ?? filename),
        displayName: String(row?.displayName ?? row?.display_name ?? nickname),
        nickname: String(row?.nickname ?? nickname),
        fromModel: String(row?.fromModel ?? row?.from_model ?? ""),
        systemPrompt: String(row?.systemPrompt ?? row?.system_prompt ?? ""),
        params: Array.isArray(row?.params) ? row.params.map((p: any) => ({ key: String(p?.key ?? ""), value: String(p?.value ?? "") })) : [],
      };
      setModelfileDatas((prev) => ({ ...prev, [filename]: loaded }));
      setModelfileEdits((prev) => ({ ...prev, [filename]: loaded.params.map((p) => ({ ...p })) }));
      setModelfileFromEdits((prev) => ({ ...prev, [filename]: loaded.fromModel }));
      setModelfileDirty((prev) => ({ ...prev, [filename]: false }));
      setModelfileSavedStatus((prev) => ({ ...prev, [filename]: false }));
      modelfileBaselineHashRef.current = {
        ...modelfileBaselineHashRef.current,
        [filename]: modelfileHash({
          fromModel: loaded.fromModel,
          params: loaded.params,
          systemPrompt: loaded.systemPrompt,
          nickname: loaded.nickname,
        }),
      };
      appendModelfileChangeLog(filename, "create", "Created custom modelfile");
      setModelfileFilenames((prev) => (prev.includes(filename) ? prev : [...prev, filename]));
      setModelfileSubTab(filename);

      const custom = [...modelConfig.customModels, { id: makeId("custom_model"), filename, nickname: loaded.nickname, enabled: true, note: "" }];
      await persistModelConfig({ ...modelConfig, customModels: custom });
    } catch (err: any) {
      alert("Failed to create custom model: " + (err?.message || String(err)));
    }
  }

  async function removeCustomModel(modelId: string) {
    const model = modelConfig.customModels.find((m) => m.id === modelId);
    if (!model) return;
    const proceed = await askCenteredConfirm({
      title: "Remove Custom Model",
      message: `Remove custom model \"${model.nickname || model.filename}\"?`,
      confirmLabel: "Remove",
      cancelLabel: "Cancel",
    });
    if (!proceed) return;
    try {
      await invoke("delete_custom_modelfile", { filename: model.filename });
      const custom = modelConfig.customModels.filter((m) => m.id !== modelId);
      await persistModelConfig({ ...modelConfig, customModels: custom });

      setModelfileDatas((prev) => {
        const next = { ...prev };
        delete next[model.filename];
        return next;
      });
      setModelfileEdits((prev) => {
        const next = { ...prev };
        delete next[model.filename];
        return next;
      });
      setModelfileFromEdits((prev) => {
        const next = { ...prev };
        delete next[model.filename];
        return next;
      });
      setModelfileDirty((prev) => {
        const next = { ...prev };
        delete next[model.filename];
        return next;
      });
      setModelfileSavedStatus((prev) => {
        const next = { ...prev };
        delete next[model.filename];
        return next;
      });
      setModelfileHistory((prev) => {
        const next = { ...prev };
        delete next[model.filename];
        return next;
      });
      appendModelfileChangeLog(model.filename, "delete", "Deleted custom modelfile");
      setModelfileFilenames((prev) => prev.filter((n) => n !== model.filename));
      if (modelfileSubTab === model.filename) {
        setModelfileSubTab("modelfile_organizer.txt");
      }
    } catch (err: any) {
      alert("Failed to remove custom model: " + (err?.message || String(err)));
    }
  }

  async function appendPendingImages(files: File[]) {
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    if (!imageFiles.length) return;
    try {
      const rows = await Promise.all(
        imageFiles.slice(0, 4).map(async (file) => ({
          id: makeId("img"),
          name: file.name || "image",
          mimeType: file.type || "image/png",
          dataUrl: await fileToDataUrl(file),
        }))
      );
      setPendingImages((prev) => [...prev, ...rows].slice(0, 4));
    } catch (err) {
      console.warn("Failed to read pasted/dropped image", err);
    }
  }

  function removePendingImage(imageId: string) {
    setPendingImages((prev) => prev.filter((img) => img.id !== imageId));
  }

  // Resize image based on profile and return as data URL
  async function resizeImageForVision(dataUrl: string, profile: LlmProfile, gpuAvailable?: boolean): Promise<string> {
    let maxSize = 
      profile === "Minimal" || profile === "Low" ? 448 :
      profile === "Medium" ? 560 :
      profile === "MediumHigh" ? 672 :
      profile === "High" || profile === "Ultra" ? 768 : 672;
    
    // If GPU is not available and on low profile, further reduce size for CPU efficiency
    if (!gpuAvailable && (profile === "Low" || profile === "Minimal")) {
      maxSize = Math.floor(maxSize * 0.75); // Reduce by 25% if CPU-only
    }

    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        let width = img.width;
        let height = img.height;

        if (width > height) {
          if (width > maxSize) {
            height = Math.round((height * maxSize) / width);
            width = maxSize;
          }
        } else {
          if (height > maxSize) {
            width = Math.round((width * maxSize) / height);
            height = maxSize;
          }
        }

        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height);
        }
        resolve(canvas.toDataURL("image/jpeg", 0.85));
      };
      img.onerror = () => resolve(dataUrl); // Return original on error
      img.src = dataUrl;
    });
  }

  async function handleChatPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const imageFiles = Array.from(e.clipboardData.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => !!file);
    const raw = e.clipboardData.getData("text");

    if (!imageFiles.length) {
      if (!raw) return;
      e.preventDefault();
      let norm = raw.replace(/\r\n/g, "\n");
      norm = norm.replace(/[ \t]+$/gm, "");
      norm = norm.replace(/\n{3,}/g, "\n\n");
      norm = norm.replace(/\n+$/, "\n");
      const el = e.currentTarget;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      setInput(prev => {
        const next = prev.slice(0, start) + norm + prev.slice(end);
        queueMicrotask(() => {
          const pos = start + norm.length;
          el.selectionStart = el.selectionEnd = pos;
          if (inputRef.current) {
            inputRef.current.style.height = "auto";
            const single = 24, maxH = single * 8;
            inputRef.current.style.height = Math.min(inputRef.current.scrollHeight, maxH) + "px";
          }
        });
        return next;
      });
      return;
    }

    e.preventDefault();
    await appendPendingImages(imageFiles);
    if (raw) {
      const el = e.currentTarget;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      setInput(prev => prev.slice(0, start) + raw + prev.slice(end));
    }
  }

  async function handleChatDrop(e: React.DragEvent<HTMLFormElement>) {
    e.preventDefault();
    setChatDragActive(false);
    const files = Array.from(e.dataTransfer.files || []);
    await appendPendingImages(files);
  }

  async function handleCloseTab(tabId: number) {
    const tabObj = tabs.find(t => t.id === tabId);
    if (tabObj?.type === "settings" || tabObj?.type === "workspace" || tabObj?.type === "runtimes" || tabObj?.type === "tools" || tabObj?.type === "agent-stats" || tabObj?.type === "companion") {
      setTabs(prevTabs => {
        const idx = prevTabs.findIndex(tab => tab.id === tabId);
        const newTabs = prevTabs.filter(tab => tab.id !== tabId);
        if (tabId === activeTab && newTabs.length > 0) {
          const newIdx = Math.max(0, idx - 1);
          setActiveTab(newTabs[newIdx].id);
        }
        return newTabs;
      });
      return;
    }

    // Sprint 4C-3: If closing a tab that currently matches respondingTab, cancel that
    // tab's agent run and reset generation state cleanly instead of leaving "Busy in
    // another tab" stuck forever.
    if (useRustEngine && respondingTab === tabId && activeRustRequestRef.current === tabId) {
      try {
        await invoke("cancel_agent_turn", { tabId });
      } catch {
        // Ignore cancel errors on tab close — we are force-resetting anyway.
      }
      setIsGenerating(false);
      setRespondingTab(null);
      setIrisStatus("idle");
      setThinkingStep("");
      activeRustRequestRef.current = null;
    }

    let backendOk = false;
    try {
      const nowTs = Math.floor(Date.now() / 1000);
      const snapshotPayload = {
        tab_id: tabId,
        title: tabObj?.title ?? `Tab #${tabId}`,
        messages: (tabObj?.messages || []).map((m: any) => ({
          role: m.role,
          text: m.text,
          time: (m?.time ?? nowTs),
        })),
        associatedProjectId: tabProjectMap[tabId] ?? null,
        microSummary: "",
        dialogueBullets: "",
        summary: "",
        artifacts: [],
        promptHistory: tabObj?.promptHistory ?? [],
        last_updated: nowTs,
      };

      const attempts: any[] = [
        { tabId: tabId, snapshot: snapshotPayload },
        { tab_id: tabId, snapshot: snapshotPayload },
        { args: { tabId: tabId, snapshot: snapshotPayload } },
        { args: { tab_id: tabId, snapshot: snapshotPayload } },
      ];
      for (const payload of attempts) {
        try {
          await invoke("close_tab_and_snapshot", payload);
          backendOk = true;
          break;
        } catch {}
      }
    } catch (e) {
      console.warn("close_tab_and_snapshot failed; closing UI anyway:", e);
    }

    // Always update UI (optimistic close)
    setTabs(prevTabs => {
      const idx = prevTabs.findIndex(tab => tab.id === tabId);
      let newTabs = prevTabs.filter(tab => tab.id !== tabId);

      // keep utility pages (Settings/Tools Center) pinned to the right
      const utilityTabs = newTabs.filter(t => t.type !== "chat");
      if (utilityTabs.length) {
        newTabs = [...newTabs.filter(t => t.type === "chat"), ...utilityTabs];
      }

      if (tabId === activeTab && newTabs.length > 0) {
        const newIdx = Math.max(0, idx - 1);
        setActiveTab(newTabs[newIdx].id);
      }
      return newTabs;
    });

    // No browser localStorage fallback: desktop app uses backend snapshots only.
  }


  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (
        taskbarRef.current &&
        !taskbarRef.current.contains(e.target as Node)
      ) {
        setOpenMenu(null);
        setOpenSubmenu(null);
      }
    }
    if (openMenu) {
      window.addEventListener("mousedown", handleClick);
      return () => window.removeEventListener("mousedown", handleClick);
    }
  }, [openMenu]);

  function autoResize() {
    const el = inputRef.current;
    if (!el) return;
    const styles = getComputedStyle(el);
    const lineHeight = parseFloat(styles.lineHeight) || 22;
    const padding = parseFloat(styles.paddingTop) + parseFloat(styles.paddingBottom);
    const border = parseFloat(styles.borderTopWidth) + parseFloat(styles.borderBottomWidth);
    const maxHeight = lineHeight * 8 + padding + border;
    el.style.overflowY = "hidden";
    el.style.height = "0px";
    const contentHeight = el.scrollHeight + border;
    el.style.maxHeight = `${maxHeight}px`;
    el.style.height = `${Math.min(contentHeight, maxHeight)}px`;
    el.style.overflowY = contentHeight > maxHeight + 1 ? "auto" : "hidden";
  }

  function stopRustDeltaDrain(tabId: number) {
    const timer = rustDeltaDrainTimerByTabRef.current[tabId];
    if (timer) {
      clearInterval(timer);
      rustDeltaDrainTimerByTabRef.current[tabId] = null;
    }
  }

  function appendRustDelta(tabId: number, delta: string) {
    if (!delta) return;
    updateTabMessages(tabId, (msgs) => {
      const copy = [...msgs];
      const last = copy[copy.length - 1];
      if (last && last.role === "llm") {
        copy[copy.length - 1] = { ...last, text: `${last.text}${delta}` };
        return copy;
      }
      return [...copy, { role: "llm", text: delta, time: Math.floor(Date.now() / 1000) }];
    });
  }

  /** Subtle Web Audio chime when a generation finishes (no external audio file). */
  function playCompletionChime() {
    if (!completionSoundRef.current) return;
    
    // Try custom chime first if available
    if (companionCustomChime) {
      try {
        const audio = new Audio(companionCustomChime);
        audio.play().catch(() => {
          // Fallback to built-in beep on playback failure
          playBuiltInChime();
        });
        return;
      } catch {
        // Fall through to built-in chime
      }
    }
    
    playBuiltInChime();
  }

  /** Built-in Web Audio chime fallback. */
  function playBuiltInChime() {
    try {
      const Ctor = window.AudioContext || (window as any).webkitAudioContext;
      if (!Ctor) return;
      const ctx = new Ctor();
      const now = ctx.currentTime;
      [880, 1174.66].forEach((freq, index) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        const start = now + index * 0.12;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.08, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.28);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.3);
      });
      setTimeout(() => { void ctx.close().catch(() => {}); }, 800);
    } catch {
      // Audio is best-effort; never block a finished turn on it.
    }
  }

  function maybeFinalizeRustStream(tabId: number) {
    const queued = rustDeltaQueueByTabRef.current[tabId] || "";
    const done = !!rustStreamDoneByTabRef.current[tabId];
    if (!done || queued.length > 0) return;
    rustStreamDoneByTabRef.current[tabId] = false;
    rustHadDeltaByTabRef.current[tabId] = false;
    stopRustDeltaDrain(tabId);
    setIsGenerating(false);
    setRustEngineStatus("");
    // MAC-W1B-1: Clear stop fallback timer when stream finalizes.
    if (stopFallbackTimerRef.current) { clearTimeout(stopFallbackTimerRef.current); stopFallbackTimerRef.current = null; }
    playCompletionChime();
    maybeSpeakReply(tabId);
  }

  function startRustDeltaDrain(tabId: number) {
    if (rustDeltaDrainTimerByTabRef.current[tabId]) return;
    rustDeltaDrainTimerByTabRef.current[tabId] = setInterval(() => {
      const queued = rustDeltaQueueByTabRef.current[tabId] || "";
      if (!queued.length) {
        maybeFinalizeRustStream(tabId);
        return;
      }

      rustDeltaQueueByTabRef.current[tabId] = "";
      appendRustDelta(tabId, queued);
      if (!rustDeltaQueueByTabRef.current[tabId]) {
        maybeFinalizeRustStream(tabId);
      }
    }, 16);
  }

  function queueRustDelta(tabId: number, delta: string) {
    if (!delta) return;
    rustDeltaQueueByTabRef.current[tabId] = `${rustDeltaQueueByTabRef.current[tabId] || ""}${delta}`;
    startRustDeltaDrain(tabId);
  }

  async function copyChatMessageText(text: string, key: string) {
    const value = String(text || "");
    if (!value.trim()) return;
    try {
      await navigator.clipboard.writeText(value);
      if (copyFeedbackTimerRef.current) clearTimeout(copyFeedbackTimerRef.current);
      setCopiedMessageKey(key);
      copyFeedbackTimerRef.current = setTimeout(() => setCopiedMessageKey(null), 1800);
    } catch (err) {
      console.warn("Failed to copy chat message", err);
      showRuntimeToast("Could not copy the message to the clipboard.");
    }
  }

  // Interrupt any active spoken reply immediately (UX safety: starting to listen or pressing stop).
  function stopSpeaking() {
    cancelSpeech();
    setIsSpeaking(false);
  }

  function stopVoiceInput() {
    if (desktopDictation) {
      void finishDesktopDictation();
      return;
    }
    voiceRecognizerRef.current?.stop();
  }

  async function startDesktopDictation() {
    if (voiceStage) return;
    stopSpeaking();
    if (!whisperRecorderRef.current) whisperRecorderRef.current = new WhisperRecorder();
    dictationTabRef.current = activeTab;
    try {
      await whisperRecorderRef.current.start({
        onAutoStop: (reason) => {
          if (reason === "no-speech") {
            void finishDesktopDictation(true);
            showRuntimeToast("I didn't hear anything. Check that the right microphone is selected in your system sound settings, then try again.");
          } else {
            void finishDesktopDictation();
          }
        },
      });
      setMicListening(true);
    } catch (error) {
      setMicListening(false);
      showRuntimeToast(String((error as Error)?.message || error));
    }
  }

  async function finishDesktopDictation(discard = false) {
    const recorder = whisperRecorderRef.current;
    if (!recorder?.recording) return;
    setMicListening(false);
    const captured = await recorder.stop();
    if (discard || !captured) return;
    setVoiceStage("transcribing");
    try {
      const text = (await invoke<string>("speech_transcribe", { pcmBase64: captured.pcmBase64, sampleRate: WHISPER_SAMPLE_RATE })).trim();
      if (!text) {
        showRuntimeToast("I couldn't make out any words. Try again a little closer to the microphone.");
        return;
      }
      const draft = inputValueRef.current.trim();
      const dictationTab = dictationTabRef.current ?? activeTabRef.current;
      const tab = tabsRef.current.find((item) => item.id === dictationTab);
      if (draft) {
        // Never send typed-but-unsent text on the user's behalf; add the dictation for review instead.
        setInput(`${draft} ${text}`);
        showRuntimeToast("Added your dictation to the message box. Press Enter to send it.");
      } else if (useRustEngine && tab?.type === "chat" && dictationTab === activeTabRef.current && !isGeneratingRef.current && activeRustRequestRef.current === null) {
        speakReplyOnDoneRef.current[dictationTab] = true;
        await sendRustTurn(dictationTab, text, [], tabProjectMap[dictationTab] ?? null);
      } else {
        setInput(text);
      }
    } catch (error) {
      showRuntimeToast(`Voice input failed: ${String((error as Error)?.message || error)}`);
    } finally {
      setVoiceStage("");
      setSpeechSetupPercent(null);
    }
  }

  function clearNoAudioTimer() {
    if (voiceNoAudioTimerRef.current) {
      clearTimeout(voiceNoAudioTimerRef.current);
      voiceNoAudioTimerRef.current = null;
    }
  }

  function startVoiceInput() {
    if (desktopDictation) {
      void startDesktopDictation();
      return;
    }
    if (!sttSupported) {
      showRuntimeToast("Voice input is not available in this environment.");
      return;
    }
    stopSpeaking();
    if (!voiceRecognizerRef.current) voiceRecognizerRef.current = new VoiceRecognizer(10000);
    voiceDraftBaseRef.current = input.trim();
    voiceHeardRef.current = false;
    const dictationTab = activeTab;
    const started = voiceRecognizerRef.current.start({
      onTranscript: (text) => {
        voiceHeardRef.current = true;
        clearNoAudioTimer();
        const base = voiceDraftBaseRef.current;
        setInput(base ? `${base} ${text}` : text);
      },
      onEnd: (finalText) => {
        setMicListening(false);
        clearNoAudioTimer();
        const spoken = finalText.trim();
        if (!spoken) return;
        const base = voiceDraftBaseRef.current;
        const combined = (base ? `${base} ${spoken}` : spoken).trim();
        // Seamless loop: submit the dictated turn and flag it to read Iris's reply aloud.
        if (!isGeneratingRef.current && currentTab?.type === "chat" && dictationTab === activeTab) {
          speakReplyOnDoneRef.current[dictationTab] = true;
          setInput(combined);
          queueMicrotask(() => chatFormRef.current?.requestSubmit());
        } else {
          setInput(combined);
        }
      },
      onError: (message) => {
        setMicListening(false);
        clearNoAudioTimer();
        const normalized = String(message || "").toLowerCase();
        if (normalized.includes("network")) {
          showRuntimeToast("Voice input needs the browser's online speech service, which isn't reachable here. In the desktop app, dictation runs locally instead.");
        } else if (normalized.includes("not-allowed") || normalized.includes("service-not-allowed")) {
          showRuntimeToast("Microphone access was blocked. Allow the mic for this app and try again.");
        } else {
          showRuntimeToast(`Voice input error: ${message}`);
        }
      },
    });
    setMicListening(started);
    // Some desktop webviews (notably Windows WebView2) expose SpeechRecognition but never deliver
    // audio results. If nothing is heard shortly after starting, tell the user plainly rather than
    // leaving them talking to a dead mic.
    clearNoAudioTimer();
    if (started) {
      voiceNoAudioTimerRef.current = setTimeout(() => {
        if (!voiceHeardRef.current) {
          showRuntimeToast("No speech detected yet. If nothing registers, this desktop webview may not support microphone transcription — the Android companion app uses native on-device speech instead.");
        }
      }, 6000);
    }
  }

  function toggleVoiceInput() {
    if (micListening) stopVoiceInput();
    else startVoiceInput();
  }

  // Speak a completed reply aloud when the turn was started by voice. Clears the per-tab flag.
  function maybeSpeakReply(tabId: number) {
    if (!speakReplyOnDoneRef.current[tabId]) return;
    speakReplyOnDoneRef.current[tabId] = false;
    if (!ttsSupported) return;
    const tab = tabsRef.current.find((t) => t.id === tabId);
    const lastLlm = [...(tab?.messages || [])].reverse().find((m) => m.role === "llm");
    const text = lastLlm?.text || "";
    if (!text.trim()) return;
    speak(text, {
      onStart: () => setIsSpeaking(true),
      onEnd: () => setIsSpeaking(false),
    });
  }

  useEffect(() => {
    return () => {
      voiceRecognizerRef.current?.stop();
      cancelSpeech();
    };
  }, []);

  useLayoutEffect(() => {
    autoResize();
  }, [input, activeTab]);

  useEffect(() => {
    if (currentTab?.type !== "chat" || isGenerating || !(window as any).__TAURI_INTERNALS__) return;
    let disposed = false;
    void invoke<AgentTaskProgress | null>("get_agent_task", { tabId: activeTab }).then((progress) => {
      if (progress && !disposed) setAgentProgressByTab((previous) => ({ ...previous, [activeTab]: progress }));
    }).catch(() => {});
    return () => { disposed = true; };
  }, [activeTab, currentTab?.type, isGenerating]);

  // PC-5: Trigger smart prompt suggestions after a turn completes or when opening an empty chat.
  useEffect(() => {
    if (currentTab?.type !== "chat" || isGenerating) return;
    
    // Check if this is an empty chat (no messages yet) or if a turn just completed.
    const messages = currentTab.messages || [];
    const isEmptyChat = messages.length === 0;
    const shouldTrigger = isEmptyChat || (!isGenerating && messages.length > 0);
    
    if (shouldTrigger) {
      // Delay slightly to avoid triggering during rapid state changes.
      const timer = setTimeout(() => {
        void triggerSuggestedPrompts();
      }, 500);
      return () => clearTimeout(timer);
    }
  }, [activeTab, currentTab?.type, isGenerating, currentTab?.messages?.length]);

  useEffect(() => {
    return () => {
      if (copyFeedbackTimerRef.current) clearTimeout(copyFeedbackTimerRef.current);
      for (const key of Object.keys(rustDeltaDrainTimerByTabRef.current)) {
        const timer = rustDeltaDrainTimerByTabRef.current[Number(key)];
        if (timer) clearInterval(timer);
      }
      rustDeltaDrainTimerByTabRef.current = {};
    };
  }, []);

  function recallPromptHistory(direction: "older" | "newer") {
    if (currentTab?.type !== "chat") return;
    const history = currentTab.promptHistory || [];
    if (!history.length) return;

    if (promptHistoryIndexRef.current === -1) {
      promptHistoryDraftRef.current = input;
    }

    if (direction === "older") {
      const nextIndex = Math.min(promptHistoryIndexRef.current + 1, history.length - 1);
      promptHistoryIndexRef.current = nextIndex;
      setInput(history[nextIndex] || "");
      queueMicrotask(() => autoResize());
      return;
    }

    if (promptHistoryIndexRef.current <= 0) {
      promptHistoryIndexRef.current = -1;
      setInput(promptHistoryDraftRef.current || "");
      queueMicrotask(() => autoResize());
      return;
    }

    const nextIndex = promptHistoryIndexRef.current - 1;
    promptHistoryIndexRef.current = nextIndex;
    setInput(history[nextIndex] || "");
    queueMicrotask(() => autoResize());
  }

  const MODEL_STATUS_MESSAGES: Record<string, string> = {
    "iris-coder": "coding",
    "iris-organizer": "orchestrating",
    "iris-summarizer": "compressing",
    "iris-vision": "inspecting",
  };

  function statusVerbForModel(modelName: string | null): string {
    if (!modelName) return "thinking";
    const normalized = modelName.toLowerCase();
    const override = modelConfig.statusVerbs?.[normalized]?.trim();
    if (override) return override;
    if (MODEL_STATUS_MESSAGES[normalized]) return MODEL_STATUS_MESSAGES[normalized];
    return "processing";
  }

  function currentStatusText(): string {
    if (respondingTab !== activeTab) return `${assistantLabel} is responding in a different chat`;
    if (thinkingModel) return `${assistantLabel} is ${statusVerbForModel(thinkingModel)}`;
    if (irisStatus === "coding") return `${assistantLabel} is ${statusVerbForModel("iris-coder")}`;
    if (irisStatus === "summarizing") return `${assistantLabel} is ${statusVerbForModel("iris-summarizer")}`;
    if (irisStatus === "responding") return `${assistantLabel} is responding`;
    if (irisStatus === "thinking") return `${assistantLabel} is ${statusVerbForModel("iris-organizer")}`;
    return `${assistantLabel} is thinking`;
  }

  const lastSentRef = useRef<string>("");
  const stoppedRef = useRef<boolean>(false);

  useEffect(() => {
    if (!startupStatus.active) return;
    setThinking(false);
    setIsGenerating(false);
    setIsSummarizing(false);
    setIrisStatus("idle");
    setThinkingStep("");
    setRespondingTab(null);
  }, [startupStatus.active]);

  async function persistGeneralSettings(partial: { assistantName?: string; themeColor?: string; themePreset?: ThemePreset; colorMode?: "dark" | "light"; visionTimeoutMinutes?: number; detailedProgressEnabled?: boolean; maxChatTabs?: number }) {
    try {
      const nextThemePreset = partial.themePreset ?? themePreset;
      const nextThemeColor = partial.themeColor ?? appBgColor;
      const nextColorMode = partial.colorMode ?? colorMode;
      try {
        localStorage.setItem("iris.ui.themePreset", nextThemePreset);
        localStorage.setItem("iris.ui.themeColor", nextThemeColor);
        localStorage.setItem("iris.ui.colorMode", nextColorMode);
      } catch {}
      await invoke("set_setup_flags", {
        args: {
          assistantName: partial.assistantName ?? assistantLabel,
          themeColor: nextThemeColor,
          themePreset: nextThemePreset,
          colorMode: nextColorMode,
        },
      });
      if (partial.visionTimeoutMinutes !== undefined) {
        setVisionTimeoutMinutes(partial.visionTimeoutMinutes);
      }
      if (partial.detailedProgressEnabled !== undefined) {
        setDetailedProgressEnabled(partial.detailedProgressEnabled);
      }
      // MAC-W2D-2: persist maxChatTabs to localStorage immediately.
      if (partial.maxChatTabs !== undefined) {
        try {
          const clamped = Math.max(MIN_MAX_CHAT_TABS, Math.min(MAX_MAX_CHAT_TABS, Math.floor(partial.maxChatTabs)));
          localStorage.setItem(MAX_CHAT_TABS_KEY, String(clamped));
          setMaxChatTabs(clamped);
        } catch {}
      }
    } catch (e) {
      console.warn("Failed to persist general settings", e);
    }
  }

  async function persistModelConfig(next: ModelConfigFE) {
    setModelConfig(next);
    setModelConfigDirty(true);
    try {
      await invoke("save_model_config", {
        config: {
          coderEnabled: next.coderEnabled,
          visionEnabled: next.visionEnabled,
          summarizerEnabled: next.summarizerEnabled,
          customModels: next.customModels,
          modelNotes: next.modelNotes,
          statusVerbs: next.statusVerbs,
          organizerModel: next.organizerModel,
          coderModel: next.coderModel,
          summarizerModel: next.summarizerModel,
          visionModel: next.visionModel,
          unifiedSingleModel: next.unifiedSingleModel ?? false,
          keepAlive: next.keepAlive,
          ollamaBaseUrl: next.ollamaBaseUrl,
          modelParams: next.modelParams ?? {},
          inferenceProvider: next.inferenceProvider,
        },
      });
      setModelConfigDirty(false);
    } catch (e) {
      console.warn("Failed to persist model config", e);
    }
  }

  // ── Sprint 1D helpers: profile blueprint, auto-bind, one-click pull, hot-apply params ──

  /** Load the transparent blueprint for a profile and store it for the summary card. */
  async function refreshProfileBlueprint(profile: LlmProfile) {
    try {
      const blueprint = await invoke<ProfileBlueprintFE>("get_profile_blueprint", { profile });
      setProfileBlueprint(blueprint);
      return blueprint;
    } catch (e) {
      console.warn("Failed to load profile blueprint", e);
      return null;
    }
  }

  /**
   * Apply profile defaults & auto-bind: updates the profile, binds the organizer to the
   * best installed model (unified single-model mode ON), writes num_ctx/num_predict into
   * modelParams[boundModel], saves ModelConfig, and reports every changed setting inline.
   */
  async function applyProfileDefaultsAndAutoBind(profile: LlmProfile): Promise<string | null> {
    try {
      const blueprint = await invoke<ProfileBlueprintFE>("get_profile_blueprint", { profile });
      setProfileBlueprint(blueprint);
      const current = await invoke<ModelConfigFE>("get_model_config");
      const boundModel = (blueprint.bestInstalledModel || "").trim();
      const next: ModelConfigFE = {
        ...current,
        organizerModel: boundModel || current.organizerModel,
        unifiedSingleModel: boundModel ? true : (current.unifiedSingleModel ?? false),
        modelParams: { ...(current.modelParams || {}) },
      };
      const changed: string[] = [];
      if (boundModel && next.organizerModel !== current.organizerModel) {
        changed.push(`Bound -> ${boundModel}`);
      }
      
      // Seed Primary model params via get_recommended_model_params
      if (boundModel) {
        const primaryParams = await fetchRecommendedParams(boundModel, "primary", profile);
        next.modelParams![boundModel] = { ...primaryParams };
        changed.push(`Primary ctx ${primaryParams.numCtx?.toLocaleString() || blueprint.organizerCtx.toLocaleString()}`);
        changed.push(`Primary predict ${primaryParams.numPredict?.toLocaleString() || blueprint.numPredict.toLocaleString()}`);
      }
      
      // Seed Fast Helper params if enabled in sidecar config
      if (sidecarConfig?.fastHelper?.enabled && sidecarConfig.fastHelper.model) {
        const helperModel = sidecarConfig.fastHelper.model.trim();
        const helperParams = await fetchRecommendedParams(helperModel, "fast_helper", profile);
        next.modelParams![helperModel] = { ...helperParams };
        changed.push(`FastHelper ctx ${helperParams.numCtx?.toLocaleString() || "8192"}`);
        changed.push(`FastHelper predict ${helperParams.numPredict?.toLocaleString() || "1024"}`);
      }
      
      changed.push(`Repos ${blueprint.reposEnabled ? "ON" : "OFF"}`);
      changed.push(`MCP ${blueprint.mcpMode}`);
      await invoke("save_model_config", { config: next });
      setModelConfig(next);
      setDirectBindings({
        organizerModel: next.organizerModel || "",
        coderModel: next.coderModel || "",
        visionModel: next.visionModel || "",
        summarizerModel: next.summarizerModel || "",
        fastHelperModel: next.fastHelperModel || "",
        unifiedSingleModel: next.unifiedSingleModel ?? false,
      });
      const summary = `Applied ${blueprint.scaleLabel}: ${changed.join(" · ")}`;
      setProfileApplyStatus(summary);
      return summary;
    } catch (e) {
      const msg = "Profile apply failed: " + (e instanceof Error ? e.message : String(e));
      setProfileApplyStatus(msg);
      return null;
    }
  }

  /** One-click pull of a recommended model with live progress from "ollama-pull-progress". */
  async function pullRecommendedModel(model: string) {
    if (!model || pullingModel) return;
    setPullingModel(model);
    setPullProgress({ model, status: "starting…", percent: 0, done: false });
    try {
      await invoke("pull_ollama_model", { model });
      setPullProgress({ model, status: "pulled", percent: 100, done: true });
      // Refresh installed models so the blueprint/binding UI reflects the new model.
      await refreshProfileBlueprint(llmProfile);
      const current = await invoke<ModelConfigFE>("get_model_config");
      setModelConfig(current);
    } catch (e) {
      setPullProgress({ model, status: "error", percent: 0, done: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setPullingModel(null);
    }
  }

  // Live pull progress listener.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    listen<{ model: string; status: string; completed: number; total: number; percent: number; done: boolean; error?: string }>(
      "ollama-pull-progress",
      (event) => {
        setPullProgress({
          model: event.payload.model,
          status: event.payload.status,
          percent: event.payload.percent,
          done: event.payload.done,
          error: event.payload.error,
        });
      },
    ).then((fn) => {
      if (cancelled) { fn(); return; }
      unlisten = fn;
    });
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  // Load blueprint + sidecar config when the LLMs tab opens.
  useEffect(() => {
    if (settingsTab !== "LLMs") return;
    void refreshProfileBlueprint(llmProfile);
    invoke<SidecarConfigFE>("get_sidecar_config")
      .then((cfg) => setSidecarConfig(cfg))
      .catch(() => setSidecarConfig(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsTab, llmProfile]);

  /** Distinct models currently bound (primary + distinct roles when unified is OFF + fast helper). */
  function computeBoundModelList(): { model: string; label: string; role: string }[] {
    const list: { model: string; label: string; role: string }[] = [];
    const seen = new Set<string>();
    const push = (model: string | undefined, label: string, role: string) => {
      const tag = (model || "").trim();
      if (!tag || seen.has(tag)) return;
      seen.add(tag);
      list.push({ model: tag, label, role });
    };
    push(directBindings?.organizerModel || modelConfig.organizerModel, "Primary", "primary");
    if (!unifiedSingleModelMode) {
      push(directBindings?.coderModel || modelConfig.coderModel, "Coder", "coder");
      push(directBindings?.visionModel || modelConfig.visionModel, "Vision", "vision");
      push(directBindings?.summarizerModel || modelConfig.summarizerModel, "Summarizer", "summarizer");
    }
    if (sidecarConfig?.fastHelper?.enabled) {
      push(sidecarConfig.fastHelper.model, "Fast Helper", "fast_helper");
    }
    return list;
  }

  /** Draft field descriptors for the bound-model parameter editor. */
  const BOUND_PARAM_FIELDS: { key: string; label: string; numeric: boolean }[] = [
    { key: "numCtx", label: "num_ctx", numeric: true },
    { key: "numKeep", label: "num_keep", numeric: true },
    { key: "numPredict", label: "num_predict", numeric: true },
    { key: "temperature", label: "temperature", numeric: true },
    { key: "topP", label: "top_p", numeric: true },
    { key: "topK", label: "top_k", numeric: true },
    { key: "repeatPenalty", label: "repeat_penalty", numeric: true },
    { key: "repeatLastN", label: "repeat_last_n", numeric: true },
  ];

  /** Build the draft editor state for a bound model from saved params or profile defaults. */
  function buildBoundParamsDraft(model: string): Record<string, string> {
    const saved = (modelConfig.modelParams || {})[model];
    const blueprintDefaults = profileBlueprint;
    const draft: Record<string, string> = {};
    for (const field of BOUND_PARAM_FIELDS) {
      const value = saved?.[field.key as keyof ModelRuntimeParamsFE];
      if (value !== undefined && value !== null) {
        draft[field.key] = String(value);
      } else if (field.key === "numCtx" && blueprintDefaults) {
        draft[field.key] = String(blueprintDefaults.organizerCtx);
      } else if (field.key === "numPredict" && blueprintDefaults) {
        draft[field.key] = String(blueprintDefaults.numPredict);
      } else {
        draft[field.key] = "";
      }
    }
    return draft;
  }

  /** Fetch recommended params from Rust backend for a given model+role+profile, with safe fallback. */
  async function fetchRecommendedParams(model: string, role: string, profile: LlmProfile): Promise<ModelRuntimeParamsFE> {
    try {
      const result = await invoke<ModelRuntimeParamsFE>("get_recommended_model_params", { model, role, profile });
      return result || {};
    } catch {
      // Fallback when not in Tauri or command unavailable
      const fallback: ModelRuntimeParamsFE = {};
      if (role === "fast_helper" || role === "summarizer") {
        fallback.numCtx = 8192;
        fallback.numPredict = 1024;
        fallback.temperature = 0.15;
      } else {
        // Use profile blueprint defaults as fallback
        if (profileBlueprint) {
          fallback.numCtx = profileBlueprint.organizerCtx;
          fallback.numPredict = profileBlueprint.numPredict;
          fallback.temperature = 0.15;
        }
      }
      return fallback;
    }
  }

  /** Persist the draft params for the selected bound model (hot-apply, no restart). */
  async function saveBoundModelParams(model: string) {
    setBoundParamsSaving(true);
    try {
      const current = await invoke<ModelConfigFE>("get_model_config");
      const params: ModelRuntimeParamsFE = {};
      for (const field of BOUND_PARAM_FIELDS) {
        const raw = String(boundParamsDraft[field.key] ?? "").replace(/[,\s]/g, "");
        if (!raw) continue;
        if (field.numeric) {
          const num = Number(raw);
          if (!Number.isFinite(num)) continue;
          if (field.key === "temperature" || field.key === "topP" || field.key === "repeatPenalty") {
            (params as any)[field.key] = num;
          } else {
            (params as any)[field.key] = Math.round(num);
          }
        }
      }
      const next: ModelConfigFE = {
        ...current,
        modelParams: { ...(current.modelParams || {}), [model]: params },
      };
      await invoke("save_model_config", { config: next });
      setModelConfig(next);
      setBoundParamsDirty(false);
      setBoundParamsStatus(`Saved ${model} — hot-applied, no restart needed.`);
      setTimeout(() => setBoundParamsStatus(null), 4000);
    } catch (e) {
      setBoundParamsStatus("Failed to save: " + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBoundParamsSaving(false);
    }
  }

  /** Reset the draft for the selected bound model to profile defaults and persist via save_model_config. */
  async function resetBoundParamsToProfileDefaults(model: string) {
    // Find the role for this model from bound models list
    const boundModels = computeBoundModelList();
    const boundModel = boundModels.find((b) => b.model === model);
    const role = boundModel?.role || "primary";
    
    // Fetch recommended params from Rust backend
    const recommended = await fetchRecommendedParams(model, role, llmProfile);
    
    // Build draft with recommended values
    const draft: Record<string, string> = {};
    for (const field of BOUND_PARAM_FIELDS) {
      const val = recommended[field.key as keyof ModelRuntimeParamsFE];
      draft[field.key] = val !== undefined && val !== null ? String(val) : "";
    }
    setBoundParamsDraft(draft);
    setBoundParamsDirty(true);
    
    // Persist the reset params immediately via save_model_config
    try {
      const current = await invoke<ModelConfigFE>("get_model_config");
      const params: ModelRuntimeParamsFE = {};
      for (const field of BOUND_PARAM_FIELDS) {
        const raw = draft[field.key];
        if (!raw) continue;
        if (field.numeric) {
          const num = Number(raw);
          if (!Number.isFinite(num)) continue;
          if (field.key === "temperature" || field.key === "topP" || field.key === "repeatPenalty") {
            (params as any)[field.key] = num;
          } else {
            (params as any)[field.key] = Math.round(num);
          }
        }
      }
      const next: ModelConfigFE = {
        ...current,
        modelParams: { ...(current.modelParams || {}), [model]: params },
      };
      await invoke("save_model_config", { config: next });
      setModelConfig(next);
      setBoundParamsStatus(`Reset ${model} to profile defaults — hot-applied.`);
      setTimeout(() => setBoundParamsStatus(null), 4000);
    } catch (e) {
      setBoundParamsStatus("Failed to persist reset: " + (e instanceof Error ? e.message : String(e)));
    }
  }

  function shouldUseNetworkForPrompt(userText: string): boolean {
    const t = normalizeConversationalQuery(userText).toLowerCase();
    if (
      t.includes("selected project") ||
      t.includes("current project") ||
      t.includes("currently selected") ||
      t.includes("project currently") ||
      t.includes("our project")
    ) {
      return false;
    }
    const triggers = [
      "latest", "recent", "today", "current events", "news", "update", "updated", "release",
      "version", "cve", "security advisory", "price", "market", "weather", "forecast", "tomorrow", "this week", "this month",
    ];
    return triggers.some((k) => t.includes(k));
  }

  async function saveNetworkSettings(force = false) {
    if (networkDraftEnabled && !networkEnabled && !force) {
      setPendingNetworkConfirm(true);
      return;
    }
    try {
      await invoke("set_setup_flags", { args: { networkEnabled: networkDraftEnabled } });
      setNetworkEnabled(networkDraftEnabled);
      setPendingNetworkConfirm(false);
      setNetworkSaveStatus("Saved");
      setTimeout(() => setNetworkSaveStatus(null), 3000);
    } catch (e: any) {
      setNetworkSaveStatus("Failed to save: " + (e?.message || e));
    }
  }

  function isValidHttpUrl(value: string): boolean {
    const t = String(value || "").trim();
    return /^https?:\/\//i.test(t);
  }

  async function saveUpdateSettings() {
    if (manualDownloadUrl.trim() && !isValidHttpUrl(manualDownloadUrl)) {
      alert("Manual download URL must start with http:// or https://");
      return;
    }
    if (releaseNotesUrl.trim() && !isValidHttpUrl(releaseNotesUrl)) {
      alert("Release notes URL must start with http:// or https://");
      return;
    }
    if (updateFeedUrl.trim() && !isValidHttpUrl(updateFeedUrl)) {
      alert("Update feed URL must start with http:// or https://");
      return;
    }
    try {
      await invoke("set_setup_flags", {
        args: {
          manualDownloadUrl: manualDownloadUrl.trim(),
          releaseNotesUrl: releaseNotesUrl.trim(),
          updateFeedUrl: updateFeedUrl.trim(),
          autoUpdatesEnabled,
        },
      });
      alert("Update links saved.");
    } catch (e: any) {
      alert("Failed to save update settings: " + (e?.message || e));
    }
  }

  async function openExternalUpdateUrl(url: string) {
    const target = String(url || "").trim();
    if (!isValidHttpUrl(target)) return;
    try {
      await openUrl(target);
    } catch (e: any) {
      alert("Could not open link: " + (e?.message || e));
    }
  }

  async function resolveGithubReleaseInstaller() {
    try {
      const resolved = await invoke("resolve_github_release_asset", {
        repo: githubReleaseRepo.trim(),
        preferMsi: preferMsiInstaller,
        includePrerelease: includePrereleaseInstaller,
      }) as {
        repo?: string;
        tag?: string;
        prerelease?: boolean;
        releaseUrl?: string;
        assetName?: string;
        downloadUrl?: string;
      };
      const dl = String(resolved?.downloadUrl || "").trim();
      const rel = String(resolved?.releaseUrl || "").trim();
      if (dl) setManualDownloadUrl(dl);
      if (rel) setReleaseNotesUrl(rel);
      setUpdateFeedUrl(`https://api.github.com/repos/${String(resolved?.repo || githubReleaseRepo).trim()}/releases`);
      alert(`Resolved latest installer: ${String(resolved?.assetName || "(unknown)")} (${String(resolved?.tag || "")})`);
    } catch (e: any) {
      alert("Could not resolve GitHub release installer: " + (e?.message || e));
    }
  }

  async function persistRepoStore(next: RepoProjectStore) {
    setRepoStore(next);
    try {
      await invoke("save_repo_project_store", { store: next });
    } catch (e) {
      console.warn("Failed to save repo/project store", e);
    }
  }

  async function saveBridgeSettings() {
    setBridgesSaving(true);
    try {
    // Enrich each MCP entry with parsed connectionType/launchCommand/launchArgs before persisting.
    const enriched: McpConnection[] = (Array.isArray(mcpDraft) ? mcpDraft : []).map((mcp) => {
      const parsed = parseMcpTarget(mcp?.target);
      const targetRaw = typeof mcp?.target === "string"
        ? mcp.target
        : (mcp?.target == null ? "" : String(mcp.target));
      const normalizedTarget = parsed.url && targetRaw.trim().startsWith("{") ? parsed.url : targetRaw;
      return {
        ...mcp,
        target: normalizedTarget,
        connectionType: parsed.type,
        launchCommand: parsed.command,
        launchArgs: parsed.args,
      };
    });
    const normalized: SshConnection[] = (Array.isArray(sshDraft) ? sshDraft : []).map((s) => ({
      ...s,
      name: String(s.name || "SSH").trim() || "SSH",
      host: String(s.host || "").trim(),
      port: Number(s.port || 22) || 22,
      username: String(s.username || "").trim(),
      privateKeyPath: String(s.privateKeyPath || "").trim(),
      knownHostsPath: String(s.knownHostsPath || "").trim(),
      remoteRoot: String(s.remoteRoot || "").trim(),
      strictHostKeyChecking: !!s.strictHostKeyChecking,
      extraArgs: Array.isArray(s.extraArgs) ? s.extraArgs.map((a) => String(a || "").trim()).filter(Boolean) : [],
      enabled: !!s.enabled,
      notes: String(s.notes || ""),
    }));
    setMcpDraft(enriched);
    setSshDraft(normalized);
    // Single atomic save prevents the two separate snapshots from clobbering each other.
    await persistRepoStore({ ...repoStore, mcps: enriched, sshs: normalized });
    } finally {
      setBridgesSaving(false);
    }
  }

  async function saveToolRegistry() {
    const normalized = (Array.isArray(toolDraft) ? toolDraft : []).map((tool) => normalizeToolDef(tool, tool.name || "Instruction Tool"));
    setToolDraft(normalized);
    await persistRepoStore({ ...repoStore, tools: normalized });
  }

  function updateToolDraft(toolId: string, patch: Partial<IrisToolDef>) {
    setToolDraft((prev) => prev.map((tool) => (tool.id === toolId ? { ...tool, ...patch } : tool)));
  }

  function addCustomToolDraft() {
    setToolDraft((prev) => [...prev, createBlankCustomTool()]);
  }

  function removeCustomToolDraft(toolId: string) {
    setToolDraft((prev) => prev.filter((tool) => tool.id !== toolId));
  }

  function appendActionTrace(tabId: number, entry: Omit<IrisActionTrace, "id" | "ts">) {
    const trace: IrisActionTrace = {
      id: makeId("act"),
      ts: Math.floor(Date.now() / 1000),
      ...entry,
    };
    const existing = Array.isArray(actionTraceByTabRef.current[tabId]) ? actionTraceByTabRef.current[tabId] : [];
    const next = [...existing, trace].slice(-60);
    actionTraceByTabRef.current[tabId] = next;
    setActionTraceByTab((prev) => ({ ...prev, [tabId]: next }));
  }

  function applyFlowAdjustmentFeedback(tabId: number, text: string): string | null {
    const note = detectFlowAdjustmentNote(text);
    if (!note) return null;
    setFlowAdjustmentsByTab((prev) => {
      const existing = Array.isArray(prev[tabId]) ? prev[tabId] : [];
      if (existing.includes(note)) return prev;
      return { ...prev, [tabId]: [...existing, note].slice(-10) };
    });
    return note;
  }

  async function refreshBridgeCapabilities(refresh = true) {
    if (currentTab?.type !== "chat") return;
    if (!activeProjectId) return;
    setBridgeCapabilityBusy(true);
    try {
      const snapshot = await invoke("inspect_project_bridge_capabilities", {
        tabId: activeTab,
        refresh,
      }) as BridgeCapabilitySnapshot;
      setBridgeCapabilitySnapshot(snapshot);
      const map: Record<string, BridgeCapability> = {};
      for (const cap of snapshot.bridgeCapabilities || []) {
        if (cap?.mcpId) map[cap.mcpId] = cap;
      }
      setBridgeCapabilityByMcpId(map);
    } catch (err) {
      const msg = String((err as any)?.message || err || "capability check failed");
      console.warn("bridge capability refresh failed", msg);
    } finally {
      setBridgeCapabilityBusy(false);
    }
  }

  async function probeMcpReadiness(mcp: McpConnection): Promise<{ connected: boolean; toolCount: number; message: string }> {
    const parsed = parseMcpTarget(mcp.target);
    const connectionType = parsed.type;
    const command = connectionType === "stdio"
      ? (mcp.launchCommand || parsed.command)
      : (parsed.url || mcp.target);
    const args = Array.isArray(mcp.launchArgs) ? mcp.launchArgs : (parsed.args ?? []);

    let conn: { connected: boolean; pid?: number | null; protocol?: string | null };
    try {
      conn = await withTimeout(
        invoke("connect_mcp_server", {
          mcpId: mcp.id,
          target: mcp.target,
          connectionType,
          command,
          args,
        }) as Promise<{ connected: boolean; pid?: number | null; protocol?: string | null }>,
        65000,
        `connect_mcp_server:${mcp.name}`
      );
    } catch (connectErr: any) {
      // Step 1 (connect) failed: the process/URL never came up. Report this layer explicitly so
      // the user knows it is not a tool-listing problem.
      const detail = String(connectErr?.message || connectErr || "connection failed");
      throw new Error(`Could not start/connect the bridge (${connectionType === "stdio" ? `command: ${command || "none"}` : `url: ${command || "none"}`}): ${detail}`);
    }

    if (conn?.connected && typeof conn?.pid === "number" && conn.pid > 0) {
      setMcpLaunchStatus((prev) => ({ ...prev, [mcp.id]: { pid: conn.pid!, launched: true } }));
    }

    let tools: Array<{ name: string }>;
    try {
      tools = await withTimeout(
        invoke("mcp_list_tools", {
          mcpId: mcp.id,
          target: mcp.target,
          connectionType,
          command,
          args,
        }) as Promise<Array<{ name: string }>>,
        35000,
        `mcp_list_tools:${mcp.name}`
      );
    } catch (listErr: any) {
      // Step 2 (tool discovery) failed: the bridge connected but did not answer tools/list. This
      // usually means the server started but its backend (e.g. the Godot editor + plugin) is not
      // reachable, or it speaks a protocol we could not parse.
      const detail = String(listErr?.message || listErr || "tool discovery failed");
      throw new Error(`Bridge connected but tool discovery failed: ${detail}. If this is a Godot/GDAI bridge, make sure the Godot editor is open with the MCP plugin active.`);
    }

    const toolCount = Array.isArray(tools) ? tools.length : 0;
    const proto = conn?.protocol ? ` · ${conn.protocol}` : "";
    return {
      connected: !!conn?.connected,
      toolCount,
      message: toolCount > 0 ? `connected (${toolCount} tools${proto})` : `connected but 0 tools advertised${proto}`,
    };
  }

  async function launchMcpServer(mcp: McpConnection) {
    const parsed = parseMcpTarget(mcp?.target);
    if (parsed.type !== "stdio" || !parsed.command) {
      alert("This MCP connection target is a URL, not a launch command. Enter a command string (e.g. 'uv run /path/server.py') to use Launch.");
      return;
    }
    // Clear any previous abort for this id; show Stop button immediately.
    mcpProbeAbortedRef.current.delete(mcp.id);
    setMcpLaunchStatus((prev) => ({ ...prev, [mcp.id]: { pid: 0, launched: true } }));
    setMcpHealthStatus((prev) => ({ ...prev, [mcp.id]: { state: "launching", message: "establishing connection..." } }));
    // Force the browser to paint the "Launching..." spinner BEFORE the blocking connect call, so
    // the loading feedback appears before any brief stall rather than after it. Two animation
    // frames guarantee React has committed and the compositor has drawn the spinner.
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    try {
      const readiness = await probeMcpReadiness(mcp);
      // If Stop was pressed during the probe, ignore result.
      if (mcpProbeAbortedRef.current.has(mcp.id)) return;
      if (readiness.connected) {
        setMcpHealthStatus((prev) => ({
          ...prev,
          [mcp.id]: { state: "connected", message: readiness.message, toolCount: readiness.toolCount },
        }));
        void refreshBridgeCapabilities(true);
        void refreshProjectsForBridgeOpen(mcp.id, "mcp_bridge_opened");
      } else {
        setMcpHealthStatus((prev) => ({ ...prev, [mcp.id]: { state: "error", message: readiness.message } }));
        try { await invoke("stop_mcp_server", { mcpId: mcp.id }); } catch (_) { /* ignore */ }
        setMcpLaunchStatus((prev) => ({ ...prev, [mcp.id]: { pid: 0, launched: false } }));
      }
    } catch (probeErr: any) {
      if (mcpProbeAbortedRef.current.has(mcp.id)) return;
      const msg = String(probeErr?.message || probeErr || "connection failed");
      setMcpHealthStatus((prev) => ({ ...prev, [mcp.id]: { state: "error", message: msg } }));
      try { await invoke("stop_mcp_server", { mcpId: mcp.id }); } catch (_) { /* ignore */ }
      setMcpLaunchStatus((prev) => ({ ...prev, [mcp.id]: { pid: 0, launched: false } }));
    }
  }

  async function stopMcpServer(mcp: McpConnection) {
    const isLaunching = mcpHealthStatus[mcp.id]?.state === "launching";
    // Skip confirm dialog while still establishing connection.
    if (!isLaunching) {
      const proceed = await askCenteredConfirm({
        title: "Stop Bridge Server?",
        message: `Are you sure you want to stop "${mcp.name}"?`,
        confirmLabel: "Stop",
        cancelLabel: "Cancel",
      });
      if (!proceed) return;
    }

    // Mark any pending probe as cancelled so launchMcpServer doesn't overwrite UI state.
    mcpProbeAbortedRef.current.add(mcp.id);

    try {
      await invoke("stop_mcp_server", { mcpId: mcp.id });
    } catch (_) { /* ignore */ }
    setMcpLaunchStatus((prev) => ({ ...prev, [mcp.id]: { pid: 0, launched: false } }));
    setMcpHealthStatus((prev) => ({ ...prev, [mcp.id]: { state: "stopped", message: "stopped" } }));
  }

  async function toggleMcpServer(mcp: McpConnection) {
    if (mcpLaunchStatus[mcp.id]?.launched) {
      await stopMcpServer(mcp);
    } else {
      await launchMcpServer(mcp);
    }
  }

  async function connectSshBridge(ssh: SshConnection) {
    setSshConnectStatus((prev) => ({ ...prev, [ssh.id]: { connected: false, checking: true, message: "Checking..." } }));
    try {
      const raw = await invoke("ssh_tool_call", {
        connection: ssh,
        action: "list",
        arguments: { path: "." },
      }) as any;
      const ok = !!raw?.ok;
      setSshConnectStatus((prev) => ({
        ...prev,
        [ssh.id]: {
          connected: ok,
          checking: false,
          message: ok ? "Connected" : String(raw?.error || "Connection check failed"),
        },
      }));
      if (ok) {
        const targets = repoStore.projects.filter((p) => p.enabled && (p.sshIds || []).includes(ssh.id));
        for (const p of targets) {
          void refreshProjectBridgeMetadata(p, { forceFullPull: true, reason: "ssh_bridge_opened" });
        }
      }
    } catch (e: any) {
      setSshConnectStatus((prev) => ({
        ...prev,
        [ssh.id]: { connected: false, checking: false, message: String(e?.message || e || "Connection failed") },
      }));
    }
  }

  function disconnectSshBridge(ssh: SshConnection) {
    setSshConnectStatus((prev) => ({
      ...prev,
      [ssh.id]: { connected: false, checking: false, message: "Disconnected" },
    }));
  }

  async function toggleSshBridge(ssh: SshConnection) {
    if (sshConnectStatus[ssh.id]?.connected) {
      disconnectSshBridge(ssh);
      return;
    }
    await connectSshBridge(ssh);
  }

  async function saveProjectDescription(projectId: string) {
    // Read the LATEST drafts from refs — never from a stale render closure.
    const draft = (projectDescriptionDraftsRef.current[projectId] ?? "").trim();
    const manipulationRootPath = (projectManipulationRootDraftsRef.current[projectId] ?? "").trim();
    const latestStore = repoStoreRef.current;
    const { projects } = applyProjectDraftsToStore(latestStore, projectId, draft, manipulationRootPath);
    const next: RepoProjectStore = { ...latestStore, projects };
    await persistRepoStore(next);
    // Keep the exact saved text visible in the textarea and flip the button back to "Saved".
    setProjectDescriptionDrafts((prev) => ({ ...prev, [projectId]: draft }));
    setProjectManipulationRootDrafts((prev) => ({ ...prev, [projectId]: manipulationRootPath }));
    setProjectDescriptionDirty((prev) => ({ ...prev, [projectId]: false }));
  }

  function queueProjectDraftAutosave(projectId: string) {
    const existing = projectDraftSaveTimerRef.current[projectId];
    if (existing) clearTimeout(existing);
    projectDraftSaveTimerRef.current[projectId] = setTimeout(() => {
      delete projectDraftSaveTimerRef.current[projectId];
      // Only autosave when the field is currently dirty; a background refresh
      // can never race the user's typing because drafts are ref-guarded.
      if (projectDescriptionDirtyRef.current[projectId]) {
        void saveProjectDescription(projectId);
      }
    }, 900);
  }

  async function saveUserPersonaPrompt() {
    try {
      await invoke("save_user_persona_prompt", { content: userPersonaPrompt });
      setUserPersonaSavedPrompt(userPersonaPrompt);
      setUserPersonaDirty(false);
      setUserPersonaActive(userPersonaPrompt.trim().length > 0);
    } catch (e: any) {
      alert("Failed to save user persona prompt: " + (e?.message || String(e)));
    }
  }

  /** Persist a General preference (history depth / chime / font scale) via SetupFlags. */
  async function persistGeneralPreference(args: { historyTurnLimit?: number; completionSoundEnabled?: boolean; chatFontScale?: number }) {
    try {
      const flags: any = await invoke("set_setup_flags", { args });
      if (typeof flags?.historyTurnLimit === "number") setHistoryTurnLimit(flags.historyTurnLimit);
      if (typeof flags?.completionSoundEnabled === "boolean") {
        setCompletionSoundEnabled(flags.completionSoundEnabled);
        completionSoundRef.current = flags.completionSoundEnabled;
      }
      if (typeof flags?.chatFontScale === "number") {
        const scale = Math.min(135, Math.max(85, Math.round(flags.chatFontScale)));
        setChatFontScale(scale);
        chatFontScaleRef.current = scale;
        document.documentElement.style.setProperty("--chat-font-scale", String(normalizeChatFontScale(scale)));
      }
      setGeneralPrefsStatus("Saved");
    } catch (e: any) {
      setGeneralPrefsStatus("Failed to save: " + (e?.message || String(e)));
    }
  }

  /** Download current non-secret preferences as JSON. */
  async function exportSettingsJson() {
    try {
      const flags: any = await invoke("get_setup_flags");
      const exportPayload = {
        assistantName: flags?.assistantName ?? assistantLabel,
        themePreset: flags?.themePreset ?? themePreset,
        themeColor: flags?.themeColor ?? appBgColor,
        colorMode: flags?.colorMode ?? colorMode,
        historyTurnLimit: flags?.historyTurnLimit ?? historyTurnLimit,
        completionSoundEnabled: flags?.completionSoundEnabled ?? completionSoundEnabled,
        chatFontScale: flags?.chatFontScale ?? chatFontScale,
        universalDatawebEnabled: flags?.universalDatawebEnabled ?? universalDatawebEnabled,
        permissionMode: flags?.permissionMode ?? permissionSettings.mode,
        exportedAt: new Date().toISOString(),
      };
      const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "iris-settings.json";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setGeneralPrefsStatus("Settings exported");
    } catch (e: any) {
      setGeneralPrefsStatus("Export failed: " + (e?.message || String(e)));
    }
  }

  /** Inline (no window.confirm) reset of UI-only defaults. */
  async function resetUiDefaults() {
    setResetUiConfirm(false);
    setUiScale(1.15);
    try { localStorage.removeItem("iris.ui.scale"); } catch {}
    await persistGeneralPreference({ historyTurnLimit: 24, completionSoundEnabled: true, chatFontScale: 100 });
    setGeneralPrefsStatus("UI defaults restored");
  }

  async function persistTabProjectAssociation(tabId: number, projectId: string | null) {
    setTabProjectMap((prev) => ({ ...prev, [tabId]: projectId }));
    // Keep snapshot linkage in sync immediately so Rust-side project resolution
    // (bridge routing/capability checks) does not lag behind UI state.
    try {
      await persistTabSnapshotState(tabId, {
        associatedProjectId: projectId,
        last_updated: Math.floor(Date.now() / 1000),
      });
    } catch {
      // Best-effort sync; normal snapshot saves will still persist linkage.
    }
  }

  function getCurrentTabTurn(tabId: number): number {
    return Math.max(0, Number(tabTurnCounterRef.current[tabId] || 0));
  }

  function advanceTabTurn(tabId: number): number {
    const next = getCurrentTabTurn(tabId) + 1;
    tabTurnCounterRef.current[tabId] = next;
    const existing = recentSceneFactsByTabRef.current[tabId] || [];
    recentSceneFactsByTabRef.current[tabId] = existing.filter((fact) => fact.expiresAtTurn >= next);
    return next;
  }

  function rememberRecentScenePath(tabId: number, rootPath: string, relPath: string, note: string) {
    const turn = getCurrentTabTurn(tabId);
    const normalizedPath = sanitizeGeneratedSceneRelativePath(relPath, "Scene.tscn");
    if (!normalizedPath) return;
    const normalizedRoot = normalizeSlashes(rootPath).toLowerCase();
    const nextFact: RecentSceneFact = {
      path: normalizedPath,
      rootPath: normalizedRoot,
      note: String(note || "scene operation").slice(0, 120),
      turn,
      expiresAtTurn: turn + 5,
    };
    const existing = (recentSceneFactsByTabRef.current[tabId] || [])
      .filter((fact) => !(fact.path === nextFact.path && fact.rootPath === nextFact.rootPath));
    recentSceneFactsByTabRef.current[tabId] = [nextFact, ...existing]
      .sort((a, b) => b.turn - a.turn)
      .slice(0, 8);
  }

  function getRecentScenePaths(tabId: number, rootPath: string): string[] {
    const turn = getCurrentTabTurn(tabId);
    const normalizedRoot = normalizeSlashes(rootPath).toLowerCase();
    const facts = (recentSceneFactsByTabRef.current[tabId] || [])
      .filter((fact) => fact.rootPath === normalizedRoot && fact.expiresAtTurn >= turn)
      .sort((a, b) => b.turn - a.turn);
    return Array.from(new Set(facts.map((fact) => fact.path)));
  }

  function extractGitRemoteUrlFromConfig(configText: string): string | null {
    const text = String(configText || "");
    const m = text.match(/\[remote\s+"origin"\][\s\S]*?\n\s*url\s*=\s*([^\n\r]+)/i);
    if (m?.[1]) return String(m[1]).trim();
    const fallback = text.match(/\n\s*url\s*=\s*([^\n\r]+)/i);
    return fallback?.[1] ? String(fallback[1]).trim() : null;
  }

  async function inspectRepoUpdateSignal(repo: RepoFolder): Promise<string> {
    if (!networkEnabled) {
      return `Network is OFF, so ${assistantLabel} cannot verify GitHub freshness for ${repo.name} right now.`;
    }
    let remoteUrl = "";
    try {
      const gitConfig = await invoke("fs_read_text", {
        root: repo.path,
        path: ".git/config",
        maxChars: 12000,
      }) as string;
      remoteUrl = extractGitRemoteUrlFromConfig(gitConfig) || "";
    } catch {
      // Non-git folder or config unavailable.
    }

    const queryBase = remoteUrl || repo.name;
    const net = await withTimeout(invoke("network_search", {
      query: `${queryBase} latest release changelog github`,
      projectContext: "repository freshness check",
    }) as Promise<any>, 4500, "network_search(repo_freshness)");
    const hits = Array.isArray(net?.hits) ? (net.hits as NetworkHit[]) : [];
    if (!hits.length) {
      return `I could not find reliable freshness signals for ${repo.name}. You can still refresh local indexing now.`;
    }

    const top = hits[0];
    const brief = String(top?.snippet || "").replace(/\s+/g, " ").trim();
    const confidence = computeConfidenceForTags(agentProficiencies, ["network lookup", "project memory"]);
    return [
      `Potential update signal for ${repo.name}:`,
      `- Source: ${top?.title || "unknown"}${top?.url ? ` (${top.url})` : ""}`,
      brief ? `- Snippet: ${brief}` : "- Snippet: (not provided)",
      `- Confidence: ${confidence}/100`,
      `It seems this repo may be outdated compared to GitHub references. Would you like me to refresh local repo indexing now?`,
    ].join("\n");
  }

  async function sendRepoAssistantMessage() {
    // MAC-5: sanitize pasted Markdown links / angle-bracket URLs before sending.
    const text = sanitizeRepoAssistantUrls(repoAssistantInput).trim();
    if (!text || repoAssistantBusy) return;
    setRepoAssistantInput("");
    setRepoAssistantBusy(true);
    setRepoAssistantMessages((prev) => [...prev, { role: "user", text }]);

    try {
      const wantsUpdateCheck = /(update|outdated|latest|refresh).*(repo|repositories|github)|version mismatch/i.test(text);
      if (wantsUpdateCheck && repoStore.repos.length) {
        const target = repoStore.repos.find((r) => r.id === repoAssistantTargetRepoId) || repoStore.repos[0];
        const report = await inspectRepoUpdateSignal(target);
        setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: report }]);

        const approveRefresh = await askInlinePermission({
          title: "Update repo from remote?",
          message: `${assistantLabel} can run git fetch/pull for ${target.name} and then refresh local indexing.`,
          actionKey: "repo.update.remote",
          risk: "medium",
          confidence: computeConfidenceForTags(agentProficiencies, ["project memory", "network lookup"]),
        });
        if (approveRefresh) {
          try {
            const updateResult = await invoke("update_repo_from_remote", { repoPath: target.path }) as string;
            await handleRefreshRepo(target.id);
            setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: `${updateResult}\nLocal indexing refreshed for ${target.name}.` }]);
          } catch (updateErr: any) {
            const reason = String(updateErr?.message || updateErr || "unknown error");
            await handleRefreshRepo(target.id);
            setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: `Remote update could not be applied (${reason}). Local indexing refreshed for ${target.name}.` }]);
          }
        } else {
          setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: "Understood. I will not update it right now." }]);
        }
        setRepoAssistantBusy(false);
        return;
      }

      const urlMatch = text.match(/https?:\/\/[^\s]+/i);
      if (urlMatch && repoAssistantTargetRepoId) {
        const target = repoStore.repos.find((r) => r.id === repoAssistantTargetRepoId);
        if (target) {
          const result = await invoke("clone_repo_into_folder", {
            repoUrl: urlMatch[0],
            destinationRoot: target.path,
          }) as string;
          await handleRefreshRepo(target.id);
          setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: result }]);
          setRepoAssistantBusy(false);
          return;
        }
      }

      const repoSummary = repoStore.repos.map((r) => `${r.name}: ${r.path}`).join("\n") || "(no repos configured)";
      const prompt = `You are ${assistantLabel} repo assistant. Keep answers concise and actionable.\nConfigured repos:\n${repoSummary}\n\nUser request:\n${text}\n\nIf the user wants automatic install, ask for a direct Git URL and target repo folder. If freshness/version mismatch is mentioned, suggest a repo update check and ask for approval before refresh actions.`;
      const controller = new AbortController();
      let response = "";
      await stream({
        model: "iris-organizer:latest",
        prompt,
        options: { temperature: 0.2, num_predict: 220 },
        signal: controller.signal,
        onFirstToken: (first) => { response += first; },
        onTokens: (delta) => { response += delta; },
      });
      setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: response.trim() || "I need a bit more detail." }]);
    } catch (e: any) {
      const errText = String(e?.message || e || "Unknown error");
      if (/git is not installed|not in path|dependency/i.test(errText.toLowerCase())) {
        const proceed = await askCenteredConfirm({
          title: "Install Dependencies",
          message: "A required dependency is missing. Should Iris try to install Git/repo dependencies automatically now?",
          confirmLabel: "Install",
          cancelLabel: "Not now",
        });
        if (proceed) {
          setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: "Installing dependencies now..." }]);
          try {
            const installResult = await invoke("install_repo_dependencies") as string;
            setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: installResult }]);

            const restartNow = await askCenteredConfirm({
              title: "Restart Iris?",
              message: "Dependencies finished installing. Restart Iris now to finalize setup and enable repo install?",
              confirmLabel: "Restart now",
              cancelLabel: "Later",
            });
            if (restartNow) {
              await invoke("restart_app");
            } else {
              setRepoAssistantMessages((prev) => [
                ...prev,
                { role: "assistant", text: "No restart selected. Repo install may continue failing until Iris is restarted." },
              ]);
            }
          } catch (installErr: any) {
            setRepoAssistantMessages((prev) => [
              ...prev,
              { role: "assistant", text: "Automatic dependency install failed: " + (installErr?.message || installErr) },
            ]);
          }
        } else {
          setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: "Repo assistant failed: " + errText }]);
        }
      } else {
        setRepoAssistantMessages((prev) => [...prev, { role: "assistant", text: "Repo assistant failed: " + errText }]);
      }
    } finally {
      setRepoAssistantBusy(false);
    }
  }

  async function handleAddRepoFolder() {
    try {
      const picked = await invoke("pick_repo_folder") as string | null;
      if (!picked) return;
      const entries = await invoke("scan_repo_entries", { path: picked }) as RepoEntry[];
      const repo: RepoFolder = {
        id: makeId("repo"),
        name: picked.split(/[\\/]/).filter(Boolean).pop() || "Repository",
        path: picked,
        enabled: true,
        entries: entries || [],
        selectedEntryIds: [],
      };
      const next = { ...repoStore, repos: [...repoStore.repos, repo] };
      await persistRepoStore(next);
    } catch (e: any) {
      alert("Failed to add repository folder: " + (e?.message || e));
    }
  }

  async function handleRefreshRepo(repoId: string) {
    const repo = repoStore.repos.find((r) => r.id === repoId);
    if (!repo) return;
    try {
      const entries = await invoke("scan_repo_entries", { path: repo.path }) as RepoEntry[];
      const validEntryIds = new Set((entries || []).map((e) => e.id));
      const next: RepoProjectStore = {
        ...repoStore,
        repos: repoStore.repos.map((r) =>
          r.id === repoId
            ? {
                ...r,
                entries: entries || [],
                selectedEntryIds: r.selectedEntryIds.filter((id) => validEntryIds.has(id)),
              }
            : r
        ),
        projects: repoStore.projects.map((p) => ({
          ...p,
          entryIds: p.entryIds.filter((id) => validEntryIds.has(id)),
        })),
      };
      await persistRepoStore(next);
    } catch (e: any) {
      alert("Failed to refresh repository: " + (e?.message || e));
    }
  }

  async function handleRefreshAllRepos() {
    for (const repo of repoStore.repos) {
      await handleRefreshRepo(repo.id);
    }
  }

  function isRepoNodeExpanded(repoId: string, nodePath: string, depth: number): boolean {
    const key = `${repoId}::${normalizeSlashes(nodePath)}`;
    if (key in repoTreeExpanded) {
      return !!repoTreeExpanded[key];
    }
    return depth < 1;
  }

  function toggleRepoNodeExpanded(repoId: string, nodePath: string) {
    const key = `${repoId}::${normalizeSlashes(nodePath)}`;
    setRepoTreeExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function isRepoNodeChecked(repo: RepoFolder, node: RepoTreeNode): boolean {
    const targetId = node.entryId || "";
    if (!targetId) return false;
    const selected = toggleEntryWithDescendants({
      entries: repo.entries.map((e) => ({ id: e.id, path: e.path, isDir: e.isDir })),
      selectedIds: [],
      targetId,
    });
    if (!selected.length) return false;
    return selected.every((id) => repo.selectedEntryIds.includes(id));
  }

  async function toggleRepoNodeSelection(repoId: string, node: RepoTreeNode) {
    const next: RepoProjectStore = {
      ...repoStore,
      repos: repoStore.repos.map((r) => {
        if (r.id !== repoId) return r;
        // MAC-5: cascading toggle via shared helper — selecting a folder adds
        // every nested child folder/file; deselecting removes them all.
        const selectedEntryIds = toggleEntryWithDescendants({
          entries: r.entries.map((e) => ({ id: e.id, path: e.path, isDir: e.isDir })),
          selectedIds: r.selectedEntryIds,
          targetId: node.entryId || "",
        });
        return { ...r, selectedEntryIds };
      }),
    };
    await persistRepoStore(next);
  }

  function parseJsonArrayFromText(text: string): string[] {
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start < 0 || end <= start) return [];
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (!Array.isArray(parsed)) return [];
      return parsed.map((v) => String(v || "").trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function handleAutoSelectRepoEntries(repoId: string) {
    const repo = repoStore.repos.find((r) => r.id === repoId);
    if (!repo) return;
    setRepoAutoSelectingId(repoId);
    setRepoAutoStatus((prev) => ({ ...prev, [repoId]: "Analyzing repo entries..." }));

    try {
      await ensureOllamaServer();
      await ensureModel("iris-organizer:latest");
      setRepoAutoStatus((prev) => ({ ...prev, [repoId]: "Consulting project context..." }));

      const linkedProjects = repoStore.projects.filter((p) => p.enabled && p.repoIds.includes(repoId));
      const fallbackProjects = linkedProjects.length ? linkedProjects : repoStore.projects.filter((p) => p.enabled);
      const projectContext = fallbackProjects
        .map((p) => `- ${p.name}: ${p.description || "(no description)"}`)
        .join("\n");

      const entryLines = repo.entries.slice(0, 700).map((e) => `${e.id} | ${e.isDir ? "DIR" : "FILE"} | ${toRelativeRepoPath(repo.path, e.path)}`);
      const prompt = `Select the most relevant repo entries for active projects.\nReturn ONLY a JSON array of entry IDs from the list (max 120 IDs).\n\nProject context:\n${projectContext || "(none)"}\n\nEntries:\n${entryLines.join("\n")}`;

      const controller = new AbortController();
      let response = "";
      await stream({
        model: "iris-organizer:latest",
        prompt,
        options: { temperature: 0.05, num_predict: 420 },
        signal: controller.signal,
        onFirstToken: (first) => { response += first; },
        onTokens: (delta) => { response += delta; },
      });
      setRepoAutoStatus((prev) => ({ ...prev, [repoId]: "Applying recommendations..." }));

      let selectedIds = parseJsonArrayFromText(response).filter((id) => repo.entries.some((e) => e.id === id));

      if (!selectedIds.length) {
        const hints = (projectContext || "")
          .toLowerCase()
          .split(/[^a-z0-9_\-]+/)
          .filter((t) => t.length >= 3);
        const uniqHints = Array.from(new Set(hints));
        selectedIds = repo.entries
          .filter((e) => {
            const rel = toRelativeRepoPath(repo.path, e.path).toLowerCase();
            return uniqHints.some((h) => rel.includes(h));
          })
          .slice(0, 120)
          .map((e) => e.id);
      }

      const next: RepoProjectStore = {
        ...repoStore,
        repos: repoStore.repos.map((r) => (r.id === repoId ? { ...r, selectedEntryIds: selectedIds } : r)),
      };
      await persistRepoStore(next);
      setRepoAutoStatus((prev) => ({ ...prev, [repoId]: `Automatic complete: ${selectedIds.length} selected` }));
    } catch (e: any) {
      setRepoAutoStatus((prev) => ({ ...prev, [repoId]: "Automatic failed" }));
      alert("Automatic selection failed: " + (e?.message || e));
    } finally {
      setRepoAutoSelectingId(null);
    }
  }

  function isProjectNodeExpanded(projectId: string, repoId: string, nodePath: string, depth: number): boolean {
    const key = `${projectId}::${repoId}::${normalizeSlashes(nodePath)}`;
    if (key in projectTreeExpanded) {
      return !!projectTreeExpanded[key];
    }
    return depth < 1;
  }

  function toggleProjectNodeExpanded(projectId: string, repoId: string, nodePath: string) {
    const key = `${projectId}::${repoId}::${normalizeSlashes(nodePath)}`;
    setProjectTreeExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  async function updateProjectEntrySelection(projectId: string, nextEntryIds: string[]) {
    const next: RepoProjectStore = {
      ...repoStore,
      projects: repoStore.projects.map((p) => (p.id === projectId ? { ...p, entryIds: nextEntryIds } : p)),
    };
    await persistRepoStore(next);
  }

  async function handleRefreshProject(project: ProjectDef) {
    setProjectAutoStatus((prev) => ({ ...prev, [project.id]: "Refreshing linked repositories..." }));
    for (const repoId of project.repoIds) {
      await handleRefreshRepo(repoId);
    }
    setProjectAutoStatus((prev) => ({ ...prev, [project.id]: "Refresh complete" }));
  }

  async function handleAutoSelectProjectEntries(project: ProjectDef, availableEntries: RepoEntry[]) {
    setProjectAutoSelectingId(project.id);
    setProjectAutoStatus((prev) => ({ ...prev, [project.id]: "Analyzing project relevance..." }));
    try {
      await ensureOllamaServer();
      await ensureModel("iris-organizer:latest");

      const entryLines = availableEntries.slice(0, 900).map((e) => `${e.id} | ${e.isDir ? "DIR" : "FILE"} | ${e.path}`);
      const prompt = `Pick the most relevant files/folders for this project. Return ONLY a JSON array of entry IDs from the list (max 140).\n\nProject name: ${project.name}\nProject description: ${project.description || "(none)"}\n\nEntries:\n${entryLines.join("\n")}`;

      const controller = new AbortController();
      let response = "";
      await stream({
        model: "iris-organizer:latest",
        prompt,
        options: { temperature: 0.05, num_predict: 520 },
        signal: controller.signal,
        onFirstToken: (first) => { response += first; },
        onTokens: (delta) => { response += delta; },
      });

      let entryIds = parseJsonArrayFromText(response).filter((id) => availableEntries.some((e) => e.id === id));
      if (!entryIds.length) {
        const hints = (project.description || project.name || "")
          .toLowerCase()
          .split(/[^a-z0-9_\-]+/)
          .filter((t) => t.length >= 3);
        const uniqHints = Array.from(new Set(hints));
        entryIds = availableEntries
          .filter((e) => uniqHints.some((h) => e.path.toLowerCase().includes(h)))
          .slice(0, 140)
          .map((e) => e.id);
      }

      await updateProjectEntrySelection(project.id, entryIds);
      setProjectAutoStatus((prev) => ({ ...prev, [project.id]: `Automatic complete: ${entryIds.length} selected` }));
    } catch (e: any) {
      setProjectAutoStatus((prev) => ({ ...prev, [project.id]: "Automatic failed" }));
      alert("Project automatic selection failed: " + (e?.message || e));
    } finally {
      setProjectAutoSelectingId(null);
    }
  }

  async function openProjectsTabFromChat() {
    openWorkspaceTab("Projects");
  }

  // MAC-W2D: Live Fast-Helper Companion quip sidecar (6s cooldown + stale-request guard).
  useEffect(() => {
    if (companionQuipMode !== "llm" || !(isGenerating && respondingTab === activeTab)) {
      companionQuipReqIdRef.current += 1;
      companionQuipLastCallRef.current = 0;
      companionQuipLastStepRef.current = "";
      setCompanionLlmQuip(null);
      return;
    }
    const logEntries = workLogByTab[activeTab] || [];
    const latestStep = logEntries[logEntries.length - 1]?.text?.trim() || "";
    if (!latestStep || latestStep === companionQuipLastStepRef.current) return;
    // MAC-R1B: derive the live phase key so thinking -> reading -> running_tool ->
    // writing transitions each refresh a quip, while the 2500ms cooldown still
    // guards sidecar hammering.
    const latestEntry = (workLogByTab[activeTab] || [])[((workLogByTab[activeTab] || []).length - 1)] || null;
    const phaseKey = `${deriveCompanionState({
      latestEntry,
      isRunning: true,
      isPaused: false,
      isWriting: Boolean(isStreamingTextByTab[activeTab]),
    })}:${latestEntry?.text ? String(latestEntry.text).slice(0, 80) : ""}`;
    const now = Date.now();
    if (now - companionQuipLastCallRef.current < 2500 && phaseKey === companionQuipLastStepRef.current) return;
    companionQuipLastCallRef.current = now;
    companionQuipLastStepRef.current = latestStep;
    const reqId = ++companionQuipReqIdRef.current;
    // Pass state: null because commands.rs currently expects Option<CognitiveRuntimeState>.
    void invoke<string | null>("generate_companion_quip", {
      state: null,
      latestStep,
      assistantName: companionName || "Iris",
    })
      .then((quip) => {
        if (reqId !== companionQuipReqIdRef.current) return;
        setCompanionLlmQuip(quip && quip.trim() ? quip.trim() : null);
      })
      .catch(() => {
        if (reqId !== companionQuipReqIdRef.current) return;
        setCompanionLlmQuip(null);
      });
  }, [companionQuipMode, isGenerating, respondingTab, activeTab, workLogByTab, companionName, isStreamingTextByTab]);

  return (
    <>
      {setupResult === null && (
        <OllamaSetupModal onComplete={setSetupResult} />
      )}
      {centerDialog.open && (
        <div className="setup-overlay" role="dialog" aria-modal="true" onClick={(e) => { if (e.target === e.currentTarget) resolveCenteredConfirm(false); }}>
          <div className="setup-modal" style={{ maxWidth: 640, maxHeight: "82vh", display: "flex", flexDirection: "column" }}>
            <h2 style={{ flexShrink: 0 }}>{centerDialog.title}</h2>
            <p style={{ whiteSpace: "pre-wrap", overflowY: "auto", flex: 1, minHeight: 0, textAlign: "left", paddingRight: 6, margin: "12px 0" }}>{centerDialog.message}</p>
            <div className="setup-buttons" style={{ flexShrink: 0 }}>
              <button className="setup-btn" onClick={() => resolveCenteredConfirm(false)}>
                {centerDialog.cancelLabel}
              </button>
              <button className="setup-btn primary" onClick={() => resolveCenteredConfirm(true)}>
                {centerDialog.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
      <div
        className={`chat-root${isLightMode ? " light-theme" : ""}`}
        data-theme={themePreset}
        style={{
          ...palette,
          ["--app-bg" as any]: appBgColor,
          ["--app-surface" as any]: appSurfaceColor,
          ["--app-user-bubble" as any]: appUserBubbleColor,
          ["--app-border" as any]: appBorderColor,
          ["--app-tab-bg" as any]: appTabBgColor,
          ["--app-tab-active-bg" as any]: appTabActiveBgColor,
          ["--app-input-bg" as any]: appInputBgColor,
          ["--app-panel-bg" as any]: appPanelBgColor,
          ["--app-text" as any]: appTextColor,
        }}
      >
      <div className="taskbar" ref={taskbarRef}>
        <div className="workspace-brand"><img src={irisMark} alt="" /><span>{assistantLabel}</span></div>
        <div className="menu">
          <button
            className={`menu-btn${menuLocked ? " disabled" : ""}`}
            onClick={() => {
              if (menuLocked) return;
              setOpenMenu(openMenu === "file" ? null : "file");
            }}
            disabled={menuLocked}
          >
            File ▾
          </button>
          {!menuLocked && openMenu === "file" && (
            <div className="dropdown file-dropdown" onClick={e => e.stopPropagation()}>
              <div className="dropdown-item" onClick={handleNewTab}>New tab</div>
              <div
                className={`dropdown-item${currentTab?.type !== "chat" ? " disabled" : ""}`}
                title={currentTab?.type !== "chat" ? "Duplicate tab is only available on a chat tab" : "Duplicate the current chat tab (⌘⌥T / Ctrl+Alt+T)"}
                onClick={() => {
                  if (currentTab?.type !== "chat") return;
                  setOpenMenu(null);
                  void handleDuplicateTab(currentTab);
                }}
              >
                Duplicate tab <span className="dropdown-hint">⌘⌥T</span>
              </div>
              <div className="dropdown-item" onClick={handleClose}>Close</div>
            </div>
          )}
        </div>
        <div className="menu">
          <button
            className={`menu-btn${menuLocked ? " disabled" : ""}`}
            onClick={() => {
              if (menuLocked) return;
              setOpenMenu(openMenu === "options" ? null : "options");
            }}
            disabled={menuLocked}
          >
            Options ▾
          </button>
          {!menuLocked && openMenu === "options" && (
            <div
              className="dropdown options-dropdown"
              onClick={e => e.stopPropagation()}
              onMouseLeave={() => { setOpenMenu(null); setOpenSubmenu(null); }}
            >
              <div className="dropdown-item" onClick={() => { openSettingsTab(); setOpenMenu(null); }} title="Open Iris settings: appearance, identity, memory, LLMs, permissions, and network">Settings</div>
              <div className="dropdown-item" onClick={() => { openWorkspaceTab(); setOpenMenu(null); }} title="Manage projects, reference repos, MCP bridges, and devices">Workspace</div>
              <div className="dropdown-item" onClick={() => { openRuntimesTab(); setOpenMenu(null); }} title="View detected local inference runtimes and sidecars">Runtimes</div>
              <div className="dropdown-item" onClick={() => { openCompanionTab(); setOpenMenu(null); }} title="Configure companion name, persona, avatars, and completion sound">Companion</div>
              <div className="dropdown-item" onClick={handleToolsCenter} title="Browse and manage available tools, bridges, and integrations">Tools Center</div>
              <div className="dropdown-item" onClick={() => { handleAgentStats(); setOpenMenu(null); }} title="View agent activity metrics and per-turn runtime stats">Agent Stats</div>
              <div className="dropdown-item" onClick={() => { void copyChatActivityLogs(); setOpenMenu(null); }} title="Copy to clipboard all reasoning logs from the open chat log">Copy Reasoning Logs</div>

              {ENABLE_DEVELOPER_TOOLS && <div
                className="dropdown-item"
                onMouseEnter={() => setOpenSubmenu("development")}
                onMouseLeave={() => setOpenSubmenu(null)}
                onClick={e => e.stopPropagation()}
                style={{ position: "relative" }}
                title="Developer utilities"
              >
                <span>Development</span><span>▶</span>
                {openSubmenu === "development" && (
                  <div
                    className="submenu"
                    onMouseEnter={() => { /* keep parent open */ }}
                    onMouseLeave={() => setOpenSubmenu(null)}
                  >
                    <div
                      className="submenu-item"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleAgentStats();
                        setOpenSubmenu(null);
                        setOpenMenu(null);
                      }}
                      title="View agent activity metrics and per-turn runtime stats"
                    >
                      Agent Stats
                    </div>
                    <div
                      className="submenu-item"
                      onClick={async (e) => {
                        e.stopPropagation();
                        try {
                          const invoke = (window as any).__TAURI__?.core?.invoke ?? (window as any).__TAURI__?.invoke;
                          if (invoke) {
                            await invoke("show_devtools");
                          } else {
                            alert("Tauri not available (web mode?)");
                          }
                        } catch (err: any) {
                          alert("Failed to open devtools: " + err?.message);
                        }
                      }}
                      title="Open the webview developer tools console"
                    >
                      Open DevTools
                    </div>
                  </div>
                )}
              </div>}

              <div
                className="dropdown-item"
                onClick={(e) => {
                  e.stopPropagation();
                  const next = !autonomousPanelEnabled;
                  setAutonomousPanelEnabled(next);
                  if (next) {
                    setAutonomousPanelCollapsed(false);
                  }
                  setOpenSubmenu(null);
                  setOpenMenu(null);
                }}
                title="Show or hide the panel for scheduled autonomous tasks"
              >
                <span>{autonomousPanelEnabled ? "✓ " : ""}Autonomous Tasks Panel</span>
              </div>

              <div
                className="dropdown-item"
                onClick={(e) => {
                  e.stopPropagation();
                  const next = !companionPanelEnabled;
                  setCompanionPanelEnabled(next);
                  if (next) {
                    setCompanionPanelCollapsed(false);
                  }
                  setOpenSubmenu(null);
                  setOpenMenu(null);
                }}
                title="Show or hide the Companion / Activity side panel"
              >
                <span>{companionPanelEnabled ? "✓ " : ""}Companion / Activity Panel</span>
              </div>

              <div
                className="dropdown-item"
                onClick={async (e) => {
                  e.stopPropagation();
                  const next = !desktopDashboardEnabled;
                  setDesktopDashboardEnabled(next);
                  try {
                    await invoke("set_setup_flags", { args: { desktopDashboardEnabled: next } });
                  } catch {}
                  setOpenSubmenu(null);
                  setOpenMenu(null);
                }}
                title="Toggle the always-on desktop dashboard window"
              >
                <span>{desktopDashboardEnabled ? "✓ " : ""}Desktop Dashboard</span>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="tab-bar">
        <DragDropContext onDragEnd={({ draggableId, destination }) => {
          if (destination && tabs[destination.index]) moveWorkspaceTab(Number(draggableId), tabs[destination.index].id);
        }}>
        <Droppable droppableId="workspace-tabs" direction="horizontal">
          {(dropProvided) => <div className="tab-list" ref={dropProvided.innerRef} {...dropProvided.droppableProps}>
        {tabs.map((tab, index) => (
          <Draggable key={tab.id} draggableId={String(tab.id)} index={index} isDragDisabled={editingTabId !== null} disableInteractiveElementBlocking>
          {(dragProvided, dragState) => (
          <div
            ref={dragProvided.innerRef}
            {...dragProvided.draggableProps}
            className={`tab-wrapper${tab.id === activeTab ? " active" : ""}${dragState.isDragging ? " dragging" : ""}${(tabEmissionStates[tab.id] || "idle") !== "idle" ? ` emission-${tabEmissionStates[tab.id]}` : ""}`}
            onPointerDown={() => { if (tab.id === activeTab) setTabEmissionStates(prev => ({ ...prev, [tab.id]: clearTabEmission(prev[tab.id] || "idle") })); }}
            onKeyDown={(e) => { if (tab.id === activeTab && isNonModifierKey(e.key)) setTabEmissionStates(prev => ({ ...prev, [tab.id]: clearTabEmission(prev[tab.id] || "idle") })); }}
          >
            <button
              {...dragProvided.dragHandleProps}
              type="button"
              className={tab.id === activeTab ? "tab active" : "tab"}
              title={tab.title}
              data-full-title={tab.title.length > 8 ? tab.title : undefined}
              onClick={() => setActiveTab(tab.id)}
              onDoubleClick={() => {
                if (tab.type === "chat") startTabRename(tab.id);
              }}
            >
              {editingTabId === tab.id ? (
                <input
                  className="tab-title-input"
                  value={editingTabTitle}
                  autoFocus
                  onChange={(e) => setEditingTabTitle(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  onBlur={() => { void commitTabRename(tab.id); }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void commitTabRename(tab.id);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      cancelTabRename();
                    }
                  }}
                />
              ) : (
                <span title={tab.title}>
                  {tab.type === "chat" ? displayChatTabTitle(tab.title) : tab.title}
                </span>
              )}
            </button>
            {(tab.type === "chat" || tab.type === "settings" || tab.type === "workspace" || tab.type === "runtimes" || tab.type === "tools" || tab.type === "agent-stats" || tab.type === "companion") && (
              <button
                className="tab-close"
                onClick={e => {
                  e.stopPropagation();
                  handleCloseTab(tab.id);
                }}
                title="Close tab"
              >
                ×
              </button>
            )}
          </div>
          )}
          </Draggable>
        ))}
          {dropProvided.placeholder}
          </div>}
        </Droppable>
        </DragDropContext>
        {canAddChatTab && (
          <button
            type="button"
            className="icon-button tab-add-button"
            title="New chat tab"
            aria-label="New chat tab"
            disabled={menuLocked}
            onClick={() => void handleNewTab()}
          >
            <Plus size={18} />
          </button>
        )}
        {currentTab?.type === "chat" && (
          <div style={{ marginLeft: "auto", paddingRight: 12, display: "flex", alignItems: "center", gap: 8, position: "relative" }}>
            {/* MAC-W3A: Devices button beside Bridge Servers (shown whenever peers exist or bridges are on) */}
            {(showChatBridgeControls || pairedDevices.length > 0) && (
              <button
                className={`setup-btn chat-devices-trigger-btn${chatDevicesPanelOpen ? " primary" : ""}`}
                onClick={() => {
                  setChatDevicesPanelOpen((v) => !v);
                  // Mutual exclusivity: close Bridge Servers when opening Devices.
                  if (!chatDevicesPanelOpen) setChatBridgePanelOpen(false);
                }}
                disabled={menuLocked}
                title="Paired devices"
              >
                Devices{pairedDevices.length ? ` · ${pairedDevices.length}` : ""}
              </button>
            )}
            {showChatBridgeControls && (
              <div ref={chatBridgeRef} style={{ position: "relative", display: "flex", alignItems: "center" }}>
                <button
                  className={`setup-btn chat-bridge-trigger-btn${chatBridgePanelOpen ? " primary" : ""}${isProjectBridgeConnected(activeProject) ? " bridge-connected" : ""}`}
                  onClick={() => {
                    setChatBridgePanelOpen((v) => !v);
                    // Mutual exclusivity: close Devices when opening Bridge Servers.
                    if (!chatBridgePanelOpen) setChatDevicesPanelOpen(false);
                  }}
                  disabled={menuLocked}
                  title={isProjectBridgeConnected(activeProject)
                    ? `Bridge connected${activeProject?.mcpIds?.length ? ` (${activeProject.mcpIds.length} MCP)` : ""}${activeProject?.sshIds?.length ? ` (${activeProject.sshIds.length} SSH)` : ""}`
                    : "No bridges connected"}
                >
                  Bridge Servers{isProjectBridgeConnected(activeProject) && activeProject?.mcpIds?.length ? ` · ${activeProject.mcpIds.length}` : ""}
                </button>
                {chatBridgePanelOpen && (
                  <div style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, minWidth: 320, maxWidth: 460, maxHeight: 420, overflowY: "auto", border: "1px solid var(--app-border)", borderRadius: 8, padding: 8, background: "var(--app-panel-bg)", display: "flex", flexDirection: "column", gap: 6, boxShadow: "0 6px 18px rgba(0,0,0,0.35)", zIndex: 280 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
                      <button
                        className="setup-btn"
                        onClick={() => { void refreshBridgeCapabilities(true); }}
                        disabled={bridgeCapabilityBusy}
                      >
                        {bridgeCapabilityBusy ? "Analyzing..." : "Capabilities"}
                      </button>
                      <div style={{ fontSize: 11, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                        {bridgeCapabilitySnapshot?.projectName
                          ? `${bridgeCapabilitySnapshot.projectName} · ${bridgeCapabilitySnapshot.bridgeCapabilities?.length || 0} bridge entries`
                          : "Capability view not loaded"}
                      </div>
                    </div>

                    {launchableProjectMcps.length > 1 && (
                      <div style={{ display: "flex", gap: 6, marginBottom: 4 }}>
                        <button
                          className="setup-btn"
                          onClick={() => {
                            for (const mcp of launchableProjectMcps) {
                              if (!mcpLaunchStatus[mcp.id]?.launched) {
                                void launchMcpServer(mcp);
                              }
                            }
                          }}
                        >
                          Launch All MCP
                        </button>
                        <button
                          className="setup-btn"
                          onClick={() => {
                            for (const mcp of launchableProjectMcps) {
                              if (mcpLaunchStatus[mcp.id]?.launched) {
                                void stopMcpServer(mcp);
                              }
                            }
                          }}
                        >
                          Stop All MCP
                        </button>
                      </div>
                    )}
                    {launchableProjectMcps.map((mcp) => (
                      <div key={`chat_mcp_${mcp.id}`} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <div style={{ fontSize: 12, color: "var(--app-text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          <div>
                            {mcp.name}
                            <span style={{ marginLeft: 6, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                              {mcpLaunchStatus[mcp.id]?.launched
                                ? `(PID ${mcpLaunchStatus[mcp.id].pid})`
                                : "(stopped)"}
                            </span>
                          </div>
                          {mcpHealthStatus[mcp.id]?.message && mcpHealthStatus[mcp.id]?.state !== "error" && (
                            <div style={{ color: isLightMode ? "#2f5f3b" : "#9be7b1" }}>
                              {mcpHealthStatus[mcp.id]?.message}
                            </div>
                          )}
                          {mcpHealthStatus[mcp.id]?.message && mcpHealthStatus[mcp.id]?.state === "error" && (
                            <div style={{ color: isLightMode ? "#8b2b2b" : "#ff9f9f" }}>
                              {mcpHealthStatus[mcp.id]?.message}
                            </div>
                          )}
                          {!!bridgeCapabilityByMcpId[mcp.id] && (() => {
                            const cap = bridgeCapabilityByMcpId[mcp.id];
                            const tagText = cap.tags?.length ? cap.tags.join(", ") : "(none)";
                            const expanded = !!bridgeTagExpandedByMcpId[mcp.id];
                            const needsClamp = tagText.length > 70;
                            return (
                              <div style={{ marginTop: 2, color: isLightMode ? "#36506a" : "#93a8bf", display: "flex", alignItems: "center", gap: 6 }}>
                                <span style={{ opacity: 0.86 }}>tags:</span>
                                <span
                                  style={{
                                    flex: 1,
                                    whiteSpace: expanded ? "normal" : "nowrap",
                                    overflow: "hidden",
                                    textOverflow: expanded ? "clip" : "ellipsis",
                                  }}
                                  title={tagText}
                                >
                                  {tagText}
                                </span>
                                {needsClamp && (
                                  <button
                                    type="button"
                                    className="setup-btn"
                                    style={{ padding: "1px 6px", fontSize: 10 }}
                                    onClick={() => setBridgeTagExpandedByMcpId((prev) => ({ ...prev, [mcp.id]: !expanded }))}
                                  >
                                    {expanded ? "less" : "more"}
                                  </button>
                                )}
                                {cap.toolCount > 0 && <span style={{ opacity: 0.86 }}>| tools: {cap.toolCount}</span>}
                              </div>
                            );
                          })()}
                          {!!bridgeCapabilityByMcpId[mcp.id]?.errors?.length && (
                            <div style={{ marginTop: 2, color: isLightMode ? "#8b2b2b" : "#ff9f9f", whiteSpace: "normal" }}>
                              {bridgeCapabilityByMcpId[mcp.id].errors.join(" | ")}
                            </div>
                          )}
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            className="setup-btn"
                            disabled={mcpHealthStatus[mcp.id]?.state === "launching"}
                            onClick={() => toggleMcpServer(mcp)}
                          >
                            {mcpHealthStatus[mcp.id]?.state === "launching"
                              ? (<><span className="mcp-spinner" />Launching…</>)
                              : mcpLaunchStatus[mcp.id]?.launched ? "Stop" : "Launch"}
                          </button>
                          <button
                            className="setup-btn"
                            onClick={async () => {
                              setMcpHealthStatus((prev) => ({ ...prev, [mcp.id]: { state: "launching", message: "checking..." } }));
                              try {
                                const readiness = await probeMcpReadiness(mcp);
                                setMcpHealthStatus((prev) => ({
                                  ...prev,
                                  [mcp.id]: {
                                    state: readiness.connected ? "connected" : "bridge_up",
                                    message: readiness.message,
                                    toolCount: readiness.toolCount,
                                  },
                                }));
                                if (readiness.connected) {
                                  void refreshBridgeCapabilities(true);
                                  void refreshProjectsForBridgeOpen(mcp.id, "mcp_bridge_reopened");
                                }
                              } catch (err: any) {
                                setMcpHealthStatus((prev) => ({ ...prev, [mcp.id]: { state: "error", message: String(err?.message || err || "not connected") } }));
                              }
                            }}
                          >
                            Check
                          </button>
                        </div>
                      </div>
                    ))}
                    {launchableProjectSsh.map((ssh) => {
                      const st = sshConnectStatus[ssh.id];
                      return (
                        <div key={`chat_ssh_${ssh.id}`} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                          <div style={{ fontSize: 12, color: "var(--app-text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {ssh.name}
                            <span style={{ marginLeft: 6, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                              {st?.checking ? "(checking...)" : st?.connected ? "(connected)" : st?.message ? `(${st.message})` : "(disconnected)"}
                            </span>
                          </div>
                          <button className="setup-btn" onClick={() => { void toggleSshBridge(ssh); }} disabled={!!st?.checking}>
                            {st?.connected ? "Disconnect" : "Connect"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            {/* MAC-W3A: Chat-side Devices popover */}
            {(showChatBridgeControls || pairedDevices.length > 0) && chatDevicesPanelOpen && (
              <div style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, minWidth: 320, maxWidth: 460, maxHeight: 420, overflowY: "auto", border: "1px solid var(--app-border)", borderRadius: 8, padding: 8, background: "var(--app-panel-bg)", display: "flex", flexDirection: "column", gap: 6, boxShadow: "0 6px 18px rgba(0,0,0,0.35)", zIndex: 280 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: "var(--app-text)", marginBottom: 4 }}>Paired Devices</div>
                {pairedDevices.length === 0 ? (
                  <div style={{ fontSize: 11, color: isLightMode ? "#4b627a" : "#9fb2c9", padding: "8px 0" }}>No devices paired yet.</div>
                ) : (
                  pairedDevices.map((device) => {
                    const card = peerCards[device.id];
                    const online = card?.online === true;
                    return (
                      <div key={device.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "6px 0", borderBottom: "1px solid var(--app-border)" }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 12, color: "var(--app-text)", display: "flex", alignItems: "center", gap: 6 }}>
                            <span style={{ width: 8, height: 8, borderRadius: "50%", background: online ? "#4ade80" : "#9ca3af", flexShrink: 0 }} />
                            {device.displayName}
                          </div>
                          <div style={{ fontSize: 10, color: isLightMode ? "#4b627a" : "#9fb2c9", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {online ? (card?.busyWithLocalUser ? "Busy (local user)" : card?.state === "busy" || card?.state === "working" ? "Working" : "Online · Ready") : "Offline"}
                          </div>
                        </div>
                        <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 10, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                          <input
                            type="checkbox"
                            checked={device.enabled}
                            onChange={(e) => void (async () => {
                              setPeerBusyDeviceId(device.id);
                              try {
                                const updated = await invoke("upsert_paired_device", {
                                  device: {
                                    id: device.id,
                                    displayName: device.displayName,
                                    baseUrl: device.baseUrl,
                                    trustMode: toBackendTrustMode(device.trustMode),
                                    enabled: e.target.checked,
                                    defaultRoleIds: device.defaultRoleIds || [],
                                  },
                                  token: null,
                                });
                                setPairedDevices(normalizePeerDevicesFromBackend(updated));
                              } catch (err) {
                                showRuntimeToast(`Could not update device: ${err instanceof Error ? err.message : String(err)}`);
                              } finally {
                                setPeerBusyDeviceId(null);
                              }
                            })()}
                          />
                          On
                        </label>
                      </div>
                    );
                  })
                )}
                <button
                  className="setup-btn"
                  style={{ marginTop: 6 }}
                  onClick={() => {
                    setChatDevicesPanelOpen(false);
                    openMacrotab("workspace", "Devices");
                  }}
                >
                  Open Workspace → Devices
                </button>
              </div>
            )}
            <span style={{ color: isLightMode ? "#344454" : "#bbb", fontSize: 12 }}>Project</span>
            <select
              value={activeProjectId || ""}
              onChange={(e) => {
                const value = e.target.value;
                if (value === "__create__") {
                  openProjectsTabFromChat();
                  return;
                }
                void persistTabProjectAssociation(activeTab, value || null);
              }}
              disabled={menuLocked}
              style={{ minWidth: 220, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
            >
              <option value="">No project</option>
              {repoStore.projects.filter((p) => p.enabled).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
              <option value="__create__">+ Add new project...</option>
            </select>
          </div>
        )}
      </div>

      <header className="chat-header">
        <h2>
          {currentTab?.type === "settings"
            ? `${assistantLabel} • Settings`
            : currentTab?.type === "workspace"
            ? `${assistantLabel} • Workspace`
            : currentTab?.type === "runtimes"
            ? `${assistantLabel} • Runtimes`
            : currentTab?.type === "tools"
            ? `${assistantLabel} • Tools Center`
            : currentTab?.type === "agent-stats"
            ? `${assistantLabel} • Agent Stats`
            : `${assistantLabel} • Chat`}
        </h2>
        <span className="version-corner-badge" title={`Iris ${appVersion}`}>{versionBadge}</span>
        {currentTab?.type === "settings" && (
          <div className="settings-subtab-bar">
            {SETTINGS_CHILD_TABS.map(subtab => (
              <button
                key={subtab}
                className={settingsTab === subtab ? "settings-subtab active" : "settings-subtab"}
                onClick={() => setSettingsTab(subtab)}
              >
                {subtab}
              </button>
            ))}
          </div>
        )}
        {currentTab?.type === "workspace" && (
          <div className="settings-subtab-bar">
            {WORKSPACE_CHILD_TABS.map(subtab => (
              <button
                key={subtab}
                className={workspaceTab === subtab ? "settings-subtab active" : "settings-subtab"}
                onClick={() => setWorkspaceTab(subtab)}
              >
                {subtab}
              </button>
            ))}
          </div>
        )}
        {startupStatus.active && (
          <span style={{ color: '#8fb2ff', fontSize: 13 }}>
            Startup {startupStatus.progress}% • {startupStatus.step}
          </span>
        )}
        {!startupStatus.active && modelStatus === "checking" && (
          <span style={{ color: '#aaa', fontSize: 14 }}>Checking model...</span>
        )}
        {!startupStatus.active && modelStatus === "loading" && (
          <span style={{ color: '#aaa', fontSize: 14 }}>Loading model...</span>
        )}
        {!startupStatus.active && modelStatus === "error" && (
          <span style={{ color: 'red', fontSize: 14 }}>Model error!</span>
        )}
      </header>
      {currentTab?.type === "chat" && !startupStatus.active && irisStatus !== "idle" && (
        <div className="thinking-indicator" style={{ marginTop: 12 }}>
          <strong>
            {currentStatusText()}
            {ellipsis}
          </strong>
          {/* Step 4.2c-2: 5-dot theme-aware thinking indicator in the pending
              reply slot while Iris works and before final text streams. */}
          {(irisStatus === "thinking" || irisStatus === "coding") && (
            <ThinkingDots className="thinking-indicator-dots" />
          )}
          {(() => {
            const runtimeState = activeRuntimeStateForTab(activeTab);
            if (!runtimeState) return null;
            return (
              <div style={{ marginTop: 4, opacity: 0.82, fontSize: 12 }}>
                Runtime {formatRuntimePhaseLabel(runtimeState.phase)}
                {runtimeState.currentStep ? ` | ${runtimeState.currentStep}` : ""}
                {runtimeState.activeModel ? ` | ${runtimeState.activeModel}` : ""}
              </div>
            );
          })()}
          {thinkingStep && (
            <div style={{ marginTop: 4, opacity: 0.8, fontSize: 13 }}>
              {thinkingStep}
              {thinkingSeconds >= 14 ? " (first response after launch can take up to about a minute)" : ""}
            </div>
          )}
          {Array.isArray(workLogByTab[activeTab]) && workLogByTab[activeTab].length > 0 && (
            <div style={{ marginTop: 6, fontSize: 12, opacity: 0.85, lineHeight: 1.35 }}>
              {workLogByTab[activeTab].slice(-5).map((entry, idx) => (
                <div key={`${entry.ts}_${idx}`}>• {entry.text}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {currentTab?.type === "chat" && activeRoutine && activeRoutineTabId === activeTab && (() => {
        const activeStep = activeRoutine.steps.find(s => s.status === "running") ??
          activeRoutine.steps.find(s => s.status === "pending") ?? null;
        const doneCount = activeRoutine.steps.filter(s => s.status === "done").length;
        return (
          <div className="routine-card">
            <div className="routine-header">
              <strong>Routine:</strong> {activeRoutine.goal}
              <span style={{ marginLeft: "auto", display: "flex", gap: 6, alignItems: "center" }}>
                <button
                  type="button"
                  className="setup-btn"
                  style={{ padding: "2px 7px", fontSize: 11 }}
                  onClick={() => setRoutineExpanded(e => !e)}
                  title={routineExpanded ? "Collapse steps" : "Expand all steps"}
                >
                  {routineExpanded ? "▲" : "▼"} {doneCount}/{activeRoutine.steps.length}
                </button>
                <button
                  type="button"
                  className="setup-btn"
                  style={{ padding: "2px 7px", fontSize: 11 }}
                  onClick={() => { setActiveRoutine(null); setActiveRoutineTabId(null); setRoutineExpanded(false); }}
                >
                  ✕
                </button>
              </span>
            </div>
            {!routineExpanded && activeStep && (
              <div className="routine-step running" style={{ marginTop: 4 }}>
                <span className="routine-step-label">{activeStep.label}</span>
                <span className="routine-step-status">{activeStep.status}</span>
              </div>
            )}
            {routineExpanded && (
              <>
                <div className="routine-meta" style={{ marginTop: 4 }}>
                  {activeRoutine.status.replace("_", " ")}
                  {activeRoutine.isLongRunning ? " · long-running" : ""}
                  {windowList.length ? ` · ${windowList.length} windows` : ""}
                </div>
                <div className="routine-steps">
                  {activeRoutine.steps.map((s) => (
                    <div key={s.id} className={`routine-step ${s.status}`}>
                      <span className="routine-step-label">{s.label}</span>
                      <span className="routine-step-status">{s.status}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        );
      })()}

      {currentTab?.type === "chat" && desktopDashboardEnabled && (() => {
        const latestImage = [...(currentTab.messages || [])]
          .reverse()
          .find((m: any) => Array.isArray(m?.images) && m.images.length > 0)?.images?.[0] as string | undefined;
        return (
          <div className="routine-card" style={{ marginTop: 8 }}>
            <div className="routine-header">
              <strong>Desktop Dashboard</strong>
              <span style={{ marginLeft: 8, fontSize: 12, opacity: 0.65 }}>·</span>
              <span style={{ marginLeft: 8, fontSize: 12, opacity: 0.8 }}>
                {windowList.length > 0 ? `${windowList.length} window${windowList.length !== 1 ? "s" : ""}` : "no windows detected"}
              </span>
            </div>
            <div className="routine-meta" style={{ marginTop: 4 }}>
              Project: {activeProject?.name || "none"} · MCP linked: {launchableProjectMcps.length}
            </div>
            {systemStats && (
              <div style={{ marginTop: 4, fontSize: 12, opacity: 0.8, display: "flex", gap: 12 }}>
                <span>CPU: {systemStats.cpuPercent.toFixed(1)}%</span>
                <span>RAM: {systemStats.memUsedMb.toLocaleString()} / {systemStats.memTotalMb.toLocaleString()} MB</span>
              </div>
            )}
            {windowList.length > 0 && (
              <div style={{ marginTop: 4, fontSize: 11, opacity: 0.65, lineHeight: 1.4 }}>
                {windowList.slice(0, 5).map((w, i) => (
                  <div key={i}>▸ {w.title}</div>
                ))}
                {windowList.length > 5 && <div>…and {windowList.length - 5} more</div>}
              </div>
            )}
            {latestImage && (
              <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 8 }}>
                <img src={latestImage} alt="Latest capture" style={{ width: 110, height: 64, objectFit: "cover", borderRadius: 6, border: "1px solid var(--app-border)" }} />
                <span style={{ fontSize: 12, opacity: 0.85 }}>Latest captured frame</span>
              </div>
            )}
          </div>
        );
      })()}

      {messageLogViewer && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(4, 10, 18, 0.58)",
            zIndex: 70,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 18,
          }}
          onClick={() => setMessageLogViewer(null)}
        >
          <div
            className="reasoning-log-modal"
            style={{
              width: "min(900px, 92vw)",
              maxHeight: "min(82vh, 760px)",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              borderRadius: 12,
              border: "1px solid var(--app-border)",
              background: "var(--app-panel-bg)",
              color: "var(--app-text)",
              boxShadow: "0 18px 42px rgba(0,0,0,0.36)",
              padding: 16,
              boxSizing: "border-box",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", marginBottom: 12, flexShrink: 0, background: "var(--app-panel-bg)", paddingBottom: 10, borderBottom: "1px solid var(--app-border)", userSelect: "none" }}>
              <div>
                <div style={{ fontWeight: 700 }}>{messageLogViewer.title}</div>
                <div style={{ fontSize: 12, opacity: 0.8 }}>{messageLogViewer.timestamp}</div>
              </div>
              <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                <button
                  type="button"
                  className="setup-btn"
                  title="Copy the full reasoning log to the clipboard"
                  onClick={async () => {
                    const log = messageLogViewer.log;
                    const text = log
                      ? [
                          `${messageLogViewer.title} — ${messageLogViewer.timestamp}`,
                          `Planner: ${log.plannerPath || "(n/a)"} | ${log.plannerIntent || "(n/a)"} | ${log.plannerStrategy || "(n/a)"}`,
                          `Route: ${log.routeSummary || "(n/a)"}`,
                          `Runtime: ${log.runtimePhase || "idle"}${log.responseModel ? ` | ${log.responseModel}` : ""}${formatThinkingDuration(log.elapsedMs) ? ` | answered in ${formatThinkingDuration(log.elapsedMs)}` : ""}`,
                          "",
                          "Reasoning summaries (time | step duration | step):",
                          formatWorkLogLines(log.workLog),
                          "",
                          "Action trace:",
                          log.actionTrace.length ? log.actionTrace.map((entry) => `${new Date(entry.ts * 1000).toLocaleTimeString()} | ${entry.action} | ${entry.reason} | ${entry.outcome}`).join("\n") : "(empty)",
                          "",
                          "Prompt snapshot:",
                          log.prompt || "(empty)",
                        ].join("\n")
                      : `${messageLogViewer.title} — ${messageLogViewer.timestamp}\n(No reasoning log was saved with this older message.)`;
                    try {
                      await navigator.clipboard.writeText(text);
                      setMessageLogCopied(true);
                      setTimeout(() => setMessageLogCopied(false), 1500);
                    } catch { /* clipboard unavailable */ }
                  }}
                >
                  <Copy size={13} style={{ verticalAlign: -2, marginRight: 5 }} />{messageLogCopied ? "Copied!" : "Copy"}
                </button>
                <button type="button" className="setup-btn" onClick={() => setMessageLogViewer(null)}>Close</button>
              </div>
            </div>
            {!messageLogViewer.log ? (
              <div style={{ fontSize: 13, opacity: 0.84 }}>No reasoning log was saved with this older message.</div>
            ) : (
              <div style={{ display: "grid", gap: 12, fontSize: 12, lineHeight: 1.5, flex: "1 1 auto", minHeight: 0, overflowY: "auto", paddingRight: 4 }}>
                <div><strong>Planner:</strong> {messageLogViewer.log.plannerPath || "(n/a)"} | {messageLogViewer.log.plannerIntent || "(n/a)"} | {messageLogViewer.log.plannerStrategy || "(n/a)"}</div>
                <div><strong>Route:</strong> {messageLogViewer.log.routeSummary || "(n/a)"}</div>
                <div><strong>Profile:</strong> {messageLogViewer.log.selectedProfile || "(n/a)"}{messageLogViewer.log.profileReason ? ` | ${messageLogViewer.log.profileReason}` : ""}</div>
                <div><strong>Runtime:</strong> {messageLogViewer.log.runtimePhase || "idle"}{messageLogViewer.log.responseModel ? ` | ${messageLogViewer.log.responseModel}` : ""}{formatThinkingDuration(messageLogViewer.log.elapsedMs) ? ` | answered in ${formatThinkingDuration(messageLogViewer.log.elapsedMs)}` : ""}</div>
                <div><strong>Phase hints:</strong> {messageLogViewer.log.plannerPhase || "(n/a)"}{messageLogViewer.log.plannerResumeHint ? ` | ${messageLogViewer.log.plannerResumeHint}` : ""}{messageLogViewer.log.checkpointCount ? ` | checkpoints: ${messageLogViewer.log.checkpointCount}` : ""}</div>
                <div>
                  <strong>Reasoning summaries</strong> <span style={{ opacity: 0.7 }}>(time | step duration | step)</span>
                  <div style={{ marginTop: 6, whiteSpace: "pre-wrap", fontFamily: "Consolas, monospace", fontSize: 11, opacity: 0.95 }}>
                    {formatWorkLogLines(messageLogViewer.log.workLog)}
                  </div>
                </div>
                <div>
                  <strong>Action trace</strong>
                  <div style={{ marginTop: 6, whiteSpace: "pre-wrap", fontFamily: "Consolas, monospace", fontSize: 11, opacity: 0.95 }}>
                    {messageLogViewer.log.actionTrace.length
                      ? messageLogViewer.log.actionTrace.map((entry) => `${new Date(entry.ts * 1000).toLocaleTimeString()} | ${entry.action} | ${entry.reason} | ${entry.outcome}`).join("\n")
                      : "(empty)"}
                  </div>
                </div>
                <div>
                  <strong>Prompt snapshot</strong>
                  <div style={{ marginTop: 6, whiteSpace: "pre-wrap", fontFamily: "Consolas, monospace", fontSize: 11, maxHeight: 180, overflow: "auto", opacity: 0.95 }}>
                    {messageLogViewer.log.prompt || "(empty)"}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {currentTab?.type === "chat" && (
        <div className={`chat-workspace${autonomousPanelEnabled ? " with-autonomous" : ""}`}>
          <div className="chat-log-pane">
          <div
            className="chat-history"
            ref={historyRef}
            tabIndex={0}
            role="region"
            aria-label="Chat transcript"
            onPointerDown={(event) => {
              transcriptSelectedRef.current = false;
              if (!(event.target as HTMLElement).closest("input, textarea, button, a, [contenteditable=true]")) event.currentTarget.focus({ preventScroll: true });
            }}
            onScroll={(event) => {
              const element = event.currentTarget;
              const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
              if (remaining <= 4) followChatRef.current = true;
              else if (element.scrollTop < lastChatScrollTopRef.current - 1) followChatRef.current = false;
              lastChatScrollTopRef.current = element.scrollTop;
              setShowJumpToLatest(remaining > 160);
            }}
            onKeyDown={(event) => {
              if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "a" || event.altKey) return;
              if ((event.target as HTMLElement).closest("input, textarea, [contenteditable=true]")) return;
              event.preventDefault();
              event.stopPropagation();
              const selection = window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(event.currentTarget);
              selection?.removeAllRanges();
              selection?.addRange(range);
              transcriptSelectedRef.current = true;
              followChatRef.current = false;
            }}
            onCopy={(event) => {
              if (!transcriptSelectedRef.current || (event.target as HTMLElement).closest("input, textarea")) return;
              event.preventDefault();
              const transcript = chatMessages.map((message) => [
                message.role === "user" ? "You:" : `${assistantLabel}:`,
                formatMessageTimestamp(message.time), message.text,
                ...(message.images || []).map((_, index) => `[Attachment ${index + 1}]`),
              ].filter(Boolean).join("\n")).join("\n\n");
              event.clipboardData.setData("text/plain", transcript);
            }}
          >
            <div className="chat-transcript-content" ref={transcriptContentRef}>
            {chatMessages.map((msg, idx) => {
            const key = `${activeTab}_${idx}`;
            const isHovered = hoveredMessageKey === key;
            const isLastUserMessage = msg.role === "user" && idx === lastUserMessageIdx;
            const isEditingThis = editingLastUserMsgIdx === idx;
            const timestamp = formatMessageTimestamp((msg as any).time);
            const isGodotError =
              msg.role === "llm" &&
              typeof msg.text === "string" &&
              msg.text.startsWith("[Godot Runtime Error]");

              return (
                <div
                  className={`bubble ${msg.role}`}
                  key={idx}
                  style={isGodotError ? {
                    border: "1px solid rgba(220, 93, 93, 0.72)",
                    background: "rgba(68, 16, 16, 0.68)",
                  } : undefined}
                  onMouseEnter={() => setHoveredMessageKey(key)}
                  onMouseLeave={() => setHoveredMessageKey((prev) => (prev === key ? null : prev))}
                >
                  <div className={`bubble-meta ${isHovered || copiedMessageKey === key ? "show" : ""}`}>
                    {timestamp ? <span>{timestamp}</span> : null}
                    <button
                      type="button"
                      className="bubble-copy-btn"
                      title={copiedMessageKey === key ? "Copied to clipboard" : "Copy message"}
                      aria-label={copiedMessageKey === key ? "Copied to clipboard" : "Copy message"}
                      onClick={() => void copyChatMessageText(msg.text, key)}
                    >
                      {copiedMessageKey === key ? <Check size={16} /> : <Copy size={13} />}
                    </button>
                    {copiedMessageKey === key && <span role="status" className="copy-feedback">Copied</span>}
                    {msg.role === "llm" && (
                      <button
                        type="button"
                        className="bubble-copy-btn"
                        title="View reasoning log"
                        aria-label="View reasoning log"
                        onClick={() => openMessageThinkingLog(msg as Message, idx)}
                      >
                        <ClipboardList size={13} />
                      </button>
                    )}
                    {isLastUserMessage && !isEditingThis && (
                      <button
                        type="button"
                        className="bubble-edit-btn"
                        title="Edit message"
                        aria-label="Edit message"
                        onClick={() => {
                          setEditingLastUserMsgIdx(idx);
                          setEditingLastUserMsgDraft(msg.text || "");
                        }}
                      >
                        <Pencil size={13} />
                      </button>
                    )}
                  </div>

                  <strong>
                    {msg.role === "user" ? "You:" : (isGodotError ? "Godot Monitor:" : `${assistantLabel}:`)}
                  </strong>{" "}

                  {isEditingThis ? (
                    <div className="bubble-edit-wrap">
                      <textarea
                        className="bubble-edit-input"
                        value={editingLastUserMsgDraft}
                        onChange={(e) => setEditingLastUserMsgDraft(e.target.value)}
                        rows={3}
                      />
                      <div className="bubble-edit-actions">
                        <button
                          type="button"
                          className="setup-btn primary"
                          onClick={() => editAndResendLastUserMessage(editingLastUserMsgDraft)}
                        >
                          Save + Resend
                        </button>
                        <button
                          type="button"
                          className="setup-btn"
                          onClick={() => {
                            setEditingLastUserMsgIdx(null);
                            setEditingLastUserMsgDraft("");
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <ReactMarkdown components={{
                      a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer" onClick={(event) => {
                        if (!href || !/^https?:\/\//i.test(href)) return;
                        event.preventDefault();
                        if ((window as any).__TAURI__) void openUrl(href).catch((error) => showRuntimeToast(`Could not open source: ${String(error)}`));
                        else window.open(href, "_blank", "noopener,noreferrer");
                      }}>{children}</a>,
                      pre: (props) => {
                        const codeChild = (Array.isArray(props.children) ? props.children : [props.children]).find(
                          (child: any) => child?.type === "code",
                        );
                        const className = typeof codeChild?.props?.className === "string" ? codeChild.props.className : "";
                        const language = className.match(/language-([\w+-]+)/)?.[1] ?? "";
                        return <CodeBlockShell language={language}>{props.children}</CodeBlockShell>;
                      },
                    }}>{msg.text}</ReactMarkdown>
                  )}

                  {Array.isArray((msg as any).images) && (msg as any).images.length > 0 && (
                    <div className="bubble-image-strip">
                      {((msg as any).images as string[]).map((src, imgIdx) => (
                        <div key={`msg_${idx}_img_${imgIdx}`} className="bubble-image-card">
                          <img src={src} alt={`attachment ${imgIdx + 1}`} className="bubble-image-thumb" />
                        </div>
                      ))}
                    </div>
                  )}

                  {msg.role === "llm" && msg.thinkingLog && typeof msg.thinkingLog === "object" ? (
                    <ReasoningDrawer
                      log={msg.thinkingLog as IrisMessageThinkingLog}
                      title={`${assistantLabel} reasoning`}
                      timestamp={formatMessageTimestamp(msg.time) || undefined}
                    />
                  ) : null}
                </div>
              );
            })}
            {isGenerating && respondingTab === activeTab && !isStreamingTextByTab[activeTab] && (
              <div className="bubble llm thinking-dots-bubble">
                <ThinkingDots />
              </div>
            )}
            <div ref={chatEndRef} />
            </div>
          </div>
          {showJumpToLatest && (
            <button type="button" className="chat-jump-latest" title="Jump to latest message" aria-label="Jump to latest message" onClick={() => {
              followChatRef.current = true;
              transcriptSelectedRef.current = false;
              historyRef.current?.scrollTo({ top: historyRef.current.scrollHeight, behavior: "auto" });
            }}><ArrowDown size={18} /></button>
          )}
          </div>

          {autonomousPanelEnabled && (
            <aside className={`autonomous-panel${autonomousPanelCollapsed ? " collapsed" : ""}`}>
              {!autonomousPanelCollapsed && (
                <>
                  <div className="autonomous-panel-header">
                    <div>
                      <strong>Auto Tasks</strong>
                      <div className="autonomous-panel-subtitle">{autonomousTasks.filter((task) => autonomousRuntimeById[task.id]?.status === "waiting").length} scheduled · {autonomousTasks.filter((task) => autonomousRuntimeById[task.id]?.status === "running").length} running</div>
                    </div>
                    <button
                      type="button"
                      className="icon-button"
                      title="Hide Auto Tasks"
                      aria-label="Hide Auto Tasks"
                      onClick={() => setAutonomousPanelCollapsed(true)}
                    >
                      <PanelRightClose size={16} />
                    </button>
                  </div>

                  <TrudgeStatusPanel />

                  <div className="autonomous-panel-list">
                    {autonomousTasks.map((task, idx) => (
                      <div key={task.id} className="autonomous-task-card">
                        {(() => {
                          const runtime = autonomousRuntimeById[task.id] || createIdleAutonomousRuntime();
                          const nextRunText = runtime.scheduleKind === "datetime" && runtime.nextRunAt > 0
                            ? new Date(runtime.nextRunAt).toLocaleString()
                            : "";
                          const countdownText = runtime.scheduleKind === "countdown"
                            ? formatAutonomousRemaining(runtime.remainingMs)
                            : "";
                          const resource = resolveTaskResourceSnapshot(task.projectId);
                          const title = (task.title || "").trim() || `Task ${idx + 1}`;
                          const summaryLines = [
                            `${runtime.status === "idle" && runtime.completionModeLastStatus === "complete" ? "Complete" : runtime.status}${runtime.status === "waiting" && countdownText ? ` · next in ${countdownText}` : ""}${runtime.status === "waiting" && !countdownText && nextRunText ? ` · ${nextRunText}` : ""}`,
                            `${task.runToCompletion ? "Ongoing" : "Scheduled"} · ${runtime.runCount} cycles${runtime.lastRunAt ? ` · last ${new Date(runtime.lastRunAt).toLocaleTimeString()}` : ""}`,
                          ];

                          return (
                            <>
                              <div className="autonomous-task-top">
                                <button
                                  type="button"
                                  className="icon-button autonomous-task-collapse"
                                  onClick={() => updateAutonomousTask(task.id, { collapsed: !task.collapsed })}
                                  title={task.collapsed ? "Expand task" : "Collapse task"}
                                  aria-label={task.collapsed ? "Expand task" : "Collapse task"}
                                  aria-expanded={!task.collapsed}
                                >
                                  {task.collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                                </button>
                                {autonomousTitleEditingId === task.id ? (
                                  <input
                                    className="autonomous-task-title-input"
                                    value={task.title}
                                    onChange={(e) => updateAutonomousTask(task.id, { title: e.target.value })}
                                    onBlur={() => setAutonomousTitleEditingId(null)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        setAutonomousTitleEditingId(null);
                                      }
                                    }}
                                    autoFocus
                                  />
                                ) : (
                                  <span className="autonomous-task-title" onDoubleClick={() => setAutonomousTitleEditingId(task.id)}>{title}</span>
                                )}
                                <div className="autonomous-task-top-actions">
                                  <button
                                    type="button"
                                    className="icon-button"
                                    title={runtime.status === "running" || runtime.status === "waiting" ? "Pause task" : "Start task"}
                                    aria-label={runtime.status === "running" || runtime.status === "waiting" ? "Pause task" : "Start task"}
                                    disabled={!task.prompt.trim() || ((runtime.status !== "running" && runtime.status !== "waiting") && isGenerating)}
                                    onClick={() => {
                                      if (runtime.status === "running" || runtime.status === "waiting" || runtime.status === "paused") void toggleAutonomousPause(task.id);
                                      else void runAutonomousTask(task, "manual");
                                    }}
                                  >
                                    {runtime.status === "running" || runtime.status === "waiting" ? <Pause size={14} /> : <Play size={14} />}
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-button"
                                    onClick={() => setAutonomousThoughtsTaskId(task.id)}
                                    title="View task activity"
                                    aria-label="View task activity"
                                  >
                                    <Activity size={14} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-button"
                                    onClick={() => {
                                      if (!(task.cognitiveDoc || "").trim()) {
                                        updateAutonomousTask(task.id, { cognitiveDoc: autonomousCognitiveDocTemplate(task.runToCompletion) });
                                      }
                                      setAutonomousCognitiveTaskId(task.id);
                                    }}
                                    title="Task notes"
                                    aria-label="Task notes"
                                  >
                                    <BookOpen size={14} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-button autonomous-task-delete"
                                    disabled={autonomousRunningTaskRef.current === task.id}
                                    onClick={() => setAutonomousDeleteConfirmId(task.id)}
                                    title="Delete task"
                                    aria-label="Delete task"
                                  >
                                    <Trash2 size={14} />
                                  </button>
                                </div>
                              </div>

                              <div className={`autonomous-task-progress state-${runtime.status}`}>
                                {summaryLines.map((line, lineIdx) => (
                                  <div key={`${task.id}_summary_${lineIdx}`}>{line}</div>
                                ))}
                              </div>

                              <div className="autonomous-resource-badges">
                                {task.projectId && <span>{resource.projectName}</span>}
                                {resource.mcpCount > 0 && <span>{resource.mcpCount} MCP</span>}
                                {resource.sshCount > 0 && <span>{resource.sshCount} SSH</span>}
                                {resource.repoCount > 0 && <span>{resource.repoCount} repos</span>}
                                {runtime.linkedTabId > 0 && <button type="button" className="task-chat-link" title="Open linked chat tab" aria-label="Open linked chat tab" onClick={() => {
                                  if (tabs.some((tab) => tab.id === runtime.linkedTabId)) setActiveTab(runtime.linkedTabId);
                                }}>Open chat</button>}
                              </div>

                              {!task.collapsed && (
                                <>
                                  <div className="task-mode-selector" role="group" aria-label="Task mode">
                                    <button type="button" aria-pressed={!task.runToCompletion} disabled={runtime.status === "running"} onClick={() => { if (task.runToCompletion) toggleAutonomousRunMode(task); }}>Scheduled</button>
                                    <button type="button" aria-pressed={task.runToCompletion} disabled={runtime.status === "running"} onClick={() => { if (!task.runToCompletion) toggleAutonomousRunMode(task); }}>Ongoing</button>
                                  </div>
                                  <textarea
                                    className="autonomous-task-prompt"
                                    aria-label="Task objective"
                                    disabled={runtime.status === "running"}
                                    value={task.prompt}
                                    rows={5}
                                    onChange={(e) => updateAutonomousTask(task.id, { prompt: e.target.value })}
                                    onInput={(e) => resizeAutonomousPrompt(e.currentTarget)}
                                    placeholder="Task objective"
                                  />

                                  {task.runToCompletion && <textarea
                                    className="autonomous-task-criteria" aria-label="Completion criteria" placeholder="Completion criteria"
                                    rows={3} value={task.acceptanceCriteria} disabled={runtime.status === "running"}
                                    onChange={(event) => updateAutonomousTask(task.id, { acceptanceCriteria: event.target.value })}
                                  />}

                                  <div className="autonomous-task-row">
                                    <label>Project</label>
                                    <select
                                      aria-label="Task project"
                                      disabled={runtime.status === "running"}
                                      value={task.projectId || ""}
                                      onChange={(e) => updateAutonomousTask(task.id, { projectId: e.target.value || null })}
                                    >
                                      <option value="">No Project</option>
                                      {repoStore.projects.filter((p) => p.enabled).map((p) => (
                                        <option key={p.id} value={p.id}>{p.name}</option>
                                      ))}
                                    </select>
                                  </div>

                                  <div className="autonomous-task-row split">
                                    <label className="task-network-toggle"><input type="checkbox" checked={task.networkAllowed} disabled={runtime.status === "running"} onChange={(event) => updateAutonomousTask(task.id, { networkAllowed: event.target.checked })} /> Network access</label>
                                    {!task.runToCompletion && <div className="autonomous-task-time-wrap">
                                      <input
                                        type="number"
                                        min="1"
                                        step="1"
                                        aria-label="Task interval"
                                        disabled={runtime.status === "running" || task.intervalUnit === "custom"}
                                        value={task.intervalValue}
                                        onChange={(e) => updateAutonomousTask(task.id, { intervalValue: e.target.value })}
                                        placeholder="Time"
                                      />
                                      <select
                                        aria-label="Interval unit"
                                        disabled={runtime.status === "running"}
                                        value={task.intervalUnit}
                                        onChange={(e) => updateAutonomousTask(task.id, { intervalUnit: e.target.value as AutonomousTaskIntervalUnit })}
                                      >
                                        <option value="seconds">Seconds</option>
                                        <option value="minutes">Minutes</option>
                                        <option value="hours">Hours</option>
                                        <option value="days">Days</option>
                                        <option value="custom">Custom</option>
                                      </select>
                                    </div>}
                                  </div>

                                  {!task.runToCompletion && task.intervalUnit === "custom" && (
                                    <input
                                      className="autonomous-task-custom"
                                      aria-label="Custom schedule"
                                      value={task.customSchedulePrompt}
                                      onChange={(e) => updateAutonomousTask(task.id, { customSchedulePrompt: e.target.value })}
                                      placeholder="Every 2 hours or 2026-11-01T09:00"
                                    />
                                  )}

                                  <div className="autonomous-task-controls">
                                    <button
                                      type="button"
                                      className="setup-btn primary"
                                      onClick={() => { void runAutonomousTask(task, "manual"); }}
                                      disabled={!!autonomousRunningTaskRef.current || isGenerating || runtime.status === "running" || !task.prompt.trim() || (task.runToCompletion && !task.acceptanceCriteria.trim())}
                                    >
                                      <Play size={14} /> {task.runToCompletion ? "Start work" : "Run now"}
                                    </button>
                                    <button
                                      type="button"
                                      className={`setup-btn${runtime.status === "paused" ? " primary" : ""}`}
                                      onClick={() => { void toggleAutonomousPause(task.id); }}
                                      disabled={runtime.status === "idle" && runtime.scheduleKind === "none"}
                                    >
                                      {runtime.status === "paused" || runtime.status === "error" ? <Play size={14} /> : <Pause size={14} />} {runtime.status === "paused" || runtime.status === "error" ? "Resume" : "Pause"}
                                    </button>
                                  </div>

                                  {runtime?.lastError && (
                                    <div style={{ marginTop: 6, fontSize: 11, color: "#d97e7e" }}>
                                      {runtime.lastError}
                                    </div>
                                  )}
                                </>
                              )}

                              {autonomousDeleteConfirmId === task.id && (
                                <div className="autonomous-delete-confirm">
                                  <span>Delete this task?</span>
                                  <div>
                                    <button type="button" className="setup-btn" onClick={() => setAutonomousDeleteConfirmId(null)}>Cancel</button>
                                    <button type="button" className="setup-btn primary" onClick={() => confirmDeleteAutonomousTask(task.id)}>Delete</button>
                                  </div>
                                </div>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    ))}
                  </div>

                  <button type="button" className="setup-btn primary autonomous-add-btn" onClick={addAutonomousTask}>
                    <Plus size={15} /> Add task
                  </button>
                </>
              )}
            </aside>
          )}

          {autonomousPanelEnabled && autonomousPanelCollapsed && (
            <button
              type="button"
              className="autonomous-reveal-handle"
              onClick={() => setAutonomousPanelCollapsed(false)}
              title="Show Auto Tasks"
              aria-label="Show Auto Tasks"
              aria-expanded={false}
            >
              <ArrowRight size={20} aria-hidden="true" />
            </button>
          )}

          {companionPanelEnabled && !companionPanelCollapsed && (
            <CompanionPanel
              state={deriveCompanionState({
                latestEntry: (workLogByTab[activeTab] || [])[((workLogByTab[activeTab] || []).length - 1)] || null,
                isRunning: isGenerating && respondingTab === activeTab,
                isPaused: false,
                // PC-V1-COMPANION-WIRE: streaming/started assistant text on this tab
                // means the model is actively writing, which outranks log-text patterns.
                isWriting: Boolean(isStreamingTextByTab[activeTab]),
              })}
              entries={workLogByTab[activeTab] || []}
              durations={(workLogByTab[activeTab] || []).map((entry, entryIdx, arr) => {
                const next = arr[entryIdx + 1];
                return next && Number.isFinite(next.ts) && Number.isFinite(entry.ts) ? Math.max(0, next.ts - entry.ts) : undefined;
              })}
              isRunning={isGenerating && respondingTab === activeTab}
              assistantName={assistantLabel}
              elapsedSec={(() => {
                if (!(isGenerating && respondingTab === activeTab)) return 0;
                const started = agentStartedAtByTab[activeTab];
                return started ? Math.max(0, Math.floor((runtimeNow - started) / 1000)) : 0;
              })()}
              avatars={companionAvatars}
              companionName={companionName}
              quipMode={companionQuipMode}
              llmQuip={companionLlmQuip}
            />
          )}

          {companionPanelEnabled && companionPanelCollapsed && (
            <button
              type="button"
              className="autonomous-reveal-handle"
              onClick={() => setCompanionPanelCollapsed(false)}
              title="Show Companion / Activity Panel"
              aria-label="Show Companion / Activity Panel"
              aria-expanded={false}
            >
              <ArrowRight size={20} aria-hidden="true" />
            </button>
          )}

          {autonomousThoughtsTaskId && (() => {
            const task = autonomousTasks.find((t) => t.id === autonomousThoughtsTaskId);
            if (!task) return null;
            const runtime = autonomousRuntimeById[task.id] || createIdleAutonomousRuntime();
            const telemetryRows = (runtime.telemetry || []).slice().reverse();
            return (
              <div className="autonomous-overlay" onClick={() => setAutonomousThoughtsTaskId(null)}>
                <div className="autonomous-modal" onClick={(e) => e.stopPropagation()}>
                  <div className="autonomous-modal-top">
                    <strong>{task.title || "Task"} reasoning log</strong>
                    <button type="button" className="setup-btn" onClick={() => setAutonomousThoughtsTaskId(null)}>Close</button>
                  </div>
                  <div style={{ marginBottom: 10, fontSize: 12, opacity: 0.9 }}>
                    Completion mode status: {runtime.completionModeLastStatus} | passes: {runtime.completionPasses} | blockers: {runtime.blockerCount}
                  </div>
                  <div style={{ marginBottom: 10 }}>
                    <strong style={{ fontSize: 12 }}>Run telemetry</strong>
                    <div className="autonomous-telemetry-table">
                      <div className="autonomous-telemetry-row autonomous-telemetry-head">
                        <span>time</span>
                        <span>status</span>
                        <span>latency</span>
                        <span>resources</span>
                        <span>actions</span>
                      </div>
                      {telemetryRows.length ? telemetryRows.map((entry, idx) => (
                        <div key={`${entry.ts}_${idx}`} className="autonomous-telemetry-row">
                          <span>{entry.ts ? new Date(entry.ts * 1000).toLocaleTimeString() : "(n/a)"}</span>
                          <span>{entry.status} {entry.reason ? `| ${entry.reason}` : ""}</span>
                          <span>{Math.round(entry.latencyMs / 1000)}s</span>
                          <span>{entry.projectName} | MCP {entry.mcpCount} | SSH {entry.sshCount}</span>
                          <span>{entry.actionCount} actions | {entry.workLogCount} logs | {entry.assistantChars} chars</span>
                        </div>
                      )) : (
                        <div className="autonomous-telemetry-row">
                          <span>No run telemetry captured yet.</span>
                          <span />
                          <span />
                          <span />
                          <span />
                        </div>
                      )}
                    </div>
                  </div>
                  <strong style={{ fontSize: 12 }}>Event history</strong>
                  <div className="autonomous-modal-body">
                    {(runtime.history || []).length
                      ? runtime.history.join("\n")
                      : "No activity yet."}
                  </div>
                </div>
              </div>
            );
          })()}

          {autonomousCognitiveTaskId && (() => {
            const task = autonomousTasks.find((t) => t.id === autonomousCognitiveTaskId);
            if (!task) return null;
            return (
              <div className="autonomous-overlay" onClick={() => setAutonomousCognitiveTaskId(null)}>
                <div className="autonomous-modal" onClick={(e) => e.stopPropagation()}>
                  <div className="autonomous-modal-top">
                    <strong>{task.title || "Task"} cognitive doc</strong>
                    <button type="button" className="setup-btn" onClick={() => setAutonomousCognitiveTaskId(null)}>Close</button>
                  </div>
                  <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                    <button
                      type="button"
                      className="setup-btn"
                      onClick={() => updateAutonomousTask(task.id, { cognitiveDoc: autonomousCognitiveDocTemplate(task.runToCompletion) })}
                    >
                      Load Skeleton
                    </button>
                    <button
                      type="button"
                      className="setup-btn"
                      onClick={() => updateAutonomousTask(task.id, { cognitiveDoc: "" })}
                    >
                      Clear
                    </button>
                  </div>
                  <textarea
                    className="autonomous-modal-editor"
                    value={task.cognitiveDoc}
                    onChange={(e) => updateAutonomousTask(task.id, { cognitiveDoc: e.target.value })}
                    placeholder="Task-specific cognitive doc / plan scaffold"
                  />
                </div>
              </div>
            );
          })()}
        </div>
      )}
      {!hasChatTabs && currentTab?.type !== "settings" && currentTab?.type !== "workspace" && currentTab?.type !== "runtimes" && (
        <div className="chat-history" ref={historyRef}>
          <div className="empty-state-row">
            <div className="bubble llm empty-state-bubble">
              <p className="empty-state-sentence">
                <strong>{assistantLabel}:</strong> No chats are open. Press <strong>+</strong> on the tab bar, or <strong>File</strong> and then <strong>New tab</strong>, to start a new conversation.
              </p>
            </div>
            <div className="empty-workspace-card">
              <div className="empty-workspace-title">Open Workspace</div>
              <div className="empty-workspace-subtitle">
                Connect projects, reference repos, MCP bridges, and paired devices.
              </div>
              <button
                type="button"
                className="setup-btn primary"
                onClick={() => openWorkspaceTab("Projects")}
              >
                Open Workspace
              </button>
            </div>
          </div>
          <div ref={chatEndRef} />
        </div>
      )}
      {currentTab?.type === "runtimes" && (
        <div className="settings-container">
          <RuntimesManagerPanel mode="manage" />
        </div>
      )}
      {currentTab?.type === "companion" && (
        <div className="settings-container companion-tab-container">
          <CompanionSettingsPanel
            companionName={companionName}
            onCompanionNameChange={(name) => { setCompanionName(name); setAssistantName(name); }}
            onPersonaBlur={handlePersonaBlur}
            onSave={handleSaveCompanion}
            personaPrompt={companionPersonaPrompt}
            onPersonaPromptChange={setCompanionPersonaPrompt}
            avatars={companionAvatars}
            onAvatarChange={(state, dataUrl) => handleCompanionAvatarChange(state, dataUrl)}
            completionSoundEnabled={companionCompletionSound}
            onCompletionSoundChange={setCompanionCompletionSound}
            customChimeDataUrl={companionCustomChime}
            onCustomChimeChange={handleCustomChimeChange}
            savedHint={companionSavedHint}
            quipMode={companionQuipMode}
            onQuipModeChange={(mode) => { setCompanionQuipMode(mode); saveCompanionQuipMode(mode); }}
          />
        </div>
      )}
      {(currentTab?.type === "settings" || currentTab?.type === "workspace") && (
        <div className="settings-container">
          {currentTab?.type === "settings" && settingsTab === "General" && (
            <div className="llm-settings-card">
              <h3>General</h3>
              <p>Customize appearance and persona wiring for this app instance.</p>

              {!readinessChecklistHidden ? <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 8 }}>
                  <strong style={{ color: "var(--app-text)" }}>First-Run Readiness Checklist</strong>
                  <button type="button" className="icon-button" title="Hide readiness checklist" aria-label="Hide readiness checklist" onClick={() => setReadinessChecklistVisible(false)}><X size={16} /></button>
                </div>
                <div style={{ marginBottom: 8, color: isLightMode ? "#425971" : "#b8c3d4", fontSize: 12 }}>
                  {setupChecklistDone}/{setupChecklist.length} complete ({setupChecklistPct}%)
                </div>
                <div style={{ height: 8, borderRadius: 8, overflow: "hidden", background: isLightMode ? "rgba(97, 122, 148, 0.24)" : "rgba(137, 171, 204, 0.2)", marginBottom: 10 }}>
                  <div style={{ height: "100%", width: `${setupChecklistPct}%`, background: isLightMode ? "#3d7dc2" : "#8ab5f2", transition: "width 0.2s ease" }} />
                </div>
                <div style={{ display: "grid", gap: 6 }}>
                  {setupChecklist.map((item) => (
                    <div key={item.id} style={{ display: "grid", gridTemplateColumns: "20px 1fr", gap: 8, alignItems: "start", fontSize: 12, color: "var(--app-text)" }}>
                      <span aria-hidden="true" style={{ color: item.done ? (isLightMode ? "#2b6b2b" : "#7ed37e") : (isLightMode ? "#8d6b2e" : "#d8b26c") }}>
                        {item.done ? "[x]" : "[ ]"}
                      </span>
                      <div>
                        <div style={{ fontWeight: 600 }}>{item.label}</div>
                        {!item.done && <div style={{ opacity: 0.8 }}>{item.hint}</div>}
                      </div>
                    </div>
                  ))}
                </div>
              </div> : (
                <button type="button" className="setup-btn" style={{ display: "inline-flex", alignItems: "center", gap: 8, marginBottom: 14 }} onClick={() => setReadinessChecklistVisible(true)}>
                  <ListChecks size={16} /> Show readiness checklist
                </button>
              )}

              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Assistant name</label>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12, color: "var(--app-muted)" }}>
                  <span>Managed in <strong>Options → Companion</strong> (currently <strong>{companionName}</strong>).</span>
                  <button type="button" className="setup-btn" onClick={() => openCompanionTab()} style={{ padding: "3px 8px", fontSize: 11 }}>
                    Open Companion
                  </button>
                </div>
              </div>

              <div style={{ marginBottom: 14 }}>
                <label htmlFor="theme-preset" style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Theme</label>
                <select
                  id="theme-preset"
                  value={themePreset}
                  onChange={async (e) => {
                    const next = e.target.value as ThemePreset;
                    setThemePreset(next);
                    const nextColor = next === "Custom" ? customThemeColor : THEME_PRESET_COLORS[next as Exclude<ThemePreset, "Custom">];
                    await persistGeneralSettings({ themePreset: next, themeColor: nextColor });
                  }}
                  style={{ minWidth: 240, padding: "8px 10px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)" }}
                >
                  <option value="Black">Black</option>
                  <option value="Blue">Blue</option>
                  <option value="Pink">Pink</option>
                  <option value="Purple">Purple</option>
                  <option value="Silver">Silver</option>
                  <option value="Grey">Grey</option>
                  <option value="Custom">Custom</option>
                </select>
                {themePreset === "Custom" && (
                  <div style={{ marginTop: 10 }}>
                    <input
                      type="color"
                      value={customThemeColor}
                      onChange={(e) => {
                        const val = e.target.value;
                        setCustomThemeColor(val);
                        persistGeneralSettings({ themePreset: "Custom", themeColor: val });
                      }}
                      title="Pick custom app color"
                      style={{ width: 52, height: 34, borderRadius: 6, border: "1px solid #3d3d3d", background: "transparent", padding: 0 }}
                    />
                  </div>
                )}
              </div>

              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Appearance</label>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className={`setup-btn${colorMode === "dark" ? " primary" : ""}`}
                    onClick={async () => {
                      setColorMode("dark");
                      await persistGeneralSettings({ colorMode: "dark" });
                    }}
                  >
                    Dark
                  </button>
                  <button
                    className={`setup-btn${colorMode === "light" ? " primary" : ""}`}
                    onClick={async () => {
                      setColorMode("light");
                      await persistGeneralSettings({ colorMode: "light" });
                    }}
                  >
                    Light
                  </button>
                </div>
              </div>

              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Text &amp; UI size</label>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {UI_SCALE_OPTIONS.map((option) => (
                    <button
                      key={option.label}
                      className={`setup-btn${Math.abs(uiScale - option.value) < 0.001 ? " primary" : ""}`}
                      onClick={() => setUiScale(option.value)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <p style={{ marginTop: 6, marginBottom: 0, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Scales all text and the whole interface. The panels expand to use the extra room.
                </p>
              </div>

              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Recent History Depth</label>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <input
                    type="range"
                    min={6}
                    max={100}
                    step={1}
                    value={historyTurnLimit}
                    onChange={(e) => setHistoryTurnLimit(Number(e.target.value))}
                    onMouseUp={() => void persistGeneralPreference({ historyTurnLimit })}
                    onTouchEnd={() => void persistGeneralPreference({ historyTurnLimit })}
                    onKeyUp={() => void persistGeneralPreference({ historyTurnLimit })}
                    style={{ width: 220 }}
                  />
                  <input
                    type="number"
                    min={6}
                    max={100}
                    step={1}
                    value={historyTurnLimit}
                    onChange={(e) => setHistoryTurnLimit(Math.min(100, Math.max(6, Number(e.target.value) || 24)))}
                    onBlur={() => void persistGeneralPreference({ historyTurnLimit })}
                    style={{ width: 72, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                  />
                  <span style={{ color: "var(--app-text)", fontSize: 12 }}>turns (6–100, default 24)</span>
                </div>
                <p style={{ marginTop: 6, marginBottom: 0, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  How many recent conversation turns Iris packs into live context before relying on summaries and Dataweb recall.
                </p>
              </div>

              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Chat Font Size</label>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <input
                    type="range"
                    min={85}
                    max={135}
                    step={5}
                    value={chatFontScale}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      setChatFontScale(next);
                      chatFontScaleRef.current = next;
                      document.documentElement.style.setProperty("--chat-font-scale", String(normalizeChatFontScale(next)));
                    }}
                    onMouseUp={() => void persistGeneralPreference({ chatFontScale })}
                    onTouchEnd={() => void persistGeneralPreference({ chatFontScale })}
                    style={{ width: 220 }}
                  />
                  <span style={{ color: "var(--app-text)", fontSize: 12 }}>{chatFontScale}% (85%–135%)</span>
                </div>
                <p style={{ marginTop: 6, marginBottom: 0, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Scales chat message text only, via a CSS variable on the chat transcript.
                </p>
              </div>

              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Completion Chime</label>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <button
                    className={`setup-btn${completionSoundEnabled ? " primary" : ""}`}
                    onClick={() => void persistGeneralPreference({ completionSoundEnabled: !completionSoundEnabled })}
                  >
                    Completion Chime: {completionSoundEnabled ? "ON" : "OFF"}
                  </button>
                  <button className="setup-btn" onClick={() => playCompletionChime()}>
                    Test Sound
                  </button>
                </div>
                <p style={{ marginTop: 6, marginBottom: 0, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Plays a subtle Web Audio chime when an Iris turn finishes — helpful when the window or tab is in the background.
                </p>
              </div>

              {/* MAC-6: Duplicate Tab carry-over preferences */}
              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Duplicate Tab Shortcut (⌘⌥T / Ctrl+Alt+T)</label>
                <p style={{ marginTop: 0, marginBottom: 8, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Choose what a duplicated tab carries over from the source chat tab.
                </p>
                <div style={{ display: "grid", gap: 6 }}>
                  {([
                    ["project", "Attached project"],
                    ["overrides", "Tab-level overrides (custom tab role / network)"],
                    ["summary", "Summary / archive digest"],
                    ["taskNotes", "Task notes (human-readable only)"],
                    ["messages", "Full chat history"],
                  ] as Array<[keyof DuplicateTabCarryOver, string]>).map(([key, label]) => (
                    <label key={key} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--app-text)" }}>
                      <input
                        type="checkbox"
                        checked={duplicateTabCarryOver[key]}
                        onChange={(e) => updateDuplicateTabCarryOver({ ...duplicateTabCarryOver, [key]: e.target.checked })}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </div>

              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Settings Backup</label>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <button className="setup-btn" onClick={() => void exportSettingsJson()}>Export Settings JSON</button>
                  {!resetUiConfirm ? (
                    <button className="setup-btn" onClick={() => setResetUiConfirm(true)}>Reset UI Defaults</button>
                  ) : (
                    <>
                      <span style={{ fontSize: 12, color: "#d8b26c" }}>Restore default UI scale and preferences?</span>
                      <button className="setup-btn primary" onClick={() => void resetUiDefaults()}>Yes, reset</button>
                      <button className="setup-btn" onClick={() => setResetUiConfirm(false)}>Cancel</button>
                    </>
                  )}
                </div>
                {!!generalPrefsStatus && (
                  <p style={{ marginTop: 6, marginBottom: 0, fontSize: 11, color: generalPrefsStatus.startsWith("Failed") || generalPrefsStatus.startsWith("Export failed") ? "#e08a8a" : "#6fbf73" }}>
                    {generalPrefsStatus}
                  </p>
                )}
              </div>

              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Keep Iris on top</label>
                <button
                  className={`setup-btn${pinnedOnTop ? " primary" : ""}`}
                  title="Shrink Iris into the corner of the screen and keep it above every other window"
                  onClick={() => { void applyPinnedOnTop(!pinnedOnTop); }}
                >
                  Compact &amp; on top: {pinnedOnTop ? "ON" : "OFF"}
                </button>
                <p style={{ marginTop: 6, marginBottom: 0, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Makes Iris a small window in the bottom-right corner that stays above everything else, so you can chat while working in other apps. Turning it off restores the previous size and position.
                </p>
              </div>

              {!useRustEngine && <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Response wait threshold (minutes)</label>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input
                    type="number"
                    min="0.5"
                    max="30"
                    step="0.5"
                    value={visionTimeoutMinutes}
                    onChange={(e) => setVisionTimeoutMinutes(Math.max(0.5, parseFloat(e.target.value) || 1.5))}
                    onBlur={() => persistGeneralSettings({ visionTimeoutMinutes })}
                    style={{ width: 80, padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                  />
                  <span style={{ color: "var(--app-text)", fontSize: "0.9rem" }}>minutes (default: 1.5)</span>
                </div>
                <p style={{ marginTop: 6, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Iris will ask whether to continue waiting or cancel when any response exceeds this duration.
                </p>
              </div>}

              {!useRustEngine && <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Detailed response progress</label>
                <button
                  className={`setup-btn${detailedProgressEnabled ? " primary" : ""}`}
                  onClick={async () => {
                    const next = !detailedProgressEnabled;
                    setDetailedProgressEnabled(next);
                    await persistGeneralSettings({ detailedProgressEnabled: next });
                  }}
                >
                  Detailed Progress: {detailedProgressEnabled ? "ON" : "OFF"}
                </button>
                <p style={{ marginTop: 6, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Show estimated % completed while Iris is generating a response. May slightly slow down inference.
                </p>
              </div>}

              {/* MAC-W2D-2: Max chat tabs setting */}
              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Max Chat Tabs</label>
                <input
                  type="number"
                  min={MIN_MAX_CHAT_TABS}
                  max={MAX_MAX_CHAT_TABS}
                  value={maxChatTabs}
                  onChange={(e) => {
                    const parsed = Number(e.target.value);
                    if (Number.isFinite(parsed)) {
                      void persistGeneralSettings({ maxChatTabs: parsed });
                    }
                  }}
                  style={{ width: 80, padding: "6px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-panel-bg)", color: "var(--app-text)" }}
                />
                <p style={{ marginTop: 6, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Maximum number of chat tabs (1–{MAX_MAX_CHAT_TABS}). Utility macro-tabs are never blocked.
                </p>
              </div>

            </div>
          )}
          {currentTab?.type === "settings" && settingsTab === "Permissions" && (
            <div className="llm-settings-card">
              <h3>Permissions</h3>
              <p>Control how Iris asks for approval before acting. These settings sync 1:1 with the chat-footer Auto-approve popover.</p>

              <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)", fontWeight: 700 }}>Permissions</label>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                  <button
                    className={`setup-btn${permissionModeIsActive(permissionSettings, "balanced") ? " primary" : ""}`}
                    onClick={() => void persistPermissionSettings({ ...permissionSettings, mode: "balanced", autoApproveEnabled: false })}
                  >
                    Balanced
                  </button>
                  <button
                    className={`setup-btn${permissionModeIsActive(permissionSettings, "always_ask") ? " primary" : ""}`}
                    onClick={() => void persistPermissionSettings({ ...permissionSettings, mode: "always_ask", autoApproveEnabled: false })}
                  >
                    Ask Often
                  </button>
                  <button
                    className={`setup-btn${permissionModeIsActive(permissionSettings, "autopilot") ? " primary" : ""}`}
                    onClick={() => void persistPermissionSettings({ ...permissionSettings, mode: "testing", autoApproveEnabled: true })}
                  >
                    Autopilot
                  </button>
                </div>
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 8 }}>
                  <label style={{ color: "var(--app-text)", fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={permissionSettings.autoApproveEnabled}
                      onChange={(e) => void persistPermissionSettings({ ...permissionSettings, autoApproveEnabled: e.target.checked, mode: e.target.checked ? "testing" : permissionSettings.mode === "testing" ? "balanced" : permissionSettings.mode })}
                      style={{ marginRight: 6 }}
                    />
                    Enabled (Autopilot) — bypass approval pauses for granted categories
                  </label>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 12px", marginBottom: 8, maxWidth: 360 }}>
                  {(["read", "write", "mcp", "execute", "subtasks", "network"] as const).map((category) => (
                    <label key={category} style={{ color: "var(--app-text)", fontSize: 12, opacity: permissionSettings.autoApproveEnabled ? 1 : 0.45 }}>
                      <input
                        type="checkbox"
                        disabled={!permissionSettings.autoApproveEnabled}
                        checked={permissionSettings.autoApproveCategories[category]}
                        onChange={(e) => void persistPermissionSettings({ ...permissionSettings, autoApproveCategories: { ...permissionSettings.autoApproveCategories, [category]: e.target.checked } })}
                        style={{ marginRight: 6 }}
                      />
                      {category === "mcp" ? "MCP / Bridges" : category === "subtasks" ? "Subtasks" : category.charAt(0).toUpperCase() + category.slice(1)}
                    </label>
                  ))}
                </div>

                <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 8 }}>
                  <label style={{ color: "var(--app-text)", fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={permissionSettings.alwaysAllowLowRisk}
                      onChange={(e) => void persistPermissionSettings({ ...permissionSettings, alwaysAllowLowRisk: e.target.checked })}
                      style={{ marginRight: 6 }}
                    />
                    Always allow low-risk actions
                  </label>
                  <label style={{ color: "var(--app-text)", fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={permissionSettings.allowIterationWithoutPrompt}
                      onChange={(e) => void persistPermissionSettings({ ...permissionSettings, allowIterationWithoutPrompt: e.target.checked })}
                      style={{ marginRight: 6 }}
                    />
                    Allow iterative action chains without repeated prompts
                  </label>
                  <label
                    style={{ color: "var(--app-text)", fontSize: 12 }}
                    title="OFF pauses for Resume when a loop guard trips. ON resets the stuck streak, injects a pivot note, and continues autonomously up to 3 times per turn."
                  >
                    <input
                      type="checkbox"
                      checked={permissionSettings.autoRecoverLoopGuard}
                      onChange={(e) => void persistPermissionSettings({ ...permissionSettings, autoRecoverLoopGuard: e.target.checked })}
                      style={{ marginRight: 6 }}
                    />
                    Auto-recover from loop guards (max 3 pivots/turn)
                  </label>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                  <span style={{ color: "var(--app-text)", fontSize: 12 }}>Autopilot confidence threshold</span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    value={permissionSettings.testingConfidenceThreshold}
                    onChange={(e) => {
                      const next = clampScore(Number(e.target.value || 50));
                      void persistPermissionSettings({ ...permissionSettings, testingConfidenceThreshold: next });
                    }}
                    style={{ width: 72, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                  />
                  <span style={{ color: isLightMode ? "#526272" : "#9da8b8", fontSize: 12 }}>/ 100</span>
                </div>
                <p style={{ marginTop: 0, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Autopilot runs tasks to completion on its own and only stops for a real permission approval or a genuine blocker — it will not pause just to ask you to continue. It still asks permission when confidence drops below the threshold below.
                </p>
              </div>

              <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)", fontWeight: 700 }}>Local Terminal (run_command) Auto-Approve Prefixes</label>
                <p style={{ marginTop: 0, marginBottom: 8, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  Commands starting with one of these prefixes run without a prompt inside the active project folder. Destructive commands are always rejected. One prefix per line, or comma-separated.
                </p>
                <textarea
                  value={permissionSettings.terminalAutoApprovePrefixes.join("\n")}
                  onChange={(e) => {
                    const prefixes = e.target.value
                      .split(/[\n,]/)
                      .map((item) => item.trim())
                      .filter((item) => item.length > 0);
                    void persistPermissionSettings({ ...permissionSettings, terminalAutoApprovePrefixes: prefixes });
                  }}
                  rows={6}
                  style={{ width: "100%", maxWidth: 420, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", fontFamily: "monospace", fontSize: 12, resize: "vertical" }}
                />
                <div style={{ marginTop: 8 }}>
                  <button
                    className="setup-btn"
                    onClick={() => void persistPermissionSettings({ ...permissionSettings, terminalAutoApprovePrefixes: [...DEFAULT_TERMINAL_AUTO_APPROVE_PREFIXES] })}
                  >
                    Reset Defaults
                  </button>
                </div>
              </div>

              <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                <span style={{ fontSize: 12, color: "var(--app-muted)" }}>Role definitions have moved to <strong>Workspace → Roles</strong>.</span>
                <button type="button" className="setup-btn" onClick={() => openMacrotab("workspace", "Roles")} style={{ padding: "4px 10px", fontSize: 12 }}>
                  Open Workspace → Roles
                </button>
              </div>
            </div>
          )}
          {currentTab?.type === "settings" && settingsTab === "Memory" && (
            <div className="llm-settings-card">
              <h3>Memory</h3>
              <p>Universal cross-project memory, the IrisWeb inspector, and the Cognitive Doc transparency editor.</p>

              <div style={{ marginBottom: 14 }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>Universal dataweb</label>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <button
                    className={`setup-btn${universalDatawebEnabled ? " primary" : ""}`}
                    onClick={async () => {
                      const next = !universalDatawebEnabled;
                      setUniversalDatawebEnabled(next);
                      await invoke("set_setup_flags", { args: { universalDatawebEnabled: next } });
                    }}
                  >
                    Universal Dataweb: {universalDatawebEnabled ? "ON" : "OFF"}
                  </button>
                  <button
                    className="setup-btn"
                    onClick={async () => {
                      try {
                        await invoke("open_universal_dataweb");
                      } catch (e: any) {
                        alert("Failed to open universal dataweb: " + (e?.message || String(e)));
                      }
                    }}
                  >
                    Open Universal Dataweb
                  </button>
                </div>
                <p style={{ marginTop: 6, fontSize: 11, color: isLightMode ? "#526272" : "#888" }}>
                  When OFF, Iris will ignore and stop writing universal cross-project memory.
                </p>
              </div>

              <IrisWebInspectorPanel activeProjectId={activeProjectId} isLightMode={isLightMode} />

              <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                <div style={{ marginBottom: 8, color: isLightMode ? "#26384d" : "#dbe9ff", fontWeight: 700, fontSize: 12 }}>
                  Cognitive Doc Transparency Editor
                </div>
                <div style={{ display: "grid", gap: 8, fontSize: 12, color: isLightMode ? "#32485e" : "#cfdcf1" }}>
                  <label>
                    Goal ID (optional)
                    <input
                      className="model-input"
                      value={cognitiveGoalDraft}
                      onChange={(e) => setCognitiveGoalDraft(e.target.value)}
                      placeholder={`Defaults to active goal for tab${activeTab}`}
                      style={{ marginTop: 4 }}
                    />
                  </label>
                  <label>
                    Doc Type
                    <input
                      className="model-input"
                      value={cognitiveDocTypeDraft}
                      onChange={(e) => setCognitiveDocTypeDraft(e.target.value)}
                      placeholder="planning_logs"
                      style={{ marginTop: 4 }}
                    />
                  </label>
                  <label>
                    Context Slice Max Characters
                    <input
                      className="model-input"
                      value={cognitiveDocMaxCharsDraft}
                      onChange={(e) => setCognitiveDocMaxCharsDraft(e.target.value)}
                      placeholder="6000"
                      style={{ marginTop: 4 }}
                    />
                  </label>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button className="setup-btn" type="button" onClick={() => { void loadCognitiveDocSliceFromSettings(); }} disabled={cognitiveDocBusy}>Load Slice</button>
                    <button className="setup-btn" type="button" onClick={() => { void refreshCognitiveDocMetadataFromSettings(); }} disabled={cognitiveDocBusy}>Refresh Metadata</button>
                    <button className="setup-btn" type="button" onClick={() => { void resetRuntimeFromSettings(); }} disabled={runtimeControlBusy}>Reset Runtime Idle</button>
                  </div>
                  <label>
                    Available Lanes For Goal
                    <select
                      className="model-input"
                      value={cognitiveDocTypeDraft}
                      onChange={(e) => setCognitiveDocTypeDraft(e.target.value)}
                      style={{ marginTop: 4 }}
                    >
                      <option value={cognitiveDocTypeDraft}>{cognitiveDocTypeDraft || "planning_logs"}</option>
                      {cognitiveDocNodes
                        .filter((node) => !!node.docType)
                        .map((node) => (
                          <option key={`${node.docType}_${node.latestVersion}`} value={node.docType}>
                            {node.docType} (latest v{node.latestVersion})
                          </option>
                        ))}
                    </select>
                  </label>
                  <textarea
                    className="chat-input"
                    style={{ minHeight: 100, resize: "vertical" }}
                    readOnly
                    value={cognitiveDocSlice}
                    placeholder="Loaded cognitive doc context slice appears here..."
                  />
                  <textarea
                    className="chat-input"
                    style={{ minHeight: 90, resize: "vertical" }}
                    value={cognitiveDocAppendText}
                    onChange={(e) => setCognitiveDocAppendText(e.target.value)}
                    placeholder="Append a note to this goal/doc lane..."
                  />
                  <button
                    className="setup-btn"
                    type="button"
                    onClick={() => { void appendCognitiveDocNoteFromSettings(); }}
                    disabled={cognitiveDocBusy || !cognitiveDocAppendText.trim()}
                  >
                    Append Note
                  </button>
                  <div style={{ fontSize: 11, opacity: 0.9 }}>
                    {cognitiveDocStatus || "Use Refresh Metadata to inspect lanes and versions for the active goal."}
                  </div>
                </div>
              </div>
            </div>
          )}
          {currentTab?.type === "settings" && settingsTab === "Identity" && (
            <div className="llm-settings-card">
              <h3>Identity</h3>
              <p>Core persona, user persona overlay, and companion identity wiring for this app instance.</p>

              <div style={{ marginBottom: 8, fontSize: 13, color: "var(--app-text)" }}>Core persona prompt</div>
              <textarea
                value={corePersonaPrompt}
                readOnly
                style={{ width: "100%", minHeight: 170, background: isLightMode ? "rgba(86, 112, 138, 0.10)" : "rgba(18, 24, 31, 0.95)", color: "var(--app-text)", border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, boxSizing: "border-box", opacity: 0.92 }}
              />
              <div style={{ marginTop: 14, marginBottom: 8, fontSize: 13, color: "var(--app-text)" }}>User persona overlay</div>
              <textarea
                value={userPersonaPrompt}
                onChange={(e) => {
                  const next = e.target.value;
                  setUserPersonaPrompt(next);
                  setUserPersonaDirty(next !== userPersonaSavedPrompt);
                }}
                onBlur={() => {
                  // MAC-2: Auto-save on blur for hot-apply identity changes
                  if (userPersonaDirty) {
                    saveUserPersonaPrompt();
                  }
                }}
                rows={8}
                placeholder="Add your style preferences, behavior constraints, and response preferences here."
                style={{ width: "100%", minHeight: 180, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, boxSizing: "border-box" }}
              />
              <div style={{ marginTop: 8, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button className={`setup-btn${userPersonaDirty ? " primary" : ""}`} disabled={!userPersonaDirty} onClick={saveUserPersonaPrompt}>
                  {userPersonaDirty ? "Save User Persona" : "Saved"}
                </button>
                {/* MAC-2: Removed unnecessary Reload button - auto-saves on blur instead */}
                {userPersonaActive && (
                  <span style={{ fontSize: 11, color: "#6fbf73" }}>Active in live agent turns</span>
                )}
              </div>
              <div style={{ marginTop: 12 }}>
                <button type="button" className="setup-btn" onClick={() => openCompanionTab()}>Open Companion Tab</button>
              </div>
            </div>
          )}
          {currentTab?.type === "workspace" && workspaceTab === "Repos" && (
            <div className="llm-settings-card">
              <h3>Repositories</h3>
              <p>Add one or more repository folders, then choose files/folders Iris should reference. Repositories are reference-only and are not used as the direct write root.</p>
              <div style={{ marginBottom: 12, border: "1px solid var(--app-border)", background: isLightMode ? "rgba(86, 112, 138, 0.14)" : "#17202a", borderRadius: 8, padding: "9px 10px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <button
                    className={`setup-btn${reposContextActive ? " primary" : ""}`}
                    onClick={async () => {
                      const next = !reposEnabled;
                      setReposEnabled(next);
                      await invoke("set_setup_flags", { args: { reposEnabled: next } });
                    }}
                  >
                    Repo Context: {reposContextActive ? "ON" : "OFF"}
                  </button>
                  <span style={{ fontSize: 12, color: isLightMode ? "#2f4359" : "#cfd9e8" }}>
                    Toggle whether Iris should regard or disregard your configured repository context during responses.
                  </span>
                </div>
                <div style={{ marginTop: 6, fontSize: 12, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                  Turning this off can significantly improve speed and reduce cognitive bandwidth usage, especially on lower-powered devices.
                </div>
              </div>
              <div style={{ marginBottom: 12, border: "1px solid var(--app-border)", background: isLightMode ? "rgba(86, 112, 138, 0.14)" : "#17202a", borderRadius: 8, padding: "9px 10px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: isLightMode ? "#2f4359" : "#cfd9e8" }}>
                    Semantic codebase index: {Object.keys(codebaseIndexStatus).length > 0 ? `${codebaseIndexStatus[Object.keys(codebaseIndexStatus)[0]]?.totalChunks ?? 0} chunks indexed` : "loading..."}
                  </span>
                  <button
                    className="setup-btn"
                    disabled={indexAllStatus.active}
                    onClick={async () => {
                      const targets = repoStore.repos.filter((r) => r.enabled);
                      setIndexAllStatus({ active: true, current: 0, total: targets.length, currentRepoName: "", summary: "" });
                      let doneCount = 0;
                      let totalChunks = 0;
                      for (const repo of targets) {
                        setCodebaseIndexBusy((prev) => ({ ...prev, [repo.id]: true }));
                        setCodebaseIndexError((prev) => ({ ...prev, [repo.id]: "" }));
                        setIndexAllStatus((prev) => ({ ...prev, current: doneCount + 1, currentRepoName: repo.name }));
                        try {
                          const report = await invoke<{ repoId: string; chunksIndexed: number; filesIndexed: number }> ("index_repo_codebase", { repoId: repo.id, repoPath: repo.path });
                          setCodebaseIndexStatus((prev) => ({ ...prev, [repo.id]: { totalChunks: report.chunksIndexed, repoChunks: report.chunksIndexed, detail: `${report.chunksIndexed} chunks from ${report.filesIndexed} files`, connected: true } }));
                          totalChunks += report.chunksIndexed;
                          doneCount += 1;
                        } catch (err) {
                          setCodebaseIndexError((prev) => ({ ...prev, [repo.id]: String(err) }));
                          setIndexAllStatus({ active: false, current: doneCount, total: targets.length, currentRepoName: repo.name, summary: `Index failed for ${repo.name}: ${String(err)}` });
                        } finally {
                          setCodebaseIndexBusy((prev) => ({ ...prev, [repo.id]: false }));
                        }
                      }
                      // Keep a previously recorded failure visible; otherwise show the success summary.
                      setIndexAllStatus((prev) => prev.summary.startsWith("Index failed") ? prev : { active: false, current: doneCount, total: targets.length, currentRepoName: "", summary: `Indexed ${doneCount} repos (${totalChunks} chunks)` });
                    }}
                  >
                    {indexAllStatus.active ? "Indexing..." : "Index All for Semantic Search"}
                  </button>
                  {!!indexAllStatus.active && (
                    <span className="index-all-progress" style={{ fontSize: 12, color: "#8fb2ff" }}>
                      Indexing {indexAllStatus.current}/{indexAllStatus.total} ({indexAllStatus.currentRepoName})…
                    </span>
                  )}
                  {!indexAllStatus.active && !!indexAllStatus.summary && (
                    <span className="index-all-progress" style={{ fontSize: 12, color: indexAllStatus.summary.startsWith("Index failed") ? "#e08a8a" : "#6fbf73" }}>
                      {indexAllStatus.summary}
                    </span>
                  )}
                </div>
              </div>
              <div className="llm-settings-actions" style={{ marginBottom: 12 }}>
                <button className="setup-btn primary" onClick={handleAddRepoFolder}>Add Repository Folder</button>
                <button className="setup-btn" onClick={handleRefreshAllRepos}>Refresh All</button>
                <button
                  className="setup-btn"
                  onClick={async () => {
                    const next: RepoProjectStore = {
                      ...repoStore,
                      repos: repoStore.repos.map((r) => ({ ...r, selectedEntryIds: r.entries.map((e) => e.id) })),
                    };
                    await persistRepoStore(next);
                  }}
                >
                  Select All
                </button>
                <button
                  className="setup-btn"
                  onClick={async () => {
                    const next: RepoProjectStore = {
                      ...repoStore,
                      repos: repoStore.repos.map((r) => ({ ...r, selectedEntryIds: [] })),
                    };
                    await persistRepoStore(next);
                  }}
                >
                  Select None
                </button>
              </div>

              <div className="workspace-repos-list" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {repoStore.repos.map((repo) => (
                  <div key={repo.id} style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, flexWrap: "wrap" }}>
                      <input
                        value={repo.name}
                        onChange={async (e) => {
                          const name = e.target.value;
                          const next: RepoProjectStore = {
                            ...repoStore,
                            repos: repoStore.repos.map((r) => r.id === repo.id ? { ...r, name } : r),
                          };
                          await persistRepoStore(next);
                        }}
                        style={{ minWidth: 210, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                      />
                      <label style={{ fontSize: 12, color: "var(--app-text)" }}>
                        <input
                          type="checkbox"
                          checked={repo.enabled}
                          onChange={async (e) => {
                            const enabled = e.target.checked;
                            const next: RepoProjectStore = {
                              ...repoStore,
                              repos: repoStore.repos.map((r) => r.id === repo.id ? { ...r, enabled } : r),
                            };
                            await persistRepoStore(next);
                          }}
                          style={{ marginRight: 6 }}
                        />
                        Enabled
                      </label>
                      <button
                        className="setup-btn"
                        onClick={async () => {
                          const proceed = await askCenteredConfirm({
                            title: "Remove Repository",
                            message: `Remove repository "${repo.name}" from settings?`,
                            confirmLabel: "Remove",
                            cancelLabel: "Cancel",
                          });
                          if (!proceed) return;
                          const nextRepos = repoStore.repos.filter((r) => r.id !== repo.id);
                          const nextProjects = repoStore.projects.map((p) => ({
                            ...p,
                            repoIds: p.repoIds.filter((rid) => rid !== repo.id),
                            entryIds: p.entryIds.filter((eid) => !repo.entries.some((e) => e.id === eid)),
                            mcpIds: p.mcpIds || [],
                          }));
                          await persistRepoStore({ ...repoStore, repos: nextRepos, projects: nextProjects });
                        }}
                      >
                        Remove
                      </button>
                    </div>
                    <div style={{ fontSize: 12, color: isLightMode ? "#495a6a" : "#a7a7a7", marginBottom: 8 }}>{repo.path}</div>
                    {!!repoAutoStatus[repo.id] && (
                      <div style={{ fontSize: 12, color: "#8fb2ff", marginBottom: 8 }}>{repoAutoStatus[repo.id]}</div>
                    )}
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                      <button
                        className="setup-btn"
                        onClick={async () => {
                          try {
                            await invoke("open_repo_dataweb", { repoId: repo.id });
                          } catch (err) {
                            setRepoActionStatus((prev) => ({ ...prev, [repo.id]: `Open Dataweb failed: ${String(err)}` }));
                          }
                        }}
                      >
                        Open Repo Dataweb
                      </button>
                      <button
                        className={`setup-btn${repo.datawebEnabled !== false ? " primary" : ""}`}
                        onClick={async () => {
                          const next = repo.datawebEnabled === false;
                          const updated: RepoProjectStore = {
                            ...repoStore,
                            repos: repoStore.repos.map((r) => r.id === repo.id ? { ...r, datawebEnabled: next } : r),
                          };
                          await persistRepoStore(updated);
                        }}
                      >
                        Dataweb {repo.datawebEnabled !== false ? "ON" : "OFF"}
                      </button>
                      <button
                        className="setup-btn"
                        disabled={!!repoActionBusy[repo.id]}
                        onClick={async () => {
                          setRepoActionBusy((prev) => ({ ...prev, [repo.id]: true }));
                          setRepoActionStatus((prev) => ({ ...prev, [repo.id]: "Updating from remote..." }));
                          try {
                            const result = await invoke<string>("update_repo_from_remote", { repoPath: repo.path });
                            setRepoActionStatus((prev) => ({ ...prev, [repo.id]: result }));
                            await handleRefreshRepo(repo.id);
                          } catch (err) {
                            setRepoActionStatus((prev) => ({ ...prev, [repo.id]: `Update failed: ${String(err)}` }));
                          } finally {
                            setRepoActionBusy((prev) => ({ ...prev, [repo.id]: false }));
                          }
                        }}
                      >
                        Update from Remote
                      </button>
                      <button
                        className="setup-btn"
                        disabled={!!repoActionBusy[repo.id]}
                        onClick={async () => {
                          setRepoActionBusy((prev) => ({ ...prev, [repo.id]: true }));
                          setRepoActionStatus((prev) => ({ ...prev, [repo.id]: "Installing dependencies..." }));
                          try {
                            const result = await invoke<string>("install_repo_dependencies");
                            setRepoActionStatus((prev) => ({ ...prev, [repo.id]: result }));
                          } catch (err) {
                            setRepoActionStatus((prev) => ({ ...prev, [repo.id]: `Install failed: ${String(err)}` }));
                          } finally {
                            setRepoActionBusy((prev) => ({ ...prev, [repo.id]: false }));
                          }
                        }}
                      >
                        Install Dependencies
                      </button>
                      {!!repoActionStatus[repo.id] && (
                        <div style={{ width: "100%", fontSize: 12, color: repoActionStatus[repo.id].startsWith("Update failed") || repoActionStatus[repo.id].startsWith("Install failed") || repoActionStatus[repo.id].startsWith("Open Dataweb failed") ? "#e08a8a" : "#6fbf73" }}>
                          {repoActionStatus[repo.id]}
                        </div>
                      )}
                      <span style={{ fontSize: 11, color: codebaseIndexStatus[repo.id]?.connected ? "#6fbf73" : "#c98a4b", border: "1px solid var(--app-border)", borderRadius: 999, padding: "2px 8px" }}>
                        {codebaseIndexStatus[repo.id] ? `${codebaseIndexStatus[repo.id].repoChunks} chunks` : "index: unknown"}
                      </span>
                      <button
                        className="setup-btn"
                        disabled={!!codebaseIndexBusy[repo.id]}
                        onClick={async () => {
                          setCodebaseIndexBusy((prev) => ({ ...prev, [repo.id]: true }));
                          setCodebaseIndexError((prev) => ({ ...prev, [repo.id]: "" }));
                          try {
                            const report = await invoke<{ repoId: string; chunksIndexed: number; filesIndexed: number; elapsedMs: number }> ("index_repo_codebase", { repoId: repo.id, repoPath: repo.path });
                            setCodebaseIndexStatus((prev) => ({ ...prev, [repo.id]: { totalChunks: report.chunksIndexed, repoChunks: report.chunksIndexed, detail: `${report.chunksIndexed} chunks from ${report.filesIndexed} files in ${report.elapsedMs}ms`, connected: true } }));
                          } catch (err) {
                            setCodebaseIndexError((prev) => ({ ...prev, [repo.id]: String(err) }));
                          } finally {
                            setCodebaseIndexBusy((prev) => ({ ...prev, [repo.id]: false }));
                          }
                        }}
                      >
                        {codebaseIndexBusy[repo.id] ? "Indexing..." : "Index for Semantic Search"}
                      </button>
                      <button
                        className="setup-btn"
                        onClick={async () => {
                          setCodebaseIndexError((prev) => ({ ...prev, [repo.id]: "" }));
                          try {
                            await invoke<string> ("clear_repo_codebase_index", { repoId: repo.id });
                            setCodebaseIndexStatus((prev) => ({ ...prev, [repo.id]: { totalChunks: 0, repoChunks: 0, detail: "Index cleared", connected: true } }));
                          } catch (err) {
                            setCodebaseIndexError((prev) => ({ ...prev, [repo.id]: String(err) }));
                          }
                        }}
                      >
                        Clear Index
                      </button>
                      {!!codebaseIndexError[repo.id] && (
                        <div style={{ fontSize: 12, color: "#e08a8a", marginBottom: 4 }}>{codebaseIndexError[repo.id]}</div>
                      )}
                      <button
                        className="setup-btn"
                        onClick={async () => {
                          await handleRefreshRepo(repo.id);
                        }}
                      >
                        Refresh
                      </button>
                      <button
                        className="setup-btn"
                        onClick={async () => {
                          await handleAutoSelectRepoEntries(repo.id);
                        }}
                        disabled={repoAutoSelectingId === repo.id}
                      >
                        {repoAutoSelectingId === repo.id ? "Automatic..." : "Automatic"}
                      </button>
                      <button
                        className="setup-btn"
                        onClick={async () => {
                          const next: RepoProjectStore = {
                            ...repoStore,
                            repos: repoStore.repos.map((r) => r.id === repo.id ? { ...r, selectedEntryIds: r.entries.map((e) => e.id) } : r),
                          };
                          await persistRepoStore(next);
                        }}
                      >
                        All
                      </button>
                      <button
                        className="setup-btn"
                        onClick={async () => {
                          const next: RepoProjectStore = {
                            ...repoStore,
                            repos: repoStore.repos.map((r) => r.id === repo.id ? { ...r, selectedEntryIds: [] } : r),
                          };
                          await persistRepoStore(next);
                        }}
                      >
                        None
                      </button>
                    </div>
                    <div className="workspace-repo-tree" style={{ border: "1px solid #323232", borderRadius: 8, padding: 8, overflowX: "hidden" }}>
                      {buildRepoTree(repo).map((node) => {
                        const renderNode = (n: RepoTreeNode, depth: number) => {
                          const expanded = n.isDir ? isRepoNodeExpanded(repo.id, n.path, depth) : false;
                          const isChecked = isRepoNodeChecked(repo, n);
                          return (
                            <div key={`${repo.id}_${n.id}_${depth}`}>
                              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--app-text)", padding: "4px 0", paddingLeft: depth * 14 }}>
                                {n.isDir ? (
                                  <button
                                    className="setup-btn"
                                    style={{ padding: "1px 8px", minWidth: 28 }}
                                    onClick={() => toggleRepoNodeExpanded(repo.id, n.path)}
                                  >
                                    {expanded ? "-" : "+"}
                                  </button>
                                ) : (
                                  <span style={{ width: 28 }} />
                                )}
                                <input
                                  type="checkbox"
                                  className="repo-tree-checkbox"
                                  checked={isChecked}
                                  disabled={!n.isDir && !n.entryId}
                                  onChange={async () => {
                                    // MAC-5: cascading toggle — parent folders select/clear all nested entries.
                                    await toggleRepoNodeSelection(repo.id, n);
                                  }}
                                />
                                <span style={{ minWidth: 44, color: "#9db8ff" }}>{n.isDir ? "DIR" : "FILE"}</span>
                                <span style={{ flex: 1 }}>{n.name}</span>
                                <span style={{ color: isLightMode ? "#56697c" : "#9f9f9f" }}>{formatBytes(n.sizeBytes || 0)}</span>
                              </div>
                              {n.isDir && expanded && n.children.map((c) => renderNode(c, depth + 1))}
                            </div>
                          );
                        };
                        return renderNode(node, 0);
                      })}
                    </div>
                  </div>
                ))}
                {!repoStore.repos.length && (
                  <div style={{ color: "#aaa", fontSize: 13 }}>No repository folders added yet.</div>
                )}
              </div>

              <div style={{ marginTop: 14, marginBottom: 14, borderTop: "1px solid #2f2f2f", paddingTop: 12 }}>
                <h4 style={{ margin: "0 0 8px 0", color: "var(--app-text)" }}>{assistantLabel} Repo Assistant</h4>
                {!networkEnabled && (
                  <div style={{ marginBottom: 10, padding: "8px 12px", borderRadius: 7, background: isLightMode ? "rgba(170, 131, 50, 0.12)" : "#1e1a12", border: `1px solid ${isLightMode ? "rgba(170, 131, 50, 0.34)" : "#4a3e1a"}`, color: isLightMode ? "#70531a" : "#d9c27a", fontSize: 12 }}>
                    Network is disabled. Enable Network in the <strong>Network</strong> tab to use {assistantLabel} Repo Assistant.
                  </div>
                )}
                <div style={{ opacity: networkEnabled ? 1 : 0.38, pointerEvents: networkEnabled ? "auto" : "none", transition: "opacity 0.2s" }}>
                  <p style={{ marginTop: 0, fontSize: 12, color: isLightMode ? "#455566" : "#b9b9b9" }}>
                    Ask {assistantLabel} which repositories to add, or paste a Git URL and ask it to install into a selected repository folder.
                  </p>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
                    <span style={{ color: "var(--app-text)", fontSize: 12 }}>Install target</span>
                    <select
                      value={repoAssistantTargetRepoId}
                      onChange={(e) => setRepoAssistantTargetRepoId(e.target.value)}
                      style={{ minWidth: 220, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                    >
                      <option value="">No target selected</option>
                      {repoStore.repos.map((repo) => (
                        <option key={repo.id} value={repo.id}>{repo.name}</option>
                      ))}
                    </select>
                  </div>
                  <div style={{ border: "1px solid var(--app-border)", borderRadius: 8, maxHeight: 170, overflowY: "auto", padding: 8, background: "var(--app-panel-bg)", marginBottom: 8 }}>
                    {repoAssistantMessages.map((m, i) => (
                      <div key={i} style={{ fontSize: 12, color: m.role === "assistant" ? (isLightMode ? "#29435e" : "#d8e7ff") : "var(--app-text)", marginBottom: 6 }}>
                        <strong>{m.role === "assistant" ? assistantLabel : "You"}:</strong> {m.text}
                      </div>
                    ))}
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      value={repoAssistantInput}
                      onChange={(e) => setRepoAssistantInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          sendRepoAssistantMessage();
                        }
                      }}
                      placeholder="Ask about repos, or paste a Git URL..."
                      style={{ flex: 1, padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                    />
                    <button className={`setup-btn${repoAssistantBusy ? "" : " primary"}`} onClick={sendRepoAssistantMessage} disabled={repoAssistantBusy}>
                      {repoAssistantBusy ? "Working..." : "Send"}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
          {currentTab?.type === "workspace" && workspaceTab === "Projects" && (
            <div className="llm-settings-card">
              <h3>Projects</h3>
              <p>
                Projects combine reference context from Repos with bridges and an optional direct manipulation root. Repos stay reference-only; the chosen root project folder is where Iris performs direct filesystem edits when available.
              </p>
              {(!reposContextActive || !mcpContextActive) && (
                <div style={{ marginBottom: 12, fontSize: 12, color: isLightMode ? "#74591f" : "#d9c58d", border: `1px solid ${isLightMode ? "rgba(170, 131, 50, 0.34)" : "#5a5136"}`, background: isLightMode ? "rgba(170, 131, 50, 0.10)" : "#2b2517", borderRadius: 8, padding: "8px 10px" }}>
                  Context toggles are currently limiting project tooling: Repos {reposContextActive ? "ON" : "OFF"}, MCP {mcpContextActive ? "ON" : "OFF"}.
                  Your project selections remain saved and will be used again when these toggles are turned back ON.
                </div>
              )}
              <div className="llm-settings-actions" style={{ marginBottom: 12 }}>
                <button
                  className="setup-btn primary"
                  disabled={menuLocked}
                  onClick={async () => {
                    const p: ProjectDef = {
                      id: makeId("proj"),
                      name: `Project ${repoStore.projects.length + 1}`,
                      enabled: true,
                      description: "",
                      manipulationRootPath: "",
                      datawebEnabled: true,
                      godotVersionCached: "",
                      lastBridgeSyncAt: 0,
                      lastFullProjectPullAt: 0,
                      repoIds: [],
                      entryIds: [],
                      mcpIds: [],
                      sshIds: [],
                      connectionPriority: [],
                      appendedProjectIds: [],
                      primaryRoleId: "auto",
                      secondaryRoleIds: [],
                    };
                    // Newest-first: prepend so the new card is visible without scrolling.
                    await persistRepoStore(prependProject(repoStore, p));
                    setLastCreatedProjectName(p.name);
                    showRuntimeToast(`Added "${p.name}"`, 3200);
                  }}
                >
                  New Project
                </button>
                {lastCreatedProjectName && (
                  <span style={{ fontSize: 12, color: isLightMode ? "#2f6b2f" : "#7dd87d", alignSelf: "center" }}>
                    Added "{lastCreatedProjectName}"
                  </span>
                )}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {repoStore.projects.map((project) => {
                  const linkedRepos = repoStore.repos.filter((r) => project.repoIds.includes(r.id));
                  const availableEntries = linkedRepos.flatMap((r) => r.entries.filter((e) => r.selectedEntryIds.includes(e.id)));
                  const connectionItems: { key: string; kind: "folder" | "repo" | "mcp" | "ssh"; name: string }[] = [
                    ...(((project.manipulationRootPath || "").trim()) ? [{ key: "project", kind: "folder" as const, name: "Project folder (direct file access)" }] : []),
                    ...repoStore.repos.filter((r) => project.repoIds.includes(r.id)).map((r) => ({ key: r.id, kind: "repo" as const, name: r.name })),
                    ...(llmCapabilities.mcpAvailable ? repoStore.mcps.filter((m) => (project.mcpIds || []).includes(m.id)).map((m) => ({ key: m.id, kind: "mcp" as const, name: m.name })) : []),
                    ...repoStore.sshs.filter((s) => (project.sshIds || []).includes(s.id)).map((s) => ({ key: s.id, kind: "ssh" as const, name: s.name })),
                  ];
                  const connPriority = project.connectionPriority || [];
                  const orderedConnections = [...connectionItems].sort((a, b) => {
                    const ia = connPriority.indexOf(a.key);
                    const ib = connPriority.indexOf(b.key);
                    if (ia === -1 && ib === -1) return 0;
                    if (ia === -1) return 1;
                    if (ib === -1) return -1;
                    return ia - ib;
                  });
                  return (
                    <div key={project.id} style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)", width: "100%", boxSizing: "border-box", minWidth: 0 }}>
                      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, flexWrap: "wrap" }}>
                        <input
                          value={project.name}
                          onChange={async (e) => {
                            const name = e.target.value;
                            await persistRepoStore({
                              ...repoStore,
                              projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, name } : p),
                            });
                          }}
                          style={{ minWidth: 210, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                        />
                        <label style={{ fontSize: 12, color: "var(--app-text)" }}>
                          <input
                            type="checkbox"
                            checked={project.enabled}
                            onChange={async (e) => {
                              const enabled = e.target.checked;
                              await persistRepoStore({
                                ...repoStore,
                                projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, enabled } : p),
                              });
                            }}
                            style={{ marginRight: 6 }}
                          />
                          Enabled
                        </label>
                        <label style={{ fontSize: 12, color: "var(--app-text)", border: "1px solid var(--app-border)", borderRadius: 6, padding: "4px 8px" }}>
                          <input
                            type="checkbox"
                            checked={project.datawebEnabled !== false}
                            onChange={async (e) => {
                              const datawebEnabled = e.target.checked;
                              await persistRepoStore({
                                ...repoStore,
                                projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, datawebEnabled } : p),
                              });
                            }}
                            style={{ marginRight: 6 }}
                          />
                          Project dataweb ON
                        </label>
                        <button
                          className="setup-btn"
                          onClick={async () => {
                            try {
                              await invoke("open_project_dataweb", { projectId: project.id });
                            } catch (e: any) {
                              alert("Failed to open project dataweb: " + (e?.message || String(e)));
                            }
                          }}
                        >
                          Open Dataweb
                        </button>
                        <button
                          className="setup-btn"
                          onClick={async () => {
                            const proceed = await askCenteredConfirm({
                              title: "Remove Project",
                              message: `Remove project \"${project.name}\" from settings?`,
                              confirmLabel: "Remove",
                              cancelLabel: "Cancel",
                            });
                            if (!proceed) return;
                            const nextProjects = repoStore.projects.filter((p) => p.id !== project.id);
                            const nextMap = { ...tabProjectMap };
                            for (const [k, v] of Object.entries(nextMap)) {
                              if (v === project.id) nextMap[Number(k)] = null;
                            }
                            setTabProjectMap(nextMap);
                            await persistRepoStore({ ...repoStore, projects: nextProjects });
                          }}
                        >
                          Remove
                        </button>
                      </div>

                      <div style={{ marginBottom: 8 }}>
                        <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>
                          Model override (optional)
                        </label>
                        <select
                          value={project.modelOverride || ""}
                          onChange={async (e) => {
                            const modelOverride = e.target.value.trim() || undefined;
                            await persistRepoStore({
                              ...repoStore,
                              projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, modelOverride } : p),
                            });
                          }}
                          style={{ width: "100%", padding: "7px 9px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)" }}
                        >
                          <option value="">Default / Global binding</option>
                          {discoveredModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name || m.id}
                            </option>
                          ))}
                        </select>
                        <div style={{ marginTop: 4, fontSize: 11, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                          When set, this model wins over the global organizer binding for turns in this project.
                        </div>
                      </div>
                      <div style={{ marginBottom: 8 }}>
                        <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Description</label>
                        <textarea
                          value={projectDescriptionDrafts[project.id] ?? project.description}
                          onChange={(e) => {
                            const draft = e.target.value;
                            setProjectDescriptionDrafts((prev) => ({ ...prev, [project.id]: draft }));
                            setProjectDescriptionDirty((prev) => ({ ...prev, [project.id]: true }));
                            queueProjectDraftAutosave(project.id);
                          }}
                          rows={3}
                          style={{ width: "100%", boxSizing: "border-box", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", padding: 8 }}
                        />
                        <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                          <button
                            className={`setup-btn${projectDescriptionDirty[project.id] ? " primary" : ""}`}
                            disabled={!projectDescriptionDirty[project.id]}
                            onClick={async () => {
                              await saveProjectDescription(project.id);
                            }}
                          >
                            {projectDescriptionDirty[project.id] ? "Save Project" : "Saved"}
                          </button>
                          <span style={{ fontSize: 12, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                            Toggles, repos & bridges save automatically.
                          </span>
                        </div>
                      </div>

                      <div style={{ marginBottom: 8 }}>
                        <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Project folder (direct file access)</label>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                          <input
                            value={projectManipulationRootDrafts[project.id] ?? project.manipulationRootPath ?? ""}
                            onChange={(e) => {
                              const draft = e.target.value;
                              setProjectManipulationRootDrafts((prev) => ({ ...prev, [project.id]: draft }));
                              setProjectDescriptionDirty((prev) => ({ ...prev, [project.id]: true }));
                              queueProjectDraftAutosave(project.id);
                            }}
                            placeholder="Choose the root project folder for Iris to edit directly"
                            style={{ flex: 1, minWidth: 280, padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                          />
                          <button
                            className="setup-btn"
                            onClick={async () => {
                              try {
                                const picked = await invoke("pick_repo_folder") as string | null;
                                if (!picked) return;
                                setProjectManipulationRootDrafts((prev) => ({ ...prev, [project.id]: picked }));
                                setProjectDescriptionDirty((prev) => ({
                                  ...prev,
                                  [project.id]: picked.trim() !== (project.manipulationRootPath || "").trim() || (projectDescriptionDrafts[project.id] ?? project.description ?? "").trim() !== (project.description || "").trim(),
                                }));
                              } catch (e: any) {
                                alert("Failed to pick manipulation root: " + (e?.message || String(e)));
                              }
                            }}
                          >
                            Pick Folder
                          </button>
                          <button
                            className="setup-btn"
                            onClick={() => {
                              setProjectManipulationRootDrafts((prev) => ({ ...prev, [project.id]: "" }));
                              setProjectDescriptionDirty((prev) => ({
                                ...prev,
                                [project.id]: (projectDescriptionDrafts[project.id] ?? project.description ?? "").trim() !== (project.description || "").trim() || !!(project.manipulationRootPath || "").trim(),
                              }));
                            }}
                          >
                            Clear
                          </button>
                        </div>
                        <div style={{ marginTop: 6, fontSize: 12, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                          Point this at the project's folder on disk (e.g. your Godot project) so Iris can read and edit its files directly. When both this folder and an MCP bridge are available, Iris usually prefers direct file work here and reserves the bridge for engine-specific actions.
                        </div>
                      </div>

                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Associated repositories</div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          {repoStore.repos.map((repo) => (
                            <label key={repo.id} style={{ fontSize: 12, color: "var(--app-text)", border: "1px solid var(--app-border)", borderRadius: 6, padding: "4px 8px", background: isLightMode ? "rgba(255,255,255,0.12)" : "transparent" }}>
                              <input
                                type="checkbox"
                                checked={project.repoIds.includes(repo.id)}
                                onChange={async (e) => {
                                  const checked = e.target.checked;
                                  const repoIds = checked
                                    ? [...project.repoIds, repo.id]
                                    : project.repoIds.filter((id) => id !== repo.id);
                                  const allowed = new Set(
                                    repoStore.repos
                                      .filter((r) => repoIds.includes(r.id))
                                      .flatMap((r) => r.selectedEntryIds)
                                  );
                                  const entryIds = project.entryIds.filter((id) => allowed.has(id));
                                  await persistRepoStore({
                                    ...repoStore,
                                    projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, repoIds, entryIds } : p),
                                  });
                                }}
                                style={{ marginRight: 6 }}
                              />
                              {repo.name}
                            </label>
                          ))}
                          {!repoStore.repos.length && (
                            <div style={{ fontSize: 12, color: "#9d9d9d" }}>No repositories configured yet.</div>
                          )}
                        </div>
                      </div>

                      {llmCapabilities.mcpAvailable ? (
                        <div style={{ marginBottom: 8 }}>
                          <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>
                            Associated MCP connections {llmCapabilities.multiMcpEnabled ? "(multi-tool profile mode)" : "(single-tool profile mode)"}
                          </div>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                            {repoStore.mcps.map((mcp) => (
                              <label key={mcp.id} style={{ fontSize: 12, color: "var(--app-text)", border: "1px solid var(--app-border)", borderRadius: 6, padding: "4px 8px", background: isLightMode ? "rgba(255,255,255,0.12)" : "transparent" }}>
                                <input
                                  type="checkbox"
                                  checked={project.mcpIds?.includes(mcp.id)}
                                  onChange={async (e) => {
                                    const checked = e.target.checked;
                                    let mcpIds = checked
                                      ? Array.from(new Set([...(project.mcpIds || []), mcp.id]))
                                      : (project.mcpIds || []).filter((id) => id !== mcp.id);
                                    if (!llmCapabilities.multiMcpEnabled && mcpIds.length > 1) {
                                      mcpIds = [mcp.id];
                                    }
                                    await persistRepoStore({
                                      ...repoStore,
                                      projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, mcpIds } : p),
                                    });
                                  }}
                                  style={{ marginRight: 6 }}
                                />
                                {mcp.name}
                              </label>
                            ))}
                            {!repoStore.mcps.length && (
                              <div style={{ fontSize: 12, color: "#9d9d9d" }}>No MCP connections configured yet.</div>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div style={{ marginBottom: 8, fontSize: 12, color: "#9d9d9d" }}>
                          MCP linking is unavailable for this profile mode.
                        </div>
                      )}

                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>
                          Associated SSH connections
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          {repoStore.sshs.map((ssh) => (
                            <label key={ssh.id} style={{ fontSize: 12, color: "var(--app-text)", border: "1px solid var(--app-border)", borderRadius: 6, padding: "4px 8px", background: isLightMode ? "rgba(255,255,255,0.12)" : "transparent" }}>
                              <input
                                type="checkbox"
                                checked={project.sshIds?.includes(ssh.id)}
                                onChange={async (e) => {
                                  const checked = e.target.checked;
                                  const sshIds = checked
                                    ? Array.from(new Set([...(project.sshIds || []), ssh.id]))
                                    : (project.sshIds || []).filter((id) => id !== ssh.id);
                                  await persistRepoStore({
                                    ...repoStore,
                                    projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, sshIds } : p),
                                  });
                                }}
                                style={{ marginRight: 6 }}
                              />
                              {ssh.name}
                            </label>
                          ))}
                          {!repoStore.sshs.length && (
                            <div style={{ fontSize: 12, color: "#9d9d9d" }}>No SSH connections configured yet.</div>
                          )}
                        </div>
                      </div>

                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>
                          Appended projects
                          <span style={{ color: isLightMode ? "#4b627a" : "#9fb2c9", fontWeight: 400 }}> — flat equal-level union; this project also uses the selected projects' repos, bridges, SSH and instructions.</span>
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          {repoStore.projects.filter((other) => other.id !== project.id).map((other) => {
                            const appended = project.appendedProjectIds || [];
                            const isChecked = appended.includes(other.id);
                            // Cycle flag: appending `other` would make this project reachable
                            // from itself through the existing append chain.
                            const createsCycle = !isChecked && projectWouldCycle(repoStore.projects, other.id, project.id);
                            const badge = contributionBadge(repoStore, other);
                            return (
                              <label key={other.id} style={{ fontSize: 12, color: createsCycle ? (isLightMode ? "#a13c3c" : "#e08585") : "var(--app-text)", border: `1px solid ${createsCycle ? (isLightMode ? "rgba(161,60,60,0.5)" : "#7a3b3b") : "var(--app-border)"}`, borderRadius: 6, padding: "4px 8px", background: isLightMode ? "rgba(255,255,255,0.12)" : "transparent" }} title={createsCycle ? "Appending this project would create a cycle (it already appends this one, directly or transitively)" : undefined}>
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={async (e) => {
                                    const checked = e.target.checked;
                                    const nextAppended = checked
                                      ? Array.from(new Set([...appended, other.id]))
                                      : appended.filter((id) => id !== other.id);
                                    await persistRepoStore({
                                      ...repoStore,
                                      projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, appendedProjectIds: nextAppended } : p),
                                    });
                                  }}
                                  style={{ marginRight: 6 }}
                                />
                                {other.name}
                                {badge && <span style={{ marginLeft: 6, fontSize: 10, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>({badge})</span>}
                                {createsCycle && <span style={{ marginLeft: 6, fontSize: 10 }}>cycle</span>}
                              </label>
                            );
                          })}
                          {repoStore.projects.length <= 1 && (
                            <div style={{ fontSize: 12, color: "#9d9d9d" }}>Create another project to append it flatly here.</div>
                          )}
                        </div>
                      </div>

                      {/* MAC-W2B: Connected Iris Devices checklist for multi-device collaboration. */}
                      {pairedDevices.filter((d) => d.enabled).length > 0 && (
                        <div style={{ marginBottom: 8 }}>
                          <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>
                            Connected Iris Devices
                            <span style={{ color: isLightMode ? "#4b627a" : "#9fb2c9", fontWeight: 400 }}> — paired devices that can collaborate on this project.</span>
                          </div>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                            {pairedDevices.filter((d) => d.enabled).map((device) => (
                              <label key={device.id} style={{ fontSize: 12, color: "var(--app-text)", border: "1px solid var(--app-border)", borderRadius: 6, padding: "4px 8px", background: isLightMode ? "rgba(255,255,255,0.12)" : "transparent" }}>
                                <input
                                  type="checkbox"
                                  checked={(project.connectedDeviceIds || []).includes(device.id)}
                                  onChange={async (e) => {
                                    const checked = e.target.checked;
                                    const nextConnected = checked
                                      ? Array.from(new Set([...(project.connectedDeviceIds || []), device.id]))
                                      : (project.connectedDeviceIds || []).filter((id) => id !== device.id);
                                    await persistRepoStore({
                                      ...repoStore,
                                      projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, connectedDeviceIds: nextConnected } : p),
                                    });
                                  }}
                                  style={{ marginRight: 6 }}
                                />
                                {device.displayName}
                              </label>
                            ))}
                          </div>
                        </div>
                      )}

                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>
                          Default Primary Role
                          <span style={{ color: isLightMode ? "#4b627a" : "#9fb2c9", fontWeight: 400 }}> — role used for turns in this project by default.</span>
                        </div>
                        <select
                          value={project.primaryRoleId || "auto"}
                          onChange={async (e) => {
                            await persistRepoStore({
                              ...repoStore,
                              projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, primaryRoleId: e.target.value } : p),
                            });
                          }}
                          style={{ width: "100%", padding: "6px 8px", border: "1px solid var(--app-border)", borderRadius: 6, background: "var(--app-surface)", color: "var(--app-text)", fontSize: 12 }}
                        >
                          <option value="auto">Auto (no specialization)</option>
                          {roles.filter(role => role.id !== "auto").map(role => (
                            <option key={role.id} value={role.id}>
                              {role.name} ({role.toolPolicy})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>
                          Default Secondary Roles
                          <span style={{ color: isLightMode ? "#4b627a" : "#9fb2c9", fontWeight: 400 }}> — lenses stacked on top of the primary role.</span>
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          {roles.filter(r => r.id !== (project.primaryRoleId || "auto") && r.id !== "auto").map(role => {
                            const secondaryIds = project.secondaryRoleIds || [];
                            const isChecked = secondaryIds.includes(role.id);
                            return (
                              <label key={role.id} style={{ fontSize: 12, color: "var(--app-text)", border: "1px solid var(--app-border)", borderRadius: 6, padding: "4px 8px", background: isLightMode ? "rgba(255,255,255,0.12)" : "transparent" }}>
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={async (e) => {
                                    const checked = e.target.checked;
                                    const nextSecondary = checked
                                      ? Array.from(new Set([...secondaryIds, role.id]))
                                      : secondaryIds.filter((id: string) => id !== role.id);
                                    await persistRepoStore({
                                      ...repoStore,
                                      projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, secondaryRoleIds: nextSecondary } : p),
                                    });
                                  }}
                                  style={{ marginRight: 6 }}
                                />
                                {role.name}
                              </label>
                            );
                          })}
                        </div>
                      </div>

                      {orderedConnections.length >= 2 && (
                        <div style={{ marginBottom: 8 }}>
                          <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>
                            Connection priority
                            <span style={{ color: isLightMode ? "#4b627a" : "#9fb2c9", fontWeight: 400 }}> — drag to order; Iris prefers the topmost and falls back down the list.</span>
                          </div>
                          <DragDropContext onDragEnd={({ source, destination }) => {
                            if (!destination || destination.index === source.index) return;
                            const next = [...orderedConnections];
                            const [moved] = next.splice(source.index, 1);
                            next.splice(destination.index, 0, moved);
                            void persistRepoStore({
                              ...repoStore,
                              projects: repoStore.projects.map((p) => p.id === project.id ? { ...p, connectionPriority: next.map((c) => c.key) } : p),
                            });
                          }}>
                            <Droppable droppableId={`conn-priority-${project.id}`}>
                              {(dropProvided) => (
                                <div ref={dropProvided.innerRef} {...dropProvided.droppableProps} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                  {orderedConnections.map((conn, index) => (
                                    <Draggable key={conn.key} draggableId={`${project.id}:${conn.key}`} index={index}>
                                      {(dragProvided) => (
                                        <div
                                          ref={dragProvided.innerRef}
                                          {...dragProvided.draggableProps}
                                          style={{ display: "flex", alignItems: "center", gap: 8, border: "1px solid var(--app-border)", borderRadius: 6, padding: "6px 8px", background: isLightMode ? "rgba(255,255,255,0.12)" : "var(--app-input-bg)", ...dragProvided.draggableProps.style }}
                                        >
                                          <span {...dragProvided.dragHandleProps} title="Drag to reorder" style={{ cursor: "grab", color: "var(--app-muted)", display: "inline-flex", flexShrink: 0 }}><GripVertical size={15} /></span>
                                          <span style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: 0.4, color: "var(--app-accent)", border: "1px solid var(--app-border)", borderRadius: 4, padding: "1px 5px", flexShrink: 0 }}>{conn.kind === "folder" ? "Folder" : conn.kind === "mcp" ? "MCP" : conn.kind === "ssh" ? "SSH" : "Repo"}</span>
                                          <span style={{ fontSize: 12, color: "var(--app-text)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{conn.name}</span>
                                        </div>
                                      )}
                                    </Draggable>
                                  ))}
                                  {dropProvided.placeholder}
                                </div>
                              )}
                            </Droppable>
                          </DragDropContext>
                        </div>
                      )}

                      <div>
                        <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Referenced files/folders</div>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                          <button
                            className="setup-btn"
                            onClick={async () => {
                              await handleRefreshProject(project);
                            }}
                          >
                            Refresh
                          </button>
                          <button
                            className="setup-btn"
                            onClick={async () => {
                              await handleAutoSelectProjectEntries(project, availableEntries);
                            }}
                            disabled={projectAutoSelectingId === project.id}
                          >
                            {projectAutoSelectingId === project.id ? "Automatic..." : "Automatic"}
                          </button>
                          <button
                            className="setup-btn"
                            onClick={async () => {
                              await updateProjectEntrySelection(project.id, availableEntries.map((e) => e.id));
                              setProjectAutoStatus((prev) => ({ ...prev, [project.id]: `All selected: ${availableEntries.length}` }));
                            }}
                          >
                            All
                          </button>
                          <button
                            className="setup-btn"
                            onClick={async () => {
                              await updateProjectEntrySelection(project.id, []);
                              setProjectAutoStatus((prev) => ({ ...prev, [project.id]: "None selected" }));
                            }}
                          >
                            None
                          </button>
                          {!!projectAutoStatus[project.id] && (
                            <span style={{ fontSize: 12, color: "#8fb2ff" }}>{projectAutoStatus[project.id]}</span>
                          )}
                        </div>
                        <div className="workspace-project-tree" style={{ border: "1px solid #313131", borderRadius: 6, padding: 6, overflowX: "hidden" }}>
                          {linkedRepos.map((repo) => {
                            const repoEntries = repo.entries.filter((e) => repo.selectedEntryIds.includes(e.id));
                            if (!repoEntries.length) return null;
                            const repoTree = buildRepoTree({ ...repo, entries: repoEntries });
                            return (
                              <div key={`${project.id}_${repo.id}`} style={{ marginBottom: 8 }}>
                                <div style={{ fontSize: 12, color: isLightMode ? "#495a6a" : "#a4a4a4", marginBottom: 4 }}>{repo.name}</div>
                                {repoTree.map((node) => {
                                  const renderProjectNode = (n: RepoTreeNode, depth: number) => {
                                    const expanded = n.isDir ? isProjectNodeExpanded(project.id, repo.id, n.path, depth) : false;
                                    const isChecked = !!n.entryId && project.entryIds.includes(n.entryId);
                                    return (
                                      <div key={`${project.id}_${repo.id}_${n.id}_${depth}`}>
                                        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--app-text)", padding: "3px 0", paddingLeft: depth * 14 }}>
                                          {n.isDir ? (
                                            <button
                                              className="setup-btn"
                                              style={{ padding: "1px 8px", minWidth: 26 }}
                                              onClick={() => toggleProjectNodeExpanded(project.id, repo.id, n.path)}
                                            >
                                              {expanded ? "-" : "+"}
                                            </button>
                                          ) : (
                                            <span style={{ width: 26 }} />
                                          )}
                                          <input
                                            type="checkbox"
                                            className="repo-tree-checkbox"
                                            checked={isChecked}
                                            disabled={!n.entryId}
                                            onChange={async () => {
                                              if (!n.entryId) return;
                                              // MAC-5: cascading toggle via shared helper — a parent folder
                                              // selects/clears every nested child folder and file underneath.
                                              const entryIds = toggleEntryWithDescendants({
                                                entries: repo.entries.map((e) => ({ id: e.id, path: e.path, isDir: e.isDir })),
                                                selectedIds: project.entryIds,
                                                targetId: n.entryId,
                                              });
                                              await updateProjectEntrySelection(project.id, entryIds);
                                            }}
                                          />
                                          <span style={{ minWidth: 40, color: "#9db8ff" }}>{n.isDir ? "DIR" : "FILE"}</span>
                                          <span style={{ flex: 1 }}>{n.name}</span>
                                        </div>
                                        {n.isDir && expanded && n.children.map((c) => renderProjectNode(c, depth + 1))}
                                      </div>
                                    );
                                  };
                                  return renderProjectNode(node, 0);
                                })}
                              </div>
                            );
                          })}
                          {!availableEntries.length && (
                            <div style={{ fontSize: 12, color: "#9d9d9d" }}>Select repos in Repos tab and attach them above to expose entries here.</div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
                {!repoStore.projects.length && <div style={{ color: "#aaa", fontSize: 13 }}>No projects yet.</div>}
              </div>
            </div>
          )}
          {currentTab?.type === "workspace" && workspaceTab === "Bridges" && (
            <div className="llm-settings-card">
              <h3>Bridge Connections</h3>
              <p>
                Configure external MCP and SSH endpoints Iris can use. Projects can opt into one or more bridge connections.
              </p>
              <div style={{ marginBottom: 12, border: "1px solid var(--app-border)", background: isLightMode ? "rgba(86, 112, 138, 0.14)" : "#17202a", borderRadius: 8, padding: "9px 10px" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 14 }}>
                  <input type="checkbox" checked={mcpEnabled} disabled={menuLocked} onChange={async (event) => {
                    const enabled = event.target.checked;
                    try {
                      await invoke("set_setup_flags", { args: { mcpEnabled: enabled } });
                      setMcpEnabled(enabled);
                    } catch (error) { showRuntimeToast(`Could not update MCP access: ${String(error)}`); }
                  }} />
                  Enable MCP access
                </label>
                <div className="mcp-context-status" role="status">
                  <strong>MCP context: {mcpContextActive ? "ON" : "OFF"}</strong>
                  <span>{contextChat?.title || "No chat selected"} / {contextProject?.name || "No linked project"}</span>
                  <span>{!mcpEnabled ? "MCP access is disabled." : !contextProject ? "This chat has no enabled project linked." : contextMcpCount ? `${contextMcpCount} enabled project bridge${contextMcpCount === 1 ? "" : "s"}` : "This project has no enabled MCP bridge linked."}</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginTop: 8 }}>
                  <button
                    className={`setup-btn${desktopToolsEnabled ? " primary" : ""}`}
                    onClick={async () => {
                      const next = !desktopToolsEnabled;
                      setDesktopToolsEnabled(next);
                      await invoke("set_setup_flags", { args: { desktopToolsEnabled: next } });
                    }}
                  >
                    Desktop Tools: {desktopToolsEnabled ? "ON" : "OFF"}
                  </button>
                  <span style={{ fontSize: 12, color: isLightMode ? "#2f4359" : "#cfd9e8" }}>
                    Allows Iris to inspect open windows and capture screenshots for vision-enhanced assistance, alongside SSH-style read/manipulate workflows in project roots.
                  </span>
                </div>
                <div style={{ marginTop: 6, fontSize: 12, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                  Desktop tools: {desktopToolsEnabled ? "ON" : "OFF"}
                </div>
              </div>
              <div className="llm-settings-actions" style={{ marginBottom: 12 }}>
                <button
                  className="setup-btn primary"
                  disabled={menuLocked}
                  onClick={async () => {
                    const next = {
                      ...repoStore,
                      mcps: [
                        ...repoStore.mcps,
                        { id: makeId("mcp"), name: `MCP ${repoStore.mcps.length + 1}`, target: "", enabled: true, notes: "" },
                      ],
                    };
                    await persistRepoStore(next);
                  }}
                >
                  Add MCP
                </button>
                <button
                  className="setup-btn primary"
                  disabled={menuLocked}
                  onClick={async () => {
                    const next = {
                      ...repoStore,
                      sshs: [
                        ...repoStore.sshs,
                        {
                          id: makeId("ssh"),
                          name: `SSH ${repoStore.sshs.length + 1}`,
                          host: "",
                          port: 22,
                          username: "",
                          privateKeyPath: "",
                          knownHostsPath: "",
                          remoteRoot: "",
                          strictHostKeyChecking: true,
                          extraArgs: [],
                          enabled: true,
                          notes: "",
                        },
                      ],
                    };
                    await persistRepoStore(next);
                  }}
                >
                  Add SSH
                </button>
                <button
                  className={`setup-btn${(mcpDirty || sshDirty) ? " primary" : ""}${bridgesSaving ? " saving" : ""}`}
                  disabled={!(mcpDirty || sshDirty) || bridgesSaving}
                  onClick={saveBridgeSettings}
                  title="Persist MCP and SSH draft edits"
                >
                  {bridgesSaving ? "Saving…" : (mcpDirty || sshDirty) ? "Save Bridges" : "Saved"}
                </button>
                {(mcpDirty || sshDirty) && (
                  <span style={{ marginLeft: 8, fontSize: 12, color: isLightMode ? "#7e2a2a" : "#ff9f9f", fontWeight: 500 }}>
                    Unsaved bridge changes
                  </span>
                )}
              </div>

              <div style={{ marginBottom: 10, fontSize: 12, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                Target supports standard MCP formats: URL (`http://...`, `ws://...`) or stdio command (`uv run ...`). You can also paste JSON with `command/args`.
                Iris can infer SSH/Desktop/Filesystem/Project actions from conversational requests; slash commands remain optional for power users.
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "min(72vh, 760px)", overflowY: "auto", overflowX: "hidden", paddingRight: 4 }}>
                {(Array.isArray(mcpDraft) ? mcpDraft : []).map((mcp) => (
                  <div key={mcp.id} style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, flexWrap: "wrap" }}>
                      <input
                        value={mcp.name}
                        onChange={(e) => {
                          const name = e.target.value;
                          setMcpDraft(prev => prev.map((m) => m.id === mcp.id ? { ...m, name } : m));
                        }}
                        style={{ minWidth: 240, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                      />
                      <label style={{ fontSize: 12, color: "var(--app-text)" }}>
                        <input
                          type="checkbox"
                          checked={mcp.enabled}
                          onChange={(e) => {
                            const enabled = e.target.checked;
                            setMcpDraft(prev => prev.map((m) => m.id === mcp.id ? { ...m, enabled } : m));
                          }}
                          style={{ marginRight: 6 }}
                        />
                        Enabled
                      </label>
                      {parseMcpTarget(mcp.target).type === "stdio" && (
                        <button
                          className="setup-btn"
                          disabled={mcpHealthStatus[mcp.id]?.state === "launching"}
                          onClick={() => toggleMcpServer(mcp)}
                          title={mcpLaunchStatus[mcp.id]?.launched ? "Stop launched bridge process" : "Launch MCP server process from target command"}
                        >
                          {mcpHealthStatus[mcp.id]?.state === "launching"
                            ? (<><span className="mcp-spinner" />Launching…</>)
                            : mcpLaunchStatus[mcp.id]?.launched ? "Stop" : "Launch"}
                        </button>
                      )}
                      <button
                        className="setup-btn"
                        onClick={async () => {
                          const proceed = await askCenteredConfirm({
                            title: "Remove MCP",
                            message: `Remove MCP connection \"${mcp.name}\" from settings?`,
                            confirmLabel: "Remove",
                            cancelLabel: "Cancel",
                          });
                          if (!proceed) return;
                          const nextMcps = repoStore.mcps.filter((m) => m.id !== mcp.id);
                          const nextProjects = repoStore.projects.map((p) => ({
                            ...p,
                            mcpIds: (p.mcpIds || []).filter((id) => id !== mcp.id),
                          }));
                          await persistRepoStore({ ...repoStore, mcps: nextMcps, projects: nextProjects });
                          setMcpDraft(prev => prev.filter((m) => m.id !== mcp.id));
                        }}
                      >
                        Remove
                      </button>
                    </div>

                    {mcpLaunchStatus[mcp.id]?.launched && (
                      <div style={{ marginBottom: 8, fontSize: 12, color: isLightMode ? "#2f5f3b" : "#9be7b1" }}>
                        Running bridge process (PID {mcpLaunchStatus[mcp.id].pid})
                      </div>
                    )}
                    {mcpHealthStatus[mcp.id]?.message && mcpHealthStatus[mcp.id]?.state !== "error" && (
                      <div style={{ marginBottom: 8, fontSize: 12, color: isLightMode ? "#2f5f3b" : "#9be7b1" }}>
                        MCP: {mcpHealthStatus[mcp.id].message}
                      </div>
                    )}
                    {mcpHealthStatus[mcp.id]?.state === "error" && (
                      <div style={{ marginBottom: 8, fontSize: 12, color: isLightMode ? "#7e2a2a" : "#ff9f9f" }}>
                        MCP connection check failed: {mcpHealthStatus[mcp.id]?.message || "unknown error"}
                      </div>
                    )}

                    <div style={{ marginBottom: 8 }}>
                      <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Target</label>
                      <input
                        value={mcp.target}
                        placeholder="e.g. http://127.0.0.1:3000/mcp OR uv run D:/path/server.py OR JSON with mcpServers"
                        onChange={(e) => {
                          const target = e.target.value;
                          setMcpDraft(prev => prev.map((m) => m.id === mcp.id ? { ...m, target } : m));
                        }}
                        style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                      />
                      <div style={{ marginTop: 4, fontSize: 11, color: isLightMode ? "#4b627a" : "#9fb2c9" }}>
                        Detected format: {parseMcpTarget(mcp.target).type === "stdio" ? "Stdio command" : "Network URL"}
                      </div>
                      {parseMcpTarget(mcp.target).type === "stdio" && !mcp.target.trim() && (
                        <div style={{ marginTop: 4, fontSize: 12, color: isLightMode ? "#7e2a2a" : "#ff9f9f", fontWeight: 500 }}>
                          Stdio command required — enter the full launch command (e.g., uv run ...)
                        </div>
                      )}
                    </div>

                    <div>
                      <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Notes</label>
                      <textarea
                        rows={2}
                        value={mcp.notes || ""}
                        onChange={(e) => {
                          const notes = e.target.value;
                          setMcpDraft(prev => prev.map((m) => m.id === mcp.id ? { ...m, notes } : m));
                        }}
                        style={{ width: "100%", boxSizing: "border-box", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", padding: 8 }}
                      />
                    </div>
                  </div>
                ))}
                {(!Array.isArray(mcpDraft) || !mcpDraft.length) && (
                  <div style={{ color: "#aaa", fontSize: 13 }}>No MCP connections configured yet.</div>
                )}

                {(Array.isArray(sshDraft) ? sshDraft : []).map((ssh) => (
                  <div key={ssh.id} style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, flexWrap: "wrap" }}>
                      <input
                        value={ssh.name}
                        onChange={(e) => {
                          const name = e.target.value;
                          setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, name } : s));
                        }}
                        style={{ minWidth: 240, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                      />
                      <label style={{ fontSize: 12, color: "var(--app-text)" }}>
                        <input
                          type="checkbox"
                          checked={ssh.enabled}
                          onChange={(e) => {
                            const enabled = e.target.checked;
                            setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, enabled } : s));
                          }}
                          style={{ marginRight: 6 }}
                        />
                        Enabled
                      </label>
                      <button
                        className="setup-btn"
                        onClick={async () => {
                          const proceed = await askCenteredConfirm({
                            title: "Remove SSH",
                            message: `Remove SSH connection "${ssh.name}" from settings?`,
                            confirmLabel: "Remove",
                            cancelLabel: "Cancel",
                          });
                          if (!proceed) return;
                          const nextSsh = repoStore.sshs.filter((s) => s.id !== ssh.id);
                          const nextProjects = repoStore.projects.map((p) => ({
                            ...p,
                            sshIds: (p.sshIds || []).filter((id) => id !== ssh.id),
                          }));
                          await persistRepoStore({ ...repoStore, sshs: nextSsh, projects: nextProjects });
                          setSshDraft(prev => prev.filter((s) => s.id !== ssh.id));
                        }}
                      >
                        Remove
                      </button>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8, marginBottom: 8 }}>
                      <div>
                        <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Host</label>
                        <input
                          value={ssh.host}
                          placeholder="e.g. 192.168.1.20"
                          onChange={(e) => setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, host: e.target.value } : s))}
                          style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                        />
                      </div>
                      <div>
                        <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Port</label>
                        <input
                          value={String(ssh.port || 22)}
                          onChange={(e) => setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, port: Number(e.target.value || 22) || 22 } : s))}
                          style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                        />
                      </div>
                      <div>
                        <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Username</label>
                        <input
                          value={ssh.username}
                          placeholder="e.g. pi"
                          onChange={(e) => setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, username: e.target.value } : s))}
                          style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                        />
                      </div>
                      <div>
                        <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Remote root</label>
                        <input
                          value={ssh.remoteRoot}
                          placeholder="e.g. /home/pi/project"
                          onChange={(e) => setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, remoteRoot: e.target.value } : s))}
                          style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                        />
                      </div>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 8, marginBottom: 8 }}>
                      <div>
                        <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Private key path (optional)</label>
                        <input
                          value={ssh.privateKeyPath}
                          placeholder="e.g. C:/Users/you/.ssh/id_ed25519"
                          onChange={(e) => setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, privateKeyPath: e.target.value } : s))}
                          style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                        />
                      </div>
                      <div>
                        <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Known hosts path (optional)</label>
                        <input
                          value={ssh.knownHostsPath}
                          placeholder="e.g. C:/Users/you/.ssh/known_hosts"
                          onChange={(e) => setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, knownHostsPath: e.target.value } : s))}
                          style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                        />
                      </div>
                    </div>

                    <div style={{ marginBottom: 8 }}>
                      <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Extra SSH args (optional)</label>
                      <input
                        value={Array.isArray(ssh.extraArgs) ? ssh.extraArgs.join(" ") : ""}
                        placeholder="e.g. -o ConnectTimeout=8"
                        onChange={(e) => {
                          const extraArgs = e.target.value.split(/\s+/).map((s) => s.trim()).filter(Boolean);
                          setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, extraArgs } : s));
                        }}
                        style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                      />
                    </div>

                    <div style={{ marginBottom: 8 }}>
                      <label style={{ fontSize: 12, color: "var(--app-text)" }}>
                        <input
                          type="checkbox"
                          checked={ssh.strictHostKeyChecking}
                          onChange={(e) => setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, strictHostKeyChecking: e.target.checked } : s))}
                          style={{ marginRight: 6 }}
                        />
                        Strict host key checking
                      </label>
                    </div>

                    <div>
                      <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Notes</label>
                      <textarea
                        rows={2}
                        value={ssh.notes || ""}
                        onChange={(e) => {
                          const notes = e.target.value;
                          setSshDraft(prev => prev.map((s) => s.id === ssh.id ? { ...s, notes } : s));
                        }}
                        style={{ width: "100%", boxSizing: "border-box", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", padding: 8 }}
                      />
                    </div>
                  </div>
                ))}
                {(!Array.isArray(sshDraft) || !sshDraft.length) && (
                  <div style={{ color: "#aaa", fontSize: 13 }}>No SSH connections configured yet.</div>
                )}
              </div>
            </div>
          )}
          {currentTab?.type === "settings" && settingsTab === "Network" && (
            <div className="llm-settings-card">
              <h3>Network</h3>
              <p style={{ color: isLightMode ? "#7a531b" : "#ffd9a3", fontWeight: 700 }}>
                Privacy Warning: enabling network features allows Iris to connect to internet services. This app is offline-first and does not require network access.
              </p>
              <p>
                Network assist can improve time-accurate and broad information (for example, recent updates/news), but introduces normal internet risks like
                metadata leakage to third-party providers and potential exposure to untrusted online content.
              </p>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
                <input
                  id="network-enabled"
                  type="checkbox"
                  checked={networkDraftEnabled}
                  onChange={(e) => setNetworkDraftEnabled(e.target.checked)}
                />
                <label htmlFor="network-enabled" style={{ color: "var(--app-text)" }}>Enable network-assisted responses</label>
              </div>
              <div className="llm-settings-actions">
                <button
                  className={`setup-btn${networkDraftEnabled !== networkEnabled ? " primary" : ""}`}
                  onClick={() => saveNetworkSettings(false)}
                  disabled={networkDraftEnabled === networkEnabled}
                >
                  {networkDraftEnabled !== networkEnabled ? "Save Network Setting" : "Saved"}
                </button>
              </div>
              {pendingNetworkConfirm && (
                <div style={{ marginTop: 10, padding: "10px 12px", borderRadius: 7, background: isLightMode ? "rgba(255, 193, 7, 0.12)" : "#2d2416", border: `1px solid ${isLightMode ? "rgba(255, 193, 7, 0.34)" : "#5a4a1f"}`, color: isLightMode ? "#7a531b" : "#ffd9a3", fontSize: 12, lineHeight: 1.45 }}>
                  <div style={{ marginBottom: 8 }}>
                    Enabling Network features will allow Iris to contact internet services. This may improve freshness and breadth of answers, but introduces normal network risks such as data exposure to third-party services, metadata leakage, and attack surface from connected services.
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button className="setup-btn primary" onClick={() => saveNetworkSettings(true)}>Confirm & Enable Network</button>
                    <button className="setup-btn" onClick={() => { setPendingNetworkConfirm(false); setNetworkDraftEnabled(networkEnabled); }}>Cancel</button>
                  </div>
                </div>
              )}
              {networkSaveStatus && (
                <div style={{ marginTop: 8, fontSize: 12, color: networkSaveStatus.startsWith("Failed") ? "#ff9999" : "#7dd87d" }}>
                  {networkSaveStatus}
                </div>
              )}
              <div style={{ marginTop: 10, fontSize: 12, color: isLightMode ? "#4c6074" : "#b1b1b1", lineHeight: 1.45 }}>
                Behavior: Iris checks local project context first. For time-sensitive or internet-only topics, Iris may run a lightweight network lookup and
                blend those hints into its response.
              </div>

              <div style={{ marginTop: 18, borderTop: "1px solid var(--app-border)", paddingTop: 14 }}>
                <h4 style={{ margin: "0 0 8px", color: "var(--app-text)" }}>Manual App Updates</h4>
                <p style={{ marginTop: 0, fontSize: 12, color: isLightMode ? "#4c6074" : "#b1b1b1", lineHeight: 1.45 }}>
                  Host your installer on your Google Site, then paste those links here. Users can install/update by downloading the latest installer manually.
                </p>

                <div style={{ marginBottom: 10, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10 }}>
                  <div style={{ marginBottom: 6, fontSize: 12, color: "var(--app-text)", fontWeight: 700 }}>GitHub release source</div>
                  <div style={{ marginBottom: 8 }}>
                    <label style={{ display: "block", marginBottom: 4, fontSize: 12, color: "var(--app-text)" }}>GitHub repo (owner/repo or release URL)</label>
                    <input
                      value={githubReleaseRepo}
                      onChange={(e) => setGithubReleaseRepo(e.target.value)}
                      placeholder="KennyCrowPixels/Iris_for_Godot"
                      style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                    />
                  </div>
                  <div style={{ display: "flex", gap: 14, flexWrap: "wrap", marginBottom: 8 }}>
                    <label style={{ fontSize: 12, color: "var(--app-text)", display: "flex", alignItems: "center", gap: 6 }}>
                      <input type="checkbox" checked={preferMsiInstaller} onChange={(e) => setPreferMsiInstaller(e.target.checked)} />
                      Prefer MSI (enterprise)
                    </label>
                    <label style={{ fontSize: 12, color: "var(--app-text)", display: "flex", alignItems: "center", gap: 6 }}>
                      <input type="checkbox" checked={includePrereleaseInstaller} onChange={(e) => setIncludePrereleaseInstaller(e.target.checked)} />
                      Include pre-releases
                    </label>
                  </div>
                  <button className="setup-btn" onClick={() => void resolveGithubReleaseInstaller()}>
                    Resolve Latest Installer From GitHub
                  </button>
                </div>

                <div style={{ marginBottom: 10 }}>
                  <label style={{ display: "block", marginBottom: 4, fontSize: 12, color: "var(--app-text)" }}>Installer download URL</label>
                  <input
                    value={manualDownloadUrl}
                    onChange={(e) => setManualDownloadUrl(e.target.value)}
                    placeholder="https://sites.google.com/.../iris-installer.exe"
                    style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                  />
                </div>

                <div style={{ marginBottom: 10 }}>
                  <label style={{ display: "block", marginBottom: 4, fontSize: 12, color: "var(--app-text)" }}>Release notes URL (optional)</label>
                  <input
                    value={releaseNotesUrl}
                    onChange={(e) => setReleaseNotesUrl(e.target.value)}
                    placeholder="https://sites.google.com/.../iris-release-notes"
                    style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                  />
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button className="setup-btn primary" onClick={saveUpdateSettings}>Save Update Links</button>
                  <button className="setup-btn" disabled={!isValidHttpUrl(manualDownloadUrl)} onClick={() => void openExternalUpdateUrl(manualDownloadUrl)}>
                    Open Installer Download
                  </button>
                  <button className="setup-btn" disabled={!isValidHttpUrl(releaseNotesUrl)} onClick={() => void openExternalUpdateUrl(releaseNotesUrl)}>
                    Open Release Notes
                  </button>
                </div>
              </div>

              <div style={{ marginTop: 18, borderTop: "1px solid var(--app-border)", paddingTop: 14, opacity: 0.62 }}>
                <h4 style={{ margin: "0 0 8px", color: "var(--app-text)" }}>Automatic Updates (Coming Soon)</h4>
                <p style={{ marginTop: 0, fontSize: 12, color: isLightMode ? "#4c6074" : "#b1b1b1", lineHeight: 1.45 }}>
                  Planned feature: Iris checks an update feed and downloads the newest installer automatically.
                </p>
                <div style={{ marginBottom: 10 }}>
                  <label style={{ display: "block", marginBottom: 4, fontSize: 12, color: "var(--app-text)" }}>Update feed URL (reserved)</label>
                  <input
                    value={updateFeedUrl}
                    onChange={(e) => setUpdateFeedUrl(e.target.value)}
                    placeholder="https://your-site.example.com/iris/update-feed.json"
                    style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                  />
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
                  <input type="checkbox" checked={autoUpdatesEnabled} disabled readOnly />
                  <span style={{ fontSize: 12, color: "var(--app-text)" }}>Enable automatic updates (disabled until update feed is finalized)</span>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button className="setup-btn" disabled>Check for Updates (Coming Soon)</button>
                  <button className="setup-btn" onClick={saveUpdateSettings}>Save Reserved Feed URL</button>
                </div>
              </div>
            </div>
          )}
          {currentTab?.type === "settings" && settingsTab === "LLMs" && (
            <ErrorBoundary label="Settings · LLMs">
            <div className="llm-settings-card">
              {/* ── Card 1: Hardware Profile & Quick Scan ── */}
              <div style={{ marginBottom: 18, border: "1px solid rgba(122,148,187,0.35)", borderRadius: 8, padding: 12, background: "rgba(14,20,30,0.35)" }}>
              <div style={{ marginBottom: 8, color: "#cde0ff", fontWeight: 700, fontSize: 13 }}>Hardware Profile & Quick Scan</div>
              <p>
                Choose a hardware profile to auto-match your local Ollama models and sidecars, then tune bound-model parameters with instant hot-apply.
              </p>
              <div style={{ marginBottom: 12, fontSize: 12, color: isLightMode ? "#516579" : "#9fb2c9", border: `1px solid ${isLightMode ? "rgba(89, 118, 150, 0.32)" : "#344a63"}`, background: isLightMode ? "rgba(93, 128, 168, 0.10)" : "#142131", borderRadius: 8, padding: "8px 10px" }}>
                Vision functions (paste/drag image analysis) require the Vision model to be correctly created from its modelfile and enabled in Active Models.
                If Vision is disabled, image sends are blocked.
              </div>

              {/* ── Auto-Detect ── */}
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
                <button
                  className="setup-btn primary"
                  onClick={async () => {
                    try {
                      const hw = await invoke<HardwareProfile>("detect_hardware_profile");
                      const next = hw.detectedProfile as LlmProfile;
                      setLlmProfile(next);
                      await invoke("apply_model_profile", { profile: next });
                      await invoke("set_setup_flags", { args: { modelProfile: next } });
                      const msg = `Detected ${hw.gpuName}: Recommending ${next}. ${hw.detectionNote}`;
                      setHwToast(msg);
                      if (hwToastTimerRef.current) clearTimeout(hwToastTimerRef.current);
                      hwToastTimerRef.current = setTimeout(() => setHwToast(null), 7000);
                      // Auto-apply profile defaults & auto-bind the best installed model.
                      await applyProfileDefaultsAndAutoBind(next);
                      // Refresh the collapsed Recommended Models panel with the fresh scan.
                      setRecommendationsRefreshKey((k) => k + 1);
                    } catch (err: any) {
                      setHwToast("Hardware scan failed: " + (err?.message || String(err)));
                      if (hwToastTimerRef.current) clearTimeout(hwToastTimerRef.current);
                      hwToastTimerRef.current = setTimeout(() => setHwToast(null), 5000);
                    }
                  }}
                >
                  Scan Hardware &amp; Recommend
                </button>
                {hwToast && (
                  <div className="hw-toast">{hwToast}</div>
                )}
              </div>

              {/* ── Profile selector ── */}
              <div style={{ marginBottom: 18 }}>
                <label htmlFor="llm-profile" style={{ display: "block", marginBottom: 6, color: "var(--app-text)" }}>
                  Default profile <span style={{ fontSize: 11, color: "#777" }}>(manual override)</span>
                </label>
                <select
                  id="llm-profile"
                  value={llmProfile}
                  onChange={async (e) => {
                    const next = e.target.value as LlmProfile;
                    setLlmProfile(next);
                    try {
                      await invoke("apply_model_profile", { profile: next });
                      await invoke("set_setup_flags", { args: { modelProfile: next } });
                      // Confirming a profile change auto-applies defaults & auto-binds.
                      await applyProfileDefaultsAndAutoBind(next);
                    } catch (err: any) {
                      setProfileApplyStatus("Failed to apply profile defaults: " + (err?.message || String(err)));
                    }
                  }}
                  style={{ minWidth: 240, padding: "8px 10px", borderRadius: 6, background: "var(--app-input-bg)", color: "var(--app-text)", border: "1px solid var(--app-border)" }}
                >
                  <option value="MacStudio512">Apple Silicon — 384–512 GB Unified (256K ctx / 120B–400B+ MoE)</option>
                  <option value="MacStudio256">Apple Silicon — 192–256 GB Unified (256K ctx / 70B–120B+)</option>
                  <option value="MacStudio128">Apple Silicon — 96–128 GB Unified (128K ctx / 70B Q4 or 35B+ MoE)</option>
                  <option value="MacUltra64">Apple Silicon — 48–64+ GB Unified (64K–128K ctx / MoE 35B+)</option>
                  <option value="MacPro32">Apple Silicon — 24–32 GB Unified (32K ctx / 14B–32B)</option>
                  <option value="MacBalanced">Apple Silicon — 16 GB Unified (16K ctx / 7B–14B)</option>
                  <option value="Ultra">Ultra — VRAM ≥ 16 GB</option>
                  <option value="High">High — VRAM ≥ 12 GB</option>
                  <option value="MediumHigh">Medium-High — 8 GB VRAM + 32 GB RAM (Developer Baseline)</option>
                  <option value="Medium">Medium — 6–8 GB VRAM + 16 GB RAM</option>
                  <option value="Low">Low — VRAM ≤ 4 GB or RAM &lt; 16 GB</option>
                  <option value="Minimal">Minimal — CPU only</option>
                  <option value="MacLarge13B" style={{ display: "none" }}>Legacy: 13B Q4 / 4K context</option>
                  <option value="MacQuality14B" style={{ display: "none" }}>Legacy: Qwen 14B Q4 / 4K context</option>
                </select>
                <div style={{ marginTop: 8, fontSize: 12, color: isLightMode ? "#4e6175" : "#9e9e9e", lineHeight: 1.4 }}>
                  Profile presets update base models and inference parameters across organizer, coder, summarizer, and vision modelfiles
                  (context window, generation length, sampling, and repetition controls).
                  You can always override the Auto-Detect recommendation by changing this manually.
                </div>
              </div>

              {/* ── What This Profile Controls (transparent blueprint) ── */}
              {profileBlueprint && (
                <div style={{ marginBottom: 18, border: "1px solid rgba(122,148,187,0.35)", borderRadius: 8, padding: 12, background: "rgba(14,20,30,0.35)" }}>
                  <div style={{ marginBottom: 8, color: "#cde0ff", fontWeight: 700, fontSize: 13 }}>
                    What This Profile Controls — {profileBlueprint.scaleLabel}
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8, fontSize: 12 }}>
                    <div style={{ border: "1px solid rgba(122,148,187,0.25)", borderRadius: 6, padding: "6px 10px" }}>
                      <div style={{ color: "#9fb2c9", fontSize: 11, marginBottom: 2 }}>Context & Output</div>
                      <div style={{ color: "#d8e6ff" }}>
                        <span style={{ background: "rgba(122,148,187,0.2)", borderRadius: 999, padding: "2px 8px", marginRight: 6 }}>num_ctx {profileBlueprint.organizerCtx.toLocaleString()}</span>
                        <span style={{ background: "rgba(122,148,187,0.2)", borderRadius: 999, padding: "2px 8px", marginRight: 6 }}>num_predict {profileBlueprint.numPredict.toLocaleString()}</span>
                        <span style={{ background: "rgba(122,148,187,0.2)", borderRadius: 999, padding: "2px 8px" }}>Planner {profileBlueprint.plannerBudget.toLocaleString()}</span>
                      </div>
                    </div>
                    <div style={{ border: "1px solid rgba(122,148,187,0.25)", borderRadius: 6, padding: "6px 10px" }}>
                      <div style={{ color: "#9fb2c9", fontSize: 11, marginBottom: 2 }}>Capabilities</div>
                      <div style={{ color: "#d8e6ff" }}>
                        <span style={{ background: "rgba(122,148,187,0.2)", borderRadius: 999, padding: "2px 8px", marginRight: 6 }}>Repos {profileBlueprint.reposEnabled ? "ON" : "OFF"}</span>
                        <span style={{ background: "rgba(122,148,187,0.2)", borderRadius: 999, padding: "2px 8px" }}>MCP {profileBlueprint.mcpMode}</span>
                      </div>
                    </div>
                    <div style={{ border: "1px solid rgba(122,148,187,0.25)", borderRadius: 6, padding: "6px 10px" }}>
                      <div style={{ color: "#9fb2c9", fontSize: 11, marginBottom: 2 }}>Active / Best Installed Match</div>
                      <div style={{ color: "#d8e6ff" }}>
                        {profileBlueprint.bestInstalledModel || "No local chat model installed"}
                      </div>
                    </div>
                    <div style={{ border: "1px solid rgba(122,148,187,0.25)", borderRadius: 6, padding: "6px 10px" }}>
                      <div style={{ color: "#9fb2c9", fontSize: 11, marginBottom: 2 }}>Recommended Model</div>
                      <div style={{ color: "#d8e6ff", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span>{profileBlueprint.recommendedModel}</span>
                        {!profileBlueprint.recommendedInstalled && (
                          <button
                            className="setup-btn primary"
                            style={{ fontSize: 11, padding: "4px 10px" }}
                            disabled={!!pullingModel}
                            onClick={() => void pullRecommendedModel(profileBlueprint.recommendedModel)}
                          >
                            {pullingModel === profileBlueprint.recommendedModel ? "Pulling…" : `Pull ${profileBlueprint.recommendedModel}`}
                          </button>
                        )}
                      </div>
                      {pullProgress && pullProgress.model === profileBlueprint.recommendedModel && (
                        <div style={{ marginTop: 6 }}>
                          <div style={{ height: 6, borderRadius: 3, background: "rgba(122,148,187,0.25)", overflow: "hidden" }}>
                            <div style={{ height: "100%", width: `${Math.max(0, Math.min(100, pullProgress.percent))}%`, background: pullProgress.error ? "#ff9999" : "#7dd87d", transition: "width 0.2s" }} />
                          </div>
                          <div style={{ marginTop: 4, fontSize: 11, color: pullProgress.error ? "#ff9999" : "#9fb2c9" }}>
                            {pullProgress.error || `${pullProgress.status} · ${pullProgress.percent.toFixed(0)}%`}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                  {profileApplyStatus && (
                    <div style={{ marginTop: 8, fontSize: 12, color: profileApplyStatus.startsWith("Applied") ? "#7dd87d" : "#ffb2b2" }}>
                      {profileApplyStatus}
                    </div>
                  )}
                  <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
                    <button
                      className="setup-btn"
                      style={{ fontSize: 11, padding: "5px 12px" }}
                      onClick={() => void applyProfileDefaultsAndAutoBind(llmProfile)}
                    >
                      Apply Profile Defaults & Auto-Bind
                    </button>
                  </div>
                </div>
              )}
              </div>

              {/* ── Card 2: Model Assignments (Dropdowns) ── */}
              <DirectModelPanel onBindingsChange={setDirectBindings} />

              {/* ── Inference Provider (Step 2.1) — directly below model assignments ── */}
              <div style={{ marginBottom: 18, border: "1px solid rgba(122,148,187,0.35)", borderRadius: 8, padding: 12, background: "rgba(14,20,30,0.35)" }}>
                <div style={{ marginBottom: 8, color: "#cde0ff", fontWeight: 700, fontSize: 13 }}>Inference Provider</div>
                <div style={{ marginBottom: 10, fontSize: 12, color: "#9fb2c9", lineHeight: 1.45 }}>
                  Choose between Ollama (default) or an OpenAI-compatible local server (e.g., Basalt-Ada, Basalt, Strata at http://127.0.0.1:8080/v1).
                </div>
                <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
                  <button
                    className={`setup-btn${(modelConfig.inferenceProvider?.kind || "ollama") === "ollama" ? " primary" : ""}`}
                    style={{ fontSize: 11, padding: "5px 12px" }}
                    onClick={() => {
                      setModelConfig({
                        ...modelConfig,
                        inferenceProvider: {
                          kind: "ollama",
                          label: "Ollama",
                          base_url: modelConfig.inferenceProvider?.base_url || "http://127.0.0.1:11434",
                          api_key: modelConfig.inferenceProvider?.api_key || null,
                        },
                      });
                    }}
                  >
                    Ollama
                  </button>
                  <button
                    className={`setup-btn${(modelConfig.inferenceProvider?.kind || "ollama") === "openai_compatible" ? " primary" : ""}`}
                    style={{ fontSize: 11, padding: "5px 12px" }}
                    onClick={() => {
                      setModelConfig({
                        ...modelConfig,
                        inferenceProvider: {
                          kind: "openai_compatible",
                          label: "OpenAI-Compatible",
                          base_url: modelConfig.inferenceProvider?.base_url || "http://127.0.0.1:8080/v1",
                          api_key: modelConfig.inferenceProvider?.api_key || null,
                        },
                      });
                    }}
                  >
                    OpenAI-Compatible
                  </button>
                </div>
                {(modelConfig.inferenceProvider?.kind || "ollama") === "openai_compatible" && (
                  <div style={{ display: "grid", gap: 10 }}>
                    <div>
                      <label style={{ display: "block", marginBottom: 4, fontSize: 12, color: "#c8d5ea" }}>Base URL</label>
                      <input
                        value={modelConfig.inferenceProvider?.base_url || "http://127.0.0.1:8080/v1"}
                        onChange={(e) => {
                          setModelConfig({
                            ...modelConfig,
                            inferenceProvider: {
                              ...(modelConfig.inferenceProvider || { kind: "openai_compatible", label: "OpenAI-Compatible" }),
                              base_url: e.target.value,
                            },
                          });
                        }}
                        placeholder="http://127.0.0.1:8080/v1"
                        style={{ width: "100%", padding: "7px 9px", borderRadius: 6, background: "#131313", color: "#ebebeb", border: "1px solid #3a3a3a" }}
                      />
                    </div>
                    <div>
                      <label style={{ display: "block", marginBottom: 4, fontSize: 12, color: "#c8d5ea" }}>API Key (optional)</label>
                      <input
                        type="password"
                        value={modelConfig.inferenceProvider?.api_key || ""}
                        onChange={(e) => {
                          setModelConfig({
                            ...modelConfig,
                            inferenceProvider: {
                              ...(modelConfig.inferenceProvider || { kind: "openai_compatible", label: "OpenAI-Compatible" }),
                              api_key: e.target.value || null,
                            },
                          });
                        }}
                        placeholder="sk-... (leave blank for local servers)"
                        style={{ width: "100%", padding: "7px 9px", borderRadius: 6, background: "#131313", color: "#ebebeb", border: "1px solid #3a3a3a" }}
                      />
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        className="setup-btn"
                        disabled={providerHealthChecking}
                        onClick={async () => {
                          setProviderHealthChecking(true);
                          setProviderHealthStatus(null);
                          try {
                            const result = await invoke<{ healthy: boolean; latency_ms?: number; error?: string }>("probe_openai_provider_health", {
                              baseUrl: modelConfig.inferenceProvider?.base_url || "http://127.0.0.1:8080/v1",
                              apiKey: modelConfig.inferenceProvider?.api_key || null,
                            });
                            if (result.healthy) {
                              setProviderHealthStatus(`✓ Connected (${result.latency_ms}ms)`);
                            } else {
                              setProviderHealthStatus(`✗ ${result.error || "Unreachable"}`);
                            }
                          } catch (err: any) {
                            setProviderHealthStatus(`✗ ${err?.message || String(err)}`);
                          } finally {
                            setProviderHealthChecking(false);
                          }
                        }}
                      >
                        {providerHealthChecking ? "Testing…" : "Test Connection"}
                      </button>
                      <button
                        className="setup-btn"
                        disabled={providerModelsDiscovering}
                        onClick={async () => {
                          setProviderModelsDiscovering(true);
                          setProviderModelsStatus(null);
                          try {
                            const models = await invoke<Array<{ id: string; name?: string }>>("discover_openai_provider_models", {
                              baseUrl: modelConfig.inferenceProvider?.base_url || "http://127.0.0.1:8080/v1",
                              apiKey: modelConfig.inferenceProvider?.api_key || null,
                            });
                            setDiscoveredModels(models);
                            setProviderModelsStatus(`✓ Found ${models.length} model(s)`);
                          } catch (err: any) {
                            setProviderModelsStatus(`✗ ${err?.message || String(err)}`);
                          } finally {
                            setProviderModelsDiscovering(false);
                          }
                        }}
                      >
                        {providerModelsDiscovering ? "Discovering…" : "Discover Models"}
                      </button>
                    </div>
                    {providerHealthStatus && (
                      <div style={{ fontSize: 12, color: providerHealthStatus.startsWith("✓") ? "#7dd87d" : "#ffb2b2" }}>
                        {providerHealthStatus}
                      </div>
                    )}
                    {providerModelsStatus && (
                      <div style={{ fontSize: 12, color: providerModelsStatus.startsWith("✓") ? "#7dd87d" : "#ffb2b2" }}>
                        {providerModelsStatus}
                      </div>
                    )}
                    {discoveredModels.length > 0 && (
                      <div>
                        <label style={{ display: "block", marginBottom: 4, fontSize: 12, color: "#c8d5ea" }}>Discovered Models</label>
                        <select
                          value={modelConfig.inferenceProvider?.selected_model || ""}
                          onChange={(e) => {
                            setModelConfig({
                              ...modelConfig,
                              inferenceProvider: {
                                ...(modelConfig.inferenceProvider || { kind: "openai_compatible", label: "OpenAI-Compatible" }),
                                selected_model: e.target.value,
                              },
                            });
                          }}
                          style={{ width: "100%", padding: "7px 9px", borderRadius: 6, background: "#131313", color: "#ebebeb", border: "1px solid #3a3a3a" }}
                        >
                          <option value="">Select a model</option>
                          {discoveredModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name || m.id}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    
                    {/* Save & Apply Provider button */}
                    <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid rgba(122,148,187,0.2)" }}>
                      <button
                        className="setup-btn primary"
                        style={{ fontSize: 12, padding: "7px 16px", width: "100%" }}
                        onClick={async () => {
                          try {
                            // Save the inference provider to SetupFlags via save_model_config
                            await invoke("save_model_config", {
                              config: {
                                ...modelConfig,
                                inferenceProvider: modelConfig.inferenceProvider,
                              },
                            });
                            setProviderSaveStatus("Saved ✓");
                            setTimeout(() => setProviderSaveStatus(null), 3000);
                          } catch (err: any) {
                            setProviderSaveStatus(`✗ ${err?.message || String(err)}`);
                          }
                        }}
                      >
                        Save & Apply Provider
                      </button>
                      {providerSaveStatus && (
                        <div style={{ marginTop: 6, fontSize: 12, color: providerSaveStatus.startsWith("✓") ? "#7dd87d" : "#ffb2b2" }}>
                          {providerSaveStatus}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* ── Card 3: Bound Model Parameters (Hot-Apply) ── */}
              {(() => {
                const boundModels = computeBoundModelList();
                if (boundModels.length === 0) return null;
                const selectedModel = boundModels.some((b) => b.model === boundParamsModel)
                  ? boundParamsModel
                  : boundModels[0].model;
                return (
                  <div style={{ marginBottom: 18, border: "1px solid rgba(122,148,187,0.35)", borderRadius: 8, padding: 12, background: "rgba(14,20,30,0.35)" }}>
                    <div style={{ marginBottom: 8, color: "#cde0ff", fontWeight: 700, fontSize: 13 }}>Bound Model Parameters (Hot-Apply)</div>
                    <div style={{ marginBottom: 10, fontSize: 12, color: "#9fb2c9", lineHeight: 1.45 }}>
                      Edit runtime parameters for the models currently bound below. Changes persist to the active model config and hot-apply with zero restart and zero legacy Modelfiles.
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
                      {boundModels.map((b) => (
                        <button
                          key={b.model}
                          className="setup-btn"
                          style={{
                            borderColor: selectedModel === b.model ? "#87b4ff" : undefined,
                            opacity: selectedModel === b.model ? 1 : 0.8,
                            fontSize: 11,
                            padding: "5px 10px",
                          }}
                          onClick={async () => {
                            setBoundParamsModel(b.model);
                            setBoundParamsStatus(null);
                            // Check if there's a saved override; if not, fetch recommended params
                            const saved = (modelConfig.modelParams || {})[b.model];
                            if (!saved || Object.keys(saved).length === 0) {
                              const recommended = await fetchRecommendedParams(b.model, b.role, llmProfile);
                              const draft: Record<string, string> = {};
                              for (const field of BOUND_PARAM_FIELDS) {
                                const val = recommended[field.key as keyof ModelRuntimeParamsFE];
                                draft[field.key] = val !== undefined && val !== null ? String(val) : "";
                              }
                              setBoundParamsDraft(draft);
                            } else {
                              setBoundParamsDraft(buildBoundParamsDraft(b.model));
                            }
                          }}
                        >
                          {b.model} ({b.label})
                        </button>
                      ))}
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "minmax(140px, 200px) minmax(160px, 1fr)", gap: 8, alignItems: "center", marginBottom: 12 }}>
                      {BOUND_PARAM_FIELDS.map((field) => (
                        <div key={`${selectedModel}_${field.key}`} style={{ display: "contents" }}>
                          <div style={{ fontSize: 12, color: "#c8d5ea" }}>{field.label}</div>
                          <input
                            value={boundParamsDraft[field.key] ?? ""}
                            onChange={(e) => {
                              const next = { ...boundParamsDraft, [field.key]: e.target.value };
                              setBoundParamsDraft(next);
                              setBoundParamsDirty(true);
                            }}
                            inputMode={field.numeric ? "numeric" : "text"}
                            placeholder={field.key === "numCtx" && profileBlueprint ? String(profileBlueprint.organizerCtx) : field.key === "numPredict" && profileBlueprint ? String(profileBlueprint.numPredict) : ""}
                            style={{ padding: "7px 9px", borderRadius: 6, background: "#131313", color: "#ebebeb", border: "1px solid #3a3a3a" }}
                          />
                        </div>
                      ))}
                    </div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button
                        className="setup-btn"
                        onClick={() => resetBoundParamsToProfileDefaults(selectedModel)}
                      >
                        Reset to Profile Defaults
                      </button>
                      <button
                        className={`setup-btn primary${boundParamsSaving ? " saving" : ""}`}
                        disabled={!boundParamsDirty || boundParamsSaving}
                        onClick={() => void saveBoundModelParams(selectedModel)}
                      >
                        {boundParamsSaving ? "Saving…" : "Save & Hot-Apply"}
                      </button>
                    </div>
                    {boundParamsStatus && (
                      <div style={{ marginTop: 8, fontSize: 12, color: boundParamsStatus.startsWith("Failed") ? "#ffb2b2" : "#7dd87d" }}>
                        {boundParamsStatus}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* ── Card 4: Sidecar Services ── */}
              <SidecarSettingsPanel onSidecarChange={setSidecarConfig} />

              {/* ── Collapsed reference sections ── */}
              <ModelRecommendationsPanel refreshKey={recommendationsRefreshKey} />

              <details style={{ marginBottom: 12, border: "1px solid rgba(122,148,187,0.35)", borderRadius: 8, padding: "10px 12px", background: "rgba(14,20,30,0.35)" }}>
                <summary style={{ cursor: "pointer", color: isLightMode ? "#1d2b3a" : "#dbe9ff", fontWeight: 700, fontSize: 13 }}>
                  Effective Context Footprint — {effectiveFootprint.level} · {effectiveFootprint.score.toFixed(2)} / 6.50
                </summary>
                <div style={{ marginTop: 10 }}>
                  <div style={{ marginBottom: 8, fontSize: 12, color: "#a8d7ff" }}>
                    Current capability mode: Repos {reposContextActive ? "ON" : "OFF"}, MCP {mcpContextActive ? "ON" : "OFF"},
                    {llmCapabilities.fullRagEnabled ? " Full RAG" : " Basic RAG"}, {llmCapabilities.multiMcpEnabled ? "Multi-MCP" : "Single-MCP"}.
                  </div>
                  <div className="footprint-card" style={{ marginBottom: 10 }}>
                    <div className="footprint-top-row">
                      <span style={{ color: isLightMode ? "#1d2b3a" : "#dbe9ff", fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 6 }}>
                        Effective Context Footprint
                        <span
                          className="footprint-help"
                          title="The Footprint Score estimates the cognitive load on your hardware. Scores > 5.0 require significant VRAM/RAM but allow for deeper RAG (Repos) and Multi-tool MCP usage."
                        >
                          ?
                        </span>
                      </span>
                      <span className="footprint-badge">{effectiveFootprint.level}</span>
                    </div>
                    <div style={{ marginTop: 4, fontSize: 12, color: isLightMode ? "#2b3c52" : "#b9cae7" }}>
                      Score {effectiveFootprint.score.toFixed(2)} / 6.50
                    </div>
                    <div style={{ marginTop: 4, fontSize: 12, color: isLightMode ? "#314a66" : "#9bb1d3" }}>
                      {effectiveFootprint.rationale}
                    </div>
                    <div style={{ marginTop: 6, fontSize: 12, color: isLightMode ? "#2f465f" : "#9fb2c9" }}>
                      This score estimates cognitive bandwidth load for the active profile and tools. Inputs:
                      profile base + live Organizer context (`num_ctx`) + planner memory budget + repo load + MCP load + planner + network.
                      Lower scores favor responsiveness on constrained hardware; higher scores favor richer context handling.
                    </div>
                    <div style={{ marginTop: 6, fontSize: 12, color: isLightMode ? "#2f465f" : "#9fb2c9" }}>
                      This score represents the estimated VRAM and cognitive load on your system. Higher scores allow for deeper project memory but may increase response latency.
                    </div>
                    <div style={{ marginTop: 8, fontSize: 12, color: isLightMode ? "#2f465f" : "#9fb2c9", lineHeight: 1.45 }}>
                      Active context windows (live): Organizer {organizerNumCtxLive.toLocaleString()} · Coder {coderNumCtxLive.toLocaleString()} · Summarizer {summarizerNumCtxLive.toLocaleString()} · Vision {visionNumCtxLive.toLocaleString()}.
                      Planner memory budget: {livePlannerTokenBudget.toLocaleString()} tokens.
                    </div>
                    <div style={{ marginTop: 6, fontSize: 12, color: isLightMode ? "#2f465f" : "#9fb2c9", lineHeight: 1.45 }}>
                      Recommended profile baseline: Organizer {contextPlan.organizer.toLocaleString()} · Coder {contextPlan.coder.toLocaleString()} · Summarizer {contextPlan.summarizer.toLocaleString()} · Vision {contextPlan.vision.toLocaleString()}.
                    </div>
                  </div>
                </div>
              </details>

              <details style={{ marginBottom: 12, border: "1px solid rgba(122,148,187,0.35)", borderRadius: 8, padding: "10px 12px", background: "rgba(14,20,30,0.35)" }}>
                <summary style={{ cursor: "pointer", color: isLightMode ? "#1d2b3a" : "#dbe9ff", fontWeight: 700, fontSize: 13 }}>
                  Performance Guide
                </summary>
                <div style={{ marginTop: 10 }}>
                  <div style={{ marginBottom: 8, fontSize: 12, color: isLightMode ? "#4e6175" : "#9e9e9e" }}>
                    Use these baselines to compare your specs via online tools to find the best fit.
                  </div>
                  <div className="perf-guide-table-sidebyside">
                    <div className="perf-guide-header-scale">Scale</div>
                    <div className="perf-guide-header-mac">Apple Silicon (Unified Memory)</div>
                    <div className="perf-guide-header-pc">PC (GPU VRAM + System RAM)</div>
                    <div className="perf-guide-header-cap">Capabilities</div>
                  
                    <div className="perf-guide-row-scale">Max (384–512 GB)</div>
                    <div className="perf-guide-row-mac">384–512 GB Unified (M3/M5 Ultra) — 120B–400B+ MoE, 256K ctx</div>
                    <div className="perf-guide-row-pc">384+ GB VRAM (4× RTX PRO 6000 Blackwell 96 GB) — 120B–400B+ MoE, 256K ctx</div>
                    <div className="perf-guide-row-cap">Full RAG · Multi-MCP · Deep loops</div>
                  
                    <div className="perf-guide-row-scale">Studio 256 (192–256 GB)</div>
                    <div className="perf-guide-row-mac">192–256 GB Unified (M-Ultra) — 70B–200B+ models, 256K ctx</div>
                    <div className="perf-guide-row-pc">192–256 GB VRAM (2×–3× RTX PRO 6000 Blackwell or 6×–8× RTX 5090) — 70B–200B+ models, 128K–256K ctx</div>
                    <div className="perf-guide-row-cap">Full RAG · Multi-MCP · Deep loops</div>
                  
                    <div className="perf-guide-row-scale">Studio 128 (96–128 GB)</div>
                    <div className="perf-guide-row-mac">96–128 GB Unified (M-Max / Ultra) — 70B Q8 or 120B Q4 / MoE, 128K ctx</div>
                    <div className="perf-guide-row-pc">96–128 GB VRAM (RTX PRO 6000 96 GB, 4× RTX 5090, or DGX Spark 128 GB) — 70B Q8 or 120B Q4 / MoE, 128K ctx</div>
                    <div className="perf-guide-row-cap">Full RAG · Multi-MCP · Deep loops</div>
                  
                    <div className="perf-guide-row-scale">Pro 64 (48–64 GB)</div>
                    <div className="perf-guide-row-mac">48–64 GB Unified (M1–M5 Max) — 35B MoE (qwen4-planner-256k), 64K–256K ctx</div>
                    <div className="perf-guide-row-pc">48–64 GB VRAM (2× RTX 3090/4090/5090 or RTX 6000 Ada 48 GB) — 35B MoE or 70B Q4, 64K–128K ctx</div>
                    <div className="perf-guide-row-cap">Full RAG · Multi-MCP · Deep loops</div>
                  
                    <div className="perf-guide-row-scale">Standard 32 (24–32 GB)</div>
                    <div className="perf-guide-row-mac">24–32 GB Unified (M-Pro) — 14B–35B Q4, 32K–64K ctx</div>
                    <div className="perf-guide-row-pc">24–32 GB VRAM (RTX 5090 32 GB / RTX 4090 / 3090 24 GB) — 14B–35B Q4, 32K–64K ctx</div>
                    <div className="perf-guide-row-cap">Full RAG · Multi-MCP · Extended loops</div>
                  
                    <div className="perf-guide-row-scale">Baseline 16 (12–16 GB)</div>
                    <div className="perf-guide-row-mac">16 GB Unified (M-Base) — 7B–14B Q4, 16K ctx</div>
                    <div className="perf-guide-row-pc">12–16 GB VRAM + 32 GB RAM (RTX 4080 / 5070 Ti / 4070 / 3060 12G) — 7B–14B Q4, 16K–32K ctx</div>
                    <div className="perf-guide-row-cap">Full RAG · Multi-MCP · Standard loops</div>
                  
                    <div className="perf-guide-row-scale">Light (8 GB)</div>
                    <div className="perf-guide-row-mac">8 GB Unified — 3B–4B Q4, 4K–8K ctx</div>
                    <div className="perf-guide-row-pc">8 GB VRAM + 16–32 GB RAM (RTX 4060 Baseline) — 4B–8B Q4, 8K–16K ctx</div>
                    <div className="perf-guide-row-cap">Full RAG (32 GB RAM) · Selective MCP</div>
                  
                    <div className="perf-guide-row-scale">Minimal (≤ 4 GB / CPU)</div>
                    <div className="perf-guide-row-mac">Constrained / CPU fallback — 1.5B–3B, 2K ctx</div>
                    <div className="perf-guide-row-pc">≤ 4 GB VRAM or CPU-only — 1.5B–3B, 2K–4K ctx</div>
                    <div className="perf-guide-row-cap">Repos OFF · MCP OFF (auto-gated)</div>
                  </div>
                </div>
              </details>

            </div>
            </ErrorBoundary>
          )}

          {currentTab?.type === "workspace" && workspaceTab === "Roles" && (
            <div className="llm-settings-card">
              <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                <h3 style={{ marginTop: 0 }}>Roles Manager</h3>
              <p>Manage built-in and custom roles for specialized agent behavior. Built-in roles cannot be deleted. Assign project default roles in <strong>Workspace → Projects</strong>.</p>

              <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)", fontWeight: 700 }}>Available Roles</label>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {roles.map(role => (
                    <div key={role.id} style={{ border: "1px solid var(--app-border)", borderRadius: 6, padding: 8, background: isLightMode ? "rgba(255,255,255,0.08)" : "transparent" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                        <strong style={{ fontSize: 13, color: "var(--app-text)" }}>{role.name} {role.isBuiltin && "(built-in)"}</strong>
                        {!role.isBuiltin && (
                          <button
                            className="setup-btn"
                            onClick={async () => {
                              try {
                                await invoke("delete_custom_role", { roleId: role.id });
                                const updated = await invoke<RoleDefinition[]>("list_roles");
                                setRoles(updated);
                                showRuntimeToast(`Deleted role "${role.name}"`, 2500);
                              } catch (error) { showRuntimeToast(String(error)); }
                            }}
                            style={{ padding: "3px 8px", fontSize: 11 }}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                      <div style={{ fontSize: 11, color: isLightMode ? "#526272" : "#9da8b8", marginBottom: 4 }}>
                        ID: {role.id} | Policy: {role.toolPolicy}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--app-text)", whiteSpace: "pre-wrap", maxHeight: 60, overflowY: "auto" }}>
                        {role.systemPrompt.substring(0, 200)}{role.systemPrompt.length > 200 ? "..." : ""}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                <label style={{ display: "block", marginBottom: 6, color: "var(--app-text)", fontWeight: 700 }}>New / Edit Custom Role</label>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <input
                    type="text"
                    placeholder="Role ID (slug, e.g. my_custom_role)"
                    id="custom-role-id"
                    style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", fontSize: 12 }}
                  />
                  <input
                    type="text"
                    placeholder="Role Name (e.g. My Custom Role)"
                    id="custom-role-name"
                    style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", fontSize: 12 }}
                  />
                  <input
                    type="text"
                    placeholder="Badge (emoji or short text)"
                    id="custom-role-badge"
                    style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", fontSize: 12 }}
                  />
                  <select
                    id="custom-role-policy"
                    style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", fontSize: 12 }}
                  >
                    <option value="standard">Standard</option>
                    <option value="read_only">Read Only</option>
                    <option value="full_build">Full Build</option>
                  </select>
                  <textarea
                    id="custom-role-prompt"
                    placeholder="System Prompt (instructions for the agent)"
                    rows={4}
                    style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", fontSize: 12, resize: "vertical" }}
                  />
                  <input
                    type="text"
                    placeholder="Handoff Contract (optional)"
                    id="custom-role-handoff"
                    style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", fontSize: 12 }}
                  />
                  <input
                    type="text"
                    placeholder="Optional Model Override (e.g. gpt-4, claude-3-opus)"
                    id="custom-role-model"
                    style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", fontSize: 12 }}
                  />
                  <button
                    className="setup-btn primary"
                    onClick={async () => {
                      const id = (document.getElementById("custom-role-id") as HTMLInputElement)?.value?.trim() || "";
                      const name = (document.getElementById("custom-role-name") as HTMLInputElement)?.value?.trim() || "";
                      const badge = (document.getElementById("custom-role-badge") as HTMLInputElement)?.value?.trim() || "🤖";
                      const toolPolicy = ((document.getElementById("custom-role-policy") as HTMLSelectElement)?.value || "standard") as RoleDefinition["toolPolicy"];
                      const systemPrompt = (document.getElementById("custom-role-prompt") as HTMLTextAreaElement)?.value?.trim() || "";
                      const handoffContract = (document.getElementById("custom-role-handoff") as HTMLInputElement)?.value?.trim() || "";
                      const optionalModelOverride = (document.getElementById("custom-role-model") as HTMLInputElement)?.value?.trim() || null;

                      const draft: Partial<RoleDefinition> = { id, name, badge, isBuiltin: false, systemPrompt, toolPolicy, handoffContract, optionalModelOverride };
                      const error = validateCustomRoleDraft(draft, roles);
                      if (error) { showRuntimeToast(error, 3000); return; }

                      try {
                        await invoke("save_custom_role", { role: draft });
                        const updated = await invoke<RoleDefinition[]>("list_roles");
                        setRoles(updated);
                        showRuntimeToast(`Saved role "${name}"`, 2500);
                        // Clear form
                        (document.getElementById("custom-role-id") as HTMLInputElement).value = "";
                        (document.getElementById("custom-role-name") as HTMLInputElement).value = "";
                        (document.getElementById("custom-role-badge") as HTMLInputElement).value = "";
                        (document.getElementById("custom-role-prompt") as HTMLTextAreaElement).value = "";
                        (document.getElementById("custom-role-handoff") as HTMLInputElement).value = "";
                        (document.getElementById("custom-role-model") as HTMLInputElement).value = "";
                      } catch (error) { showRuntimeToast(String(error)); }
                    }}
                  >
                    Save Custom Role
                  </button>
                </div>
              </div>
            </div>
            </div>
          )}
          {currentTab?.type === "workspace" && workspaceTab === "Devices" && (
            <>
              <ServerSettings />
              {/* MAC-W2B: Mount PeerDevicesPanel for paired device management. */}
              <PeerDevicesPanel
                devices={pairedDevices}
                cards={peerCards}
                policy={peerPolicy}
                busyDeviceId={peerBusyDeviceId}
                onTogglePolicy={async (field) => {
                  const nextValue = !peerPolicy[field];
                  const prevPolicy = peerPolicy;
                  setPeerPolicy((prev) => ({ ...prev, [field]: nextValue }));
                  try {
                    const updated: any = await invoke("set_setup_flags", {
                      args: { [field]: nextValue },
                    });
                    setPeerPolicy((prev) => ({
                      localUserPriority: typeof updated?.localUserPriority === "boolean" ? updated.localUserPriority : prev.localUserPriority,
                      dndMode: typeof updated?.dndMode === "boolean" ? updated.dndMode : prev.dndMode,
                    }));
                  } catch (err) {
                    setPeerPolicy(prevPolicy);
                    showRuntimeToast(`Could not save peer policy: ${err instanceof Error ? err.message : String(err)}`);
                  }
                }}
                onAddDevice={async (draft) => {
                  const slug = draft.displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "iris-peer";
                  const existing = draft.id ? pairedDevices.find((d) => d.id === draft.id) : undefined;
                  const id = draft.id || `${slug}-${Date.now().toString(36)}`;
                  const saved = await invoke("upsert_paired_device", {
                    device: {
                      id,
                      displayName: draft.displayName,
                      baseUrl: draft.baseUrl,
                      trustMode: toBackendTrustMode(draft.trustMode),
                      enabled: existing ? existing.enabled : true,
                      defaultRoleIds: existing?.defaultRoleIds || [],
                    },
                    token: draft.token || null,
                  });
                  setPairedDevices(normalizePeerDevicesFromBackend(saved));
                  showRuntimeToast(`${draft.id ? "Updated" : "Saved"} paired device "${draft.displayName}".`);
                }}
                onRemoveDevice={async (deviceId) => {
                  try {
                    const updated = await invoke("remove_paired_device", { deviceId });
                    setPairedDevices(normalizePeerDevicesFromBackend(updated));
                    setPeerCards((prev) => {
                      const next = { ...prev };
                      delete next[deviceId];
                      return next;
                    });
                  } catch (err) {
                    showRuntimeToast(`Could not remove device: ${err instanceof Error ? err.message : String(err)}`);
                  }
                }}
                onToggleEnabled={async (deviceId, enabled) => {
                  const device = pairedDevices.find((d) => d.id === deviceId);
                  if (!device) return;
                  try {
                    const updated = await invoke("upsert_paired_device", {
                      device: {
                        id: device.id,
                        displayName: device.displayName,
                        baseUrl: device.baseUrl,
                        trustMode: toBackendTrustMode(device.trustMode),
                        enabled,
                        defaultRoleIds: device.defaultRoleIds || [],
                      },
                      token: null,
                    });
                    setPairedDevices(normalizePeerDevicesFromBackend(updated));
                  } catch (err) {
                    showRuntimeToast(`Could not update device: ${err instanceof Error ? err.message : String(err)}`);
                  }
                }}
                onChangeTrustMode={async (deviceId, mode) => {
                  const device = pairedDevices.find((d) => d.id === deviceId);
                  if (!device) return;
                  try {
                    const updated = await invoke("upsert_paired_device", {
                      device: {
                        id: device.id,
                        displayName: device.displayName,
                        baseUrl: device.baseUrl,
                        trustMode: toBackendTrustMode(mode),
                        enabled: device.enabled,
                        defaultRoleIds: device.defaultRoleIds || [],
                      },
                      token: null,
                    });
                    setPairedDevices(normalizePeerDevicesFromBackend(updated));
                  } catch (err) {
                    showRuntimeToast(`Could not update trust mode: ${err instanceof Error ? err.message : String(err)}`);
                  }
                }}
                onTestDevice={async (deviceId) => {
                  const device = pairedDevices.find((d) => d.id === deviceId);
                  if (!device) return;
                  setPeerBusyDeviceId(deviceId);
                  try {
                    const raw = await invoke<Record<string, any>>("probe_paired_device", {
                      deviceId,
                    });
                    const stateRaw = String(raw?.state ?? "idle").toLowerCase();
                    const cardState: PeerHeartbeatCard["state"] =
                      stateRaw === "busy" || stateRaw === "working"
                        ? stateRaw
                        : stateRaw === "thinking" || stateRaw === "running_tool" || stateRaw === "typing"
                          ? "working"
                          : "idle";
                    setPeerCards((prev) => ({
                      ...prev,
                      [deviceId]: {
                        deviceId,
                        displayName: String(raw?.displayName ?? raw?.display_name ?? device.displayName),
                        online: raw?.online !== false,
                        state: cardState,
                        busyWithLocalUser: Boolean(raw?.busyWithLocalUser ?? raw?.busy_with_local_user ?? false),
                        activeModel: raw?.activeModel ?? raw?.active_model ?? undefined,
                        activeRoles: Array.isArray(raw?.activeRoles ?? raw?.active_roles)
                          ? (raw.activeRoles ?? raw.active_roles)
                          : [],
                      },
                    }));
                    showRuntimeToast(`${device.displayName} is online.`);
                  } catch (err) {
                    setPeerCards((prev) => ({
                      ...prev,
                      [deviceId]: {
                        deviceId,
                        displayName: device.displayName,
                        online: false,
                        state: "idle",
                        busyWithLocalUser: false,
                      },
                    }));
                    showRuntimeToast(`Test failed for ${device.displayName}: ${err instanceof Error ? err.message : String(err)}`);
                  } finally {
                    setPeerBusyDeviceId((prev) => (prev === deviceId ? null : prev));
                  }
                }}
                discoveredPeers={discoveredPeers}
                onScanLan={() => void scanForLocalIrisPeers()}
                isScanningLan={isScanningLan}
                lanScanStatus={lanScanStatus}
              />
            <div className="llm-settings-card runtime-preferences">
              <div className="server-section">
                <div style={{ marginBottom: 8, color: isLightMode ? "#26384d" : "#dbe9ff", fontWeight: 700, fontSize: 12 }}>
                  Runtime Notifications + Mini-Player
                </div>
                <div style={{ display: "grid", gap: 8, fontSize: 12, color: isLightMode ? "#32485e" : "#cfdcf1" }}>
                  <label>
                    <input
                      type="checkbox"
                      checked={runtimeNotificationPrefs.miniPlayerEnabled}
                      onChange={(e) => setRuntimeNotificationPrefs((prev) => ({ ...prev, miniPlayerEnabled: e.target.checked }))}
                      style={{ marginRight: 8 }}
                    />
                    Enable compact runtime mini-player in chat
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={runtimeNotificationPrefs.notifyMilestones}
                      onChange={(e) => setRuntimeNotificationPrefs((prev) => ({ ...prev, notifyMilestones: e.target.checked }))}
                      style={{ marginRight: 8 }}
                    />
                    Notify milestones (planning/executing/qa/paused)
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={runtimeNotificationPrefs.notifyCompletion}
                      onChange={(e) => setRuntimeNotificationPrefs((prev) => ({ ...prev, notifyCompletion: e.target.checked }))}
                      style={{ marginRight: 8 }}
                    />
                    Notify completion
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={runtimeNotificationPrefs.notifyBlockers}
                      onChange={(e) => setRuntimeNotificationPrefs((prev) => ({ ...prev, notifyBlockers: e.target.checked }))}
                      style={{ marginRight: 8 }}
                    />
                    Notify blockers/failures
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={runtimeNotificationPrefs.quietMode}
                      onChange={(e) => setRuntimeNotificationPrefs((prev) => ({ ...prev, quietMode: e.target.checked }))}
                      style={{ marginRight: 8 }}
                    />
                    Quiet mode (suppress runtime toasts)
                  </label>
                </div>
              </div>

              {ENABLE_DEVELOPER_TOOLS && <details>
                <summary style={{ cursor: "pointer", color: "#b9cae7", marginBottom: 8 }}>Memory Debug Signals</summary>
                <div style={{ fontSize: 13, lineHeight: 1.5, marginTop: 8 }}>
                  <div><strong>Planner path:</strong> {memoryDebug.plannerPath}</div>
                  <div><strong>Planner strategy:</strong> {memoryDebug.plannerStrategy || "(n/a)"}</div>
                  <div><strong>Planner intent:</strong> {memoryDebug.plannerIntent || "(n/a)"}</div>
                  <div><strong>Suggested Godot:</strong> {memoryDebug.suggestedGodotVersion || "unspecified"}</div>
                  <div><strong>Last resolver:</strong> {memoryDebug.lastResolver}</div>
                  <div><strong>Last numeric anchor:</strong> {memoryDebug.lastNumericAnchor ?? "(none)"}</div>
                  <div><strong>Active artifact:</strong> {memoryDebug.activeArtifactLabel}</div>
                  <div><strong>Transcript chars:</strong> {memoryDebug.transcriptChars}</div>
                  <div><strong>Updated:</strong> {memoryDebug.updatedAt ? new Date(memoryDebug.updatedAt * 1000).toLocaleTimeString() : "(not yet)"}</div>
                </div>

                <hr style={{ opacity: 0.2, margin: "12px 0" }} />
                <div style={{ fontSize: 13, lineHeight: 1.5 }}>
                  <div><strong>Lane • Project</strong></div>
                  <div style={{ opacity: 0.9 }}>{memoryDebug.laneProject || "(empty)"}</div>
                  <div style={{ marginTop: 8 }}><strong>Lane • Coding</strong></div>
                  <div style={{ opacity: 0.9 }}>{memoryDebug.laneCoding || "(empty)"}</div>
                  <div style={{ marginTop: 8 }}><strong>Lane • Recall</strong></div>
                  <div style={{ opacity: 0.9 }}>{memoryDebug.laneRecall || "(empty)"}</div>
                </div>
              </details>}
            </div>
            </>
          )}
        </div>
      )}

      {currentTab?.type === "tools" && (
        <div className="settings-container">
          <div className="llm-settings-card">
            <h3>Tools Center</h3>
            <ToolsCenterPanel />
            <p>
              Built-in tools are fixed guidance for Iris. Custom tools are instruction-only and let you add project-specific rules for how Iris should choose actions.
            </p>

            <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 12, background: isLightMode ? "rgba(86, 112, 138, 0.1)" : "#131b26" }}>
              <div style={{ fontWeight: 700, marginBottom: 8, color: "var(--app-text)" }}>How to use Tools Center</div>
              <div style={{ fontSize: 12, color: isLightMode ? "#32485e" : "#c6d5e7", lineHeight: 1.5, marginBottom: 8 }}>
                Think of custom tools as planning rules for Iris, not new code modules. They help Iris choose among existing capabilities (Filesystem, MCP, SSH, Desktop, Memory, Network).
              </div>

              <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 6, fontWeight: 700 }}>Limitations</div>
              <ul style={{ margin: "0 0 10px 18px", padding: 0, fontSize: 12, color: isLightMode ? "#3d556d" : "#b8c8db", lineHeight: 1.45 }}>
                <li>Custom tools cannot create new runtime commands, APIs, or backend functions.</li>
                <li>Built-in tools are fixed and cannot be removed or disabled.</li>
                <li>Instructions influence planning, but cannot guarantee behavior if required context is missing.</li>
                <li>Custom tools only apply after you click Save Tools.</li>
              </ul>

              <div style={{ fontSize: 12, color: "var(--app-text)", marginBottom: 6, fontWeight: 700 }}>Write an effective instructional tool</div>
              <ol style={{ margin: "0 0 10px 18px", padding: 0, fontSize: 12, color: isLightMode ? "#3d556d" : "#b8c8db", lineHeight: 1.45 }}>
                <li>Name: keep it specific (for example, "Godot Scene Edit Policy").</li>
                <li>Description: state the decision goal in one sentence.</li>
                <li>How it works: define when to prefer one built-in tool over another and list hard constraints.</li>
                <li>Enable the tool and click Save Tools.</li>
              </ol>

              <details>
                <summary style={{ cursor: "pointer", color: isLightMode ? "#24486a" : "#9dc2ea", fontSize: 12, fontWeight: 700 }}>Example instructional tools that work with this framework</summary>
                <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ border: "1px solid var(--app-border)", borderRadius: 6, padding: 8, background: "var(--app-panel-bg)" }}>
                    <div style={{ fontSize: 12, color: "var(--app-text)", fontWeight: 700, marginBottom: 4 }}>Example 1: Godot Scene Edit Policy</div>
                    <div style={{ fontSize: 12, color: isLightMode ? "#3d556d" : "#b8c8db", whiteSpace: "pre-wrap", lineHeight: 1.45 }}>
                      Name: Godot Scene Edit Policy{"\n"}
                      Description: Prefer direct local edits for known .tscn paths and use MCP only for engine-specific checks.{"\n"}
                      How it works: If the user asks to resize, rename, or patch a known scene file path, use Filesystem first. Use MCP only when the user asks for engine-only operations or verification not available via direct file edits. If path is unknown, list likely scene folders before editing.
                    </div>
                  </div>

                  <div style={{ border: "1px solid var(--app-border)", borderRadius: 6, padding: 8, background: "var(--app-panel-bg)" }}>
                    <div style={{ fontSize: 12, color: "var(--app-text)", fontWeight: 700, marginBottom: 4 }}>Example 2: Remote-first SSH Workflow</div>
                    <div style={{ fontSize: 12, color: isLightMode ? "#3d556d" : "#b8c8db", whiteSpace: "pre-wrap", lineHeight: 1.45 }}>
                      Name: Remote Build Policy{"\n"}
                      Description: Keep file operations on the configured SSH host when the active project is remote.{"\n"}
                      How it works: When active project has an enabled SSH bridge, prefer SSH list/read/write/move/exec for project files and build commands. Avoid local filesystem writes unless user explicitly requests local-only changes.
                    </div>
                  </div>

                  <div style={{ border: "1px solid var(--app-border)", borderRadius: 6, padding: 8, background: "var(--app-panel-bg)" }}>
                    <div style={{ fontSize: 12, color: "var(--app-text)", fontWeight: 700, marginBottom: 4 }}>Example 3: Freshness Guardrail</div>
                    <div style={{ fontSize: 12, color: isLightMode ? "#3d556d" : "#b8c8db", whiteSpace: "pre-wrap", lineHeight: 1.45 }}>
                      Name: Fresh Data Policy{"\n"}
                      Description: Use Network only for time-sensitive or internet-only questions.{"\n"}
                      How it works: Default to local project context and memory. Use Network lookup only for live data (news, weather, release status) or when user explicitly asks for latest online information.
                    </div>
                  </div>
                </div>
              </details>
            </div>

            <div style={{ marginBottom: 14, border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
              <div style={{ marginBottom: 8, fontSize: 12, color: isLightMode ? "#4c6074" : "#b1b1b1" }}>
                Built-in tools are not toggleable. They describe the capabilities Iris can reason about when planning work.
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 }}>
                {INTERNAL_IRIS_TOOLS.map((tool) => (
                  <div key={tool.id} style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: isLightMode ? "rgba(86, 112, 138, 0.08)" : "#111824" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                      <strong style={{ color: "var(--app-text)" }}>{tool.name}</strong>
                      <span style={{ fontSize: 11, color: isLightMode ? "#5e7488" : "#93a8bf" }}>Fixed</span>
                    </div>
                    <div style={{ fontSize: 12, color: isLightMode ? "#32485e" : "#d6deea", marginBottom: 8 }}>{tool.description}</div>
                    <div style={{ fontSize: 12, color: isLightMode ? "#4c6074" : "#b9c7d8", lineHeight: 1.45 }}>{tool.instructions}</div>
                  </div>
                ))}
              </div>
            </div>

            <div className="llm-settings-actions" style={{ marginBottom: 12 }}>
              <button className="setup-btn primary" disabled={menuLocked} onClick={addCustomToolDraft}>Add Instruction Tool</button>
              <button
                className={`setup-btn${toolDirty ? " primary" : ""}`}
                disabled={!toolDirty}
                onClick={saveToolRegistry}
              >
                {toolDirty ? "Save Tools" : "Saved"}
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "min(72vh, 760px)", overflowY: "auto", overflowX: "hidden", paddingRight: 4 }}>
              {(Array.isArray(toolDraft) ? toolDraft : []).filter((tool) => tool.scope !== "internal").map((tool) => (
                <div key={tool.id} style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 10, background: "var(--app-panel-bg)" }}>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, flexWrap: "wrap" }}>
                    <input
                      value={tool.name}
                      onChange={(e) => updateToolDraft(tool.id, { name: e.target.value })}
                      style={{ minWidth: 240, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                    />
                    <label style={{ fontSize: 12, color: "var(--app-text)" }}>
                      <input
                        type="checkbox"
                        checked={tool.enabled}
                        onChange={(e) => updateToolDraft(tool.id, { enabled: e.target.checked })}
                        style={{ marginRight: 6 }}
                      />
                      Enabled
                    </label>
                    <button className="setup-btn" onClick={() => removeCustomToolDraft(tool.id)}>Remove</button>
                  </div>
                  <div style={{ marginBottom: 8 }}>
                    <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>Description</label>
                    <textarea
                      rows={2}
                      value={tool.description}
                      onChange={(e) => updateToolDraft(tool.id, { description: e.target.value })}
                      style={{ width: "100%", boxSizing: "border-box", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", padding: 8 }}
                    />
                  </div>
                  <div>
                    <label style={{ display: "block", fontSize: 12, color: "var(--app-text)", marginBottom: 4 }}>How it works</label>
                    <textarea
                      rows={4}
                      value={tool.instructions}
                      onChange={(e) => updateToolDraft(tool.id, { instructions: e.target.value })}
                      placeholder="Explain when Iris should use this capability and what constraints it should follow."
                      style={{ width: "100%", boxSizing: "border-box", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)", padding: 8 }}
                    />
                  </div>
                </div>
              ))}
              {(!Array.isArray(toolDraft) || !toolDraft.filter((tool) => tool.scope !== "internal").length) && (
                <div style={{ color: "#aaa", fontSize: 13 }}>No custom instructional tools yet.</div>
              )}
            </div>
          </div>
        </div>
      )}

      {currentTab?.type === "agent-stats" && (
        <div className="settings-container">
          <div className="llm-settings-card">
            <h3>Agent Stats</h3>
            <ResearchHistory />
            <h4>Live Telemetry</h4>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 8, marginBottom: 12 }}>
              <div style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 8 }}>
                <div style={{ fontSize: 11, color: isLightMode ? "#5e7488" : "#93a8bf" }}>Generation (tok/s)</div>
                <strong style={{ color: "var(--app-text)" }}>{agentTelemetry?.summary?.lastTokensPerSecond != null ? agentTelemetry.summary.lastTokensPerSecond.toFixed(1) : "—"}</strong>
              </div>
              <div style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 8 }}>
                <div style={{ fontSize: 11, color: isLightMode ? "#5e7488" : "#93a8bf" }}>Last call (ms)</div>
                <strong style={{ color: "var(--app-text)" }}>{agentTelemetry?.summary?.lastWallClockMs ?? "—"}</strong>
              </div>
              <div style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 8 }}>
                <div style={{ fontSize: 11, color: isLightMode ? "#5e7488" : "#93a8bf" }}>Inference calls</div>
                <strong style={{ color: "var(--app-text)" }}>{agentTelemetry?.summary?.inferenceCalls ?? 0}</strong>
              </div>
              <div style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 8 }}>
                <div style={{ fontSize: 11, color: isLightMode ? "#5e7488" : "#93a8bf" }}>Tool calls</div>
                <strong style={{ color: "var(--app-text)" }}>{agentTelemetry?.summary?.toolCalls ?? 0}</strong>
              </div>
              <div style={{ border: "1px solid var(--app-border)", borderRadius: 8, padding: 8 }}>
                <div style={{ fontSize: 11, color: isLightMode ? "#5e7488" : "#93a8bf" }}>Sidecar probes</div>
                <strong style={{ color: "var(--app-text)" }}>{agentTelemetry?.summary?.sidecarProbes ?? 0}</strong>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}>
              <button className="setup-btn" onClick={async () => {
                try {
                  const value = await invoke<any>("get_agent_telemetry");
                  setAgentTelemetry(value ?? null);
                  setAgentTelemetryStatus("");
                } catch (error) {
                  setAgentTelemetryStatus(`Telemetry load failed: ${String(error)}`);
                }
              }}>Refresh Telemetry</button>
              {agentTelemetryStatus && <span role="status" style={{ fontSize: 12, color: "var(--app-text)" }}>{agentTelemetryStatus}</span>}
            </div>
            {!!agentTelemetry?.samples?.length && (
              <div style={{ marginBottom: 12, maxHeight: 180, overflowY: "auto", border: "1px solid var(--app-border)", borderRadius: 8, padding: 8 }}>
                {agentTelemetry.samples.slice(-12).reverse().map((sample, index) => (
                  <div key={`${sample.ts}_${index}`} style={{ display: "flex", gap: 10, fontSize: 12, color: "var(--app-text)", padding: "3px 0", borderBottom: "1px solid var(--app-border)" }}>
                    <span style={{ minWidth: 150 }}>{sample.stage}</span>
                    <span>{sample.inference?.tokensPerSecond != null ? `${sample.inference.tokensPerSecond.toFixed(1)} tok/s` : sample.toolLatencyMs != null ? `${sample.toolLatencyMs} ms` : sample.sidecarLatencyMs != null ? `${sample.sidecarLatencyMs} ms` : "—"}</span>
                    <span>{sample.inference?.promptEvalCount != null ? `prefill ${sample.inference.promptEvalCount}` : sample.inference?.evalCount != null ? `gen ${sample.inference.evalCount}` : "pending"}</span>
                    <span>{sample.ok ? "ok" : "failed"}</span>
                  </div>
                ))}
              </div>
            )}
            <h4>Observed Tool Outcomes</h4>
            <div className="skill-outcomes">
              <div className="skill-outcome-row"><strong>Tool</strong><span>Success</span><span>Failed</span><span>Verified</span></div>
              {Object.entries(observedProficiencies).map(([name, stats]) => (
                <div className="skill-outcome-row" key={name}><span>{name}</span><span>{stats.successes}</span><span>{stats.failures}</span><span>{stats.verifiedCheckpoints}</span></div>
              ))}
              {!Object.keys(observedProficiencies).length && <p>No tool outcomes recorded yet.</p>}
            </div>
            <h4>Personal Proficiency Ratings</h4>
            <p>
              These proficiencies model {assistantLabel}'s perceived capability levels. Defaults ship per app release, then evolve from usage and feedback.
            </p>

            <div style={{ marginBottom: 12, fontSize: 12, color: isLightMode ? "#3f566d" : "#b5c5d8" }}>
              Last task confidence: <strong>{lastTaskConfidence}</strong>/100 {lastTaskTags.length ? `| Tags: ${lastTaskTags.join(", ")}` : ""}
            </div>

            <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
              <input
                value={agentStatsDraftName}
                onChange={(e) => setAgentStatsDraftName(e.target.value)}
                placeholder="Add new proficiency (e.g., Shader Authoring)"
                style={{ minWidth: 280, flex: 1, padding: "8px 10px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
              />
              <button
                className="setup-btn primary"
                onClick={async () => {
                  const name = agentStatsDraftName.trim();
                  if (!name) return;
                  const exists = agentProficiencies.some((p) => normalizeProficiencyName(p.name) === normalizeProficiencyName(name));
                  if (exists) return;
                  setAgentStatsDraftName("");
                  await persistAgentProficiencies([...agentProficiencies, { id: makeId("prof"), name, score: 50 }]);
                }}
              >
                Add Proficiency
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "minmax(220px, 1fr) 150px 180px", gap: 8, alignItems: "center" }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: "var(--app-text)" }}>Proficiency</div>
              <div style={{ fontSize: 12, fontWeight: 700, color: "var(--app-text)" }}>Score</div>
              <div style={{ fontSize: 12, fontWeight: 700, color: "var(--app-text)" }}>Adjust</div>
              {agentProficiencies.map((item) => (
                <div key={item.id} style={{ display: "contents" }}>
                  <input
                    key={`${item.id}_name`}
                    value={item.name}
                    onChange={(e) => setAgentProficiencies((prev) => prev.map((p) => p.id === item.id ? { ...p, name: e.target.value } : p))}
                    onBlur={() => void persistAgentProficiencies(agentProficiencies)}
                    style={{ padding: "7px 9px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                  />
                  <input
                    key={`${item.id}_score`}
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    value={Number(item.score).toFixed(1)}
                    onChange={(e) => {
                      const nextScore = clampScore(Number(e.target.value || 0));
                      setAgentProficiencies((prev) => prev.map((p) => p.id === item.id ? { ...p, score: nextScore } : p));
                    }}
                    onBlur={() => void persistAgentProficiencies(agentProficiencies)}
                    style={{ padding: "7px 9px", borderRadius: 6, border: "1px solid var(--app-border)", background: "var(--app-input-bg)", color: "var(--app-text)" }}
                  />
                  <div key={`${item.id}_actions`} style={{ display: "flex", gap: 6 }}>
                    <button
                      className="setup-btn"
                      onClick={() => setAgentProficiencies((prev) => prev.map((p) => p.id === item.id ? { ...p, score: clampScore(p.score - 1) } : p))}
                    >
                      -1
                    </button>
                    <button
                      className="setup-btn"
                      onClick={() => setAgentProficiencies((prev) => prev.map((p) => p.id === item.id ? { ...p, score: clampScore(p.score + 1) } : p))}
                    >
                      +1
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div style={{ marginTop: 12 }}>
              <button className="setup-btn primary" onClick={() => void persistAgentProficiencies(agentProficiencies)}>Save Agent Stats</button>
            </div>
          </div>
        </div>
      )}

      {currentTab?.type === "chat" && (
        <>
        {(() => {
          const progress = agentProgressByTab[activeTab];
          const running = isGenerating && respondingTab === activeTab;
          const resumable = !!progress && !running && progress.status !== "completed" && !dismissedResumeTabs.includes(activeTab);
          const status = running ? activeInlinePermission ? "Awaiting approval" : "Working" : resumable ? "Paused: progress saved" : (respondingTab !== null && respondingTab !== activeTab && isGenerating) ? `Busy in ${tabs.find(t => t.id === respondingTab)?.title || "another tab"}` : "Ready";
          const elapsed = Math.max(0, Math.floor((runtimeNow - (agentStartedAtByTab[activeTab] || runtimeNow)) / 1000));
          const task = autonomousTasks.find((item) => autonomousRuntimeById[item.id]?.linkedTabId === activeTab);
          const activity = (workLogByTab[activeTab] || []).slice(-8);
          // Sprint 4C-3: Live step visibility — show the current thinking step or latest activity entry prominently.
          const liveStep = running ? (thinkingStep || activity[activity.length - 1]?.text || "Starting turn...") : null;
          const showActivity = running || activity.length > 0;
          return <div className="agent-status-area">
          <div className={`agent-progress-strip${resumable ? " paused" : ""}`}>
            <Activity size={15} aria-hidden="true" className={running ? "agent-progress-pulse" : ""} />
            <span className="agent-progress-status" role="status" aria-live="polite">{status}</span>
            {running && liveStep && <span className="agent-progress-step" title={liveStep}>{liveStep}</span>}
            {!running && <span className="agent-progress-step" title={agentStatusByTab[activeTab]}>{(modelConfig.inferenceProvider?.kind === "openai_compatible" ? (modelConfig.inferenceProvider?.selected_model || "").trim() : "") || (directBindings?.organizerModel || "").trim() || (modelConfig.organizerModel || "").trim() || progress?.currentStep || progress?.model || "Local agent"}</span>}
            {running && <span className="agent-progress-count">{elapsed}s</span>}
            {!!progress?.totalSteps && <span className="agent-progress-count">{progress.completedSteps || 0}/{progress.totalSteps} steps</span>}
            {!!progress?.actions && <span className="agent-progress-count">{progress.actions} actions</span>}
            <span className="agent-network-state">{networkEnabled && (!task || task.networkAllowed) ? "Network on" : "Offline"}</span>
            <RoleSelectorPopover
              roles={roles}
              primaryRoleId={tabRoleOverrides[activeTab]?.primaryRoleId ?? activeProject?.primaryRoleId ?? "auto"}
              secondaryRoleIds={tabRoleOverrides[activeTab]?.secondaryRoleIds ?? activeProject?.secondaryRoleIds ?? []}
              onPrimaryChange={(roleId) => {
                setTabRoleOverrides((prev) => ({
                  ...prev,
                  [activeTab]: { ...prev[activeTab], primaryRoleId: roleId },
                }));
              }}
              onSecondaryToggle={(roleId) => {
                const current = tabRoleOverrides[activeTab]?.secondaryRoleIds ?? activeProject?.secondaryRoleIds ?? [];
                const next = toggleSecondaryRole(
                  tabRoleOverrides[activeTab]?.primaryRoleId ?? activeProject?.primaryRoleId ?? "auto",
                  current,
                  roleId,
                );
                setTabRoleOverrides((prev) => ({
                  ...prev,
                  [activeTab]: { ...prev[activeTab], secondaryRoleIds: next },
                }));
              }}
              onReset={() => {
                setTabRoleOverrides((prev) => {
                  const next = { ...prev };
                  delete next[activeTab];
                  return next;
                });
              }}
              onOpenSettings={() => { openMacrotab("workspace", "Roles"); }}
            />
            <AutoApprovePopover
              state={{ enabled: permissionSettings.autoApproveEnabled, categories: permissionSettings.autoApproveCategories, autoRecoverLoopGuard: permissionSettings.autoRecoverLoopGuard }}
              onChange={updateAutoApproveState}
              onOpenSettings={() => { openSettingsTab("Permissions"); }}
            />
            {progress && <>
            <button type="button" className="icon-button" title="Open saved task notes" aria-label="Open saved task notes" onClick={async () => {
              try {
                const saved = await invoke<{ goal: string; review: string; lastMessage: string; steps: { title: string; status: string; notes: string }[]; checklist?: { id: number; text: string; status: string; note?: string }[] } | null>("get_agent_task", { tabId: activeTab });
                const checklist = saved?.checklist?.length
                  ? `Checklist:\n${saved.checklist.map((item) => `${item.status === "done" ? "[x]" : item.status === "dropped" ? "[-]" : "[ ]"} ${item.id}. ${item.text}${item.note ? ` (${item.note})` : ""}`).join("\n")}`
                  : "";
                const notes = saved ? [saved.goal, checklist, ...saved.steps.map((step) => `${step.status}: ${step.title}${step.notes ? `\n${step.notes}` : ""}`), saved.review, saved.lastMessage].filter(Boolean).join("\n\n") : "No saved task notes.";
                await askCenteredConfirm({ title: "Task notes", message: notes, confirmLabel: "Close" });
              } catch (error) { showRuntimeToast(String(error)); }
            }}><BookOpen size={16} /></button>
            {running ? (
              <button type="button" className="agent-task-control pause" title={stopPendingAction === "pausing" ? "Pausing…" : "Pause and save progress"} aria-label={stopPendingAction === "pausing" ? "Pausing…" : "Pause and save progress"} disabled={isGenerating || stopPendingAction !== null} onClick={() => {
                // MAC-W2A: Set pending immediately for UI feedback
                setStopPendingAction("pausing");
                
                if (task) void toggleAutonomousPause(task.id);
                else {
                  // Sprint 4C-3: Unbreakable Stop — always call cancel_agent_turn, and if it
                  // returns false or throws, force-reset frontend state so the UI never hangs.
                  invoke<boolean>("cancel_agent_turn", { tabId: activeTab })
                    .then((cancelled) => {
                      setStopPendingAction(null); // Clear pending on success
                      if (!cancelled) {
                        setRustEngineStatus("Agent had no active run; resetting UI.");
                        setIsGenerating(false);
                        setRespondingTab(null);
                        setIrisStatus("idle");
                        setThinkingStep("");
                        activeRustRequestRef.current = null;
                      } else {
                        // MAC-W1B-1: cancel returned true — arm failsafe in case UI gets stuck.
                        armStopFallbackTimer(activeTab);
                      }
                    })
                    .catch((error) => {
                      setStopPendingAction(null); // Clear pending on error too
                      setRustEngineStatus(`Cancel failed (${String(error)}); resetting UI.`);
                      setIsGenerating(false);
                      setRespondingTab(null);
                      setIrisStatus("idle");
                      setThinkingStep("");
                      activeRustRequestRef.current = null;
                    });
                }
              }}><Pause size={18} /> Pause</button>
            ) : resumable ? (
              <>
              <button type="button" className="agent-task-control resume" title="Resume saved task" aria-label="Resume saved task" disabled={isGenerating} onClick={() => {
                if (task) void toggleAutonomousPause(task.id);
                else void sendRustTurn(activeTab, "Continue the saved task from its notes; inspect uncertain state before retrying.", [], tabProjectMap[activeTab] ?? null, networkEnabledRef.current, true);
              }}><Play size={18} /> Resume</button>
              <button type="button" className="icon-button resume-dismiss" title="Dismiss paused-task prompt" aria-label="Dismiss paused-task prompt" onClick={() => {
                setDismissedResumeTabs((prev) => prev.includes(activeTab) ? prev : [...prev, activeTab]);
              }}><X size={14} /></button>
              </>
            ) : null}
            </>}
          </div>
          {showActivity && (() => {
            const durations = workLogDurations(activity);
            const stepCount = activity.length;
            const summaryText = running ? `Reasoning log (last ${stepCount} step${stepCount === 1 ? "" : "s"})` : "Reasoning log";
            return <details className="agent-activity"><summary>{summaryText}</summary><ol>{activity.map((entry, index) => {
              const current = running && index === activity.length - 1;
              const took = current ? `${formatStepDuration(Math.max(0, runtimeNow - entry.ts))}…` : formatStepDuration(durations[index]);
              return <li key={`${entry.ts}_${index}`}>{entry.text}{took && <span className="agent-step-duration" title={current ? "Time on this step so far" : "Time this step took"}>{took}</span>}</li>;
            })}</ol></details>;
          })()}
          </div>;
        })()}
        {hwToast && (
          <div className="runtime-notice" role="status">
            <Activity size={14} aria-hidden="true" />
            <span>{hwToast}</span>
            <button type="button" className="icon-button" title="Dismiss notification" aria-label="Dismiss notification" onClick={() => setHwToast(null)}><X size={14} /></button>
          </div>
        )}
        {activeInlinePermission && (
          <div className="inline-permission-card">
            <div className="inline-permission-title">{activeInlinePermission.title}</div>
            <div className="inline-permission-body">{activeInlinePermission.message}</div>
            <div className="inline-permission-meta">
              <span>Action: {activeInlinePermission.actionKey}</span>
              <span>Risk: {activeInlinePermission.risk}</span>
              <span>Confidence: {activeInlinePermission.confidence}/100</span>
            </div>
            <div className="inline-permission-actions">
              <button className="setup-btn" type="button" onClick={() => resolveInlinePermission(activeInlinePermission.id, false)}>No</button>
              <button className="setup-btn primary" type="button" onClick={() => resolveInlinePermission(activeInlinePermission.id, true)}>Yes</button>
            </div>
          </div>
        )}
        {/* PC-5: Smart prompt suggestions bar above the chat input. */}
        <SuggestedPromptsBar
          visible={currentTab?.type === "chat" && !isGenerating && (suggestedPromptsVisible || (!input.trim() && pendingImages.length === 0))}
          loading={suggestedPromptsLoading}
          items={suggestedPrompts}
          onSelect={handleSuggestedPromptSelect}
          onDismiss={handleSuggestedPromptDismiss}
        />
        <form
          ref={chatFormRef}
          className="chat-input-row"
          onSubmit={isGenerating ? handleStop : sendMessage}
          autoComplete="off"
          onDragOver={(e) => {
            e.preventDefault();
            if (!chatDragActive) setChatDragActive(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setChatDragActive(false);
          }}
          onDrop={(e) => { void handleChatDrop(e); }}
          style={chatDragActive ? { boxShadow: "inset 0 0 0 2px rgba(91, 143, 214, 0.55)" } : undefined}
        >
          {rustEngineStatus && !useRustEngine ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <span style={{ fontSize: 11, color: isLightMode ? "#36506a" : "#9fb2c9" }}>
                {rustEngineStatus}
              </span>
            </div>
          ) : null}

          {(() => {
            if (useRustEngine) return null;
            const runtimeState = activeRuntimeStateForTab(activeTab);
            if (!runtimeState) return null;

            const phaseLabel = formatRuntimePhaseLabel(runtimeState.phase);
            const step = String(runtimeState.currentStep || "").trim();
            const model = String(runtimeState.activeModel || "").trim();
            const iter = Number.isFinite(runtimeState.iterationCount) ? runtimeState.iterationCount : 0;

            return (
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                <span style={{ fontSize: 11, color: isLightMode ? "#4b647c" : "#9fb2c9" }}>
                  Runtime: {phaseLabel}{step ? ` | step: ${step}` : ""}{model ? ` | model: ${model}` : ""}{iter > 0 ? ` | iter: ${iter}` : ""}
                </span>
                <button
                  type="button"
                  className="setup-btn"
                  disabled={runtimeControlBusy || runtimeState.phase === "paused" || runtimeState.phase === "completed" || runtimeState.phase === "failed" || runtimeState.phase === "idle"}
                  onClick={() => { void runRuntimeControl("pause"); }}
                  style={{ padding: "2px 8px", fontSize: 11 }}
                >
                  Pause
                </button>
                <button
                  type="button"
                  className="setup-btn"
                  disabled={runtimeControlBusy || runtimeState.phase !== "paused"}
                  onClick={() => { void runRuntimeControl("resume"); }}
                  style={{ padding: "2px 8px", fontSize: 11 }}
                >
                  Resume
                </button>
                <button
                  type="button"
                  className="setup-btn"
                  disabled={runtimeControlBusy || runtimeState.phase === "idle"}
                  onClick={() => { void runRuntimeControl("reset_idle"); }}
                  style={{ padding: "2px 8px", fontSize: 11 }}
                >
                  Reset
                </button>
              </div>
            );
          })()}

          {!!pendingImages.length && (
            <div className="image-attachment-strip">
              {pendingImages.map((img) => (
                <div key={img.id} className="image-attachment-card">
                  <img src={img.dataUrl} alt={img.name} className="image-attachment-preview" />
                  <div className="image-attachment-meta">{img.name}</div>
                  <button type="button" className="image-attachment-remove" title="Remove attachment" aria-label={`Remove attachment ${img.name}`} onClick={() => removePendingImage(img.id)}>×</button>
                </div>
              ))}

              {currentTab?.type === "chat" && runtimeNotificationPrefs.miniPlayerEnabled && (() => {
                const runtimeState = activeRuntimeStateForTab(activeTab);
                if (!runtimeState) return null;
                if (runtimeState.phase === "idle") return null;
                return (
                  <div className="runtime-mini-player">
                    <div className="runtime-mini-header">
                      <strong>Runtime</strong>
                      <span>{formatRuntimePhaseLabel(runtimeState.phase)}</span>
                    </div>
                    <div className="runtime-mini-body">
                      <div>Step: {runtimeState.currentStep || "(none)"}</div>
                      <div>Model: {runtimeState.activeModel || "(none)"}</div>
                      <div>Iter: {runtimeState.iterationCount}</div>
                    </div>
                    <div className="runtime-mini-actions">
                      <button
                        type="button"
                        className="setup-btn"
                        disabled={runtimeControlBusy || runtimeState.phase === "paused" || runtimeState.phase === "completed" || runtimeState.phase === "failed"}
                        onClick={() => { void runRuntimeControl("pause"); }}
                      >
                        Pause
                      </button>
                      <button
                        type="button"
                        className="setup-btn"
                        disabled={runtimeControlBusy || runtimeState.phase !== "paused"}
                        onClick={() => { void runRuntimeControl("resume"); }}
                      >
                        Resume
                      </button>
                      <button
                        type="button"
                        className="setup-btn"
                        disabled={runtimeControlBusy}
                        onClick={() => { void runRuntimeControl("reset_idle"); }}
                      >
                        Reset
                      </button>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}
          <textarea
            className="chat-input"
            value={input}
            onChange={(e) => {
              promptHistoryIndexRef.current = -1;
              promptHistoryDraftRef.current = "";
              setInput(e.target.value);
            }}
            placeholder={pendingImages.length ? "Add a prompt, or send to let Iris inspect the image..." : "Type your message..."}
            autoFocus
            disabled={menuLocked}
            rows={1}
            style={{ resize: "none" }}
            ref={inputRef}
            onInput={autoResize}
            onPaste={(e) => { void handleChatPaste(e); }}
            onKeyDown={(e) => {
              const target = e.currentTarget;
              const caretStart = target.selectionStart ?? 0;
              const caretEnd = target.selectionEnd ?? caretStart;

              // MAC-2: Use shouldRecallHistoryOnArrow helper for natural multi-line navigation
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                if (!e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
                  const historyActive = promptHistoryIndexRef.current >= 0;
                  const shouldRecall = shouldRecallHistoryOnArrow({
                    key: e.key,
                    value: target.value,
                    selectionStart: caretStart,
                    selectionEnd: caretEnd,
                    historyActive
                  });

                  if (shouldRecall) {
                    e.preventDefault();
                    recallPromptHistory(e.key === "ArrowUp" ? "older" : "newer");
                    return;
                  }
                }
              }

              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (menuLocked) return;
                if (!isGenerating && (input.trim() || pendingImages.length)) sendMessage(e);
              }
            }}
          />
          {(desktopDictation || sttSupported) && (
            <button
              type="button"
              className={`mic-btn${micListening ? " listening" : ""}`}
              aria-label={micListening ? "Listening — click to stop" : "Start voice input"}
              title={micListening ? "Listening — click to stop, or just pause and Iris stops automatically" : voiceStage ? "Transcribing your speech…" : "Speak your message"}
              disabled={menuLocked || !!voiceStage || (respondingTab !== null && respondingTab !== activeTab && !isGenerating)}
              onClick={toggleVoiceInput}
            >
              {micListening ? (
                <span className="mic-listening-dots" aria-hidden="true"><span /><span /><span /></span>
              ) : (
                <Mic size={18} />
              )}
            </button>
          )}
          {(micListening || voiceStage) && (
            <span className="listening-pill" role="status" aria-live="polite">
              {micListening ? "Listening…" : speechSetupPercent !== null ? `Setting up voice (one-time download) ${speechSetupPercent}%` : "Transcribing…"}
            </span>
          )}
          {isSpeaking && (
            <button
              type="button"
              className="mic-btn speaking"
              aria-label="Stop speaking"
              title="Stop speaking"
              onClick={stopSpeaking}
            >
              <VolumeX size={18} />
            </button>
          )}
          <button
            className="send-btn"
            type="submit"
            aria-label={isGenerating ? (stopPendingAction === "stopping" ? "Stopping…" : "Stop agent") : "Send message"}
            title={isGenerating ? (stopPendingAction === "stopping" ? "Stopping…" : "Stop agent") : "Send message"}
            disabled={
              menuLocked ||
              stopPendingAction !== null ||
              (respondingTab !== null && respondingTab !== activeTab && !isGenerating)
            }
          >
            {isGenerating ? <Square size={17} fill="currentColor" /> : <ArrowUp size={21} />}
          </button>
        </form>
        </>
      )}
    </div>
    </>
  );
}

// MAC-W3A: Background polling for peer device heartbeats while Devices panel is open.
export function usePeerHeartbeatPolling(
  currentTab: Tab | null,
  workspaceTab: WorkspaceChildTab,
  chatDevicesPanelOpen: boolean,
  setPeerCards: React.Dispatch<React.SetStateAction<Record<string, PeerHeartbeatCard>>>
) {
  const peerPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    const devicesTabOpen = currentTab?.type === "workspace" && workspaceTab === "Devices";
    const shouldPoll = devicesTabOpen || (currentTab?.type === "chat" && chatDevicesPanelOpen);

    if (!shouldPoll) {
      // Stop polling when panels close.
      if (peerPollTimerRef.current) {
        clearInterval(peerPollTimerRef.current);
        peerPollTimerRef.current = null;
      }
      return;
    }

    async function pollPeers() {
      try {
        const raw = await invoke<unknown>("probe_all_paired_devices");
        const entries: Array<[string, Record<string, any>]> =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? Object.entries(raw as Record<string, Record<string, any>>)
            : Array.isArray(raw)
              ? raw
                  .map((p: any) => [String(p?.deviceId ?? p?.device_id ?? ""), p] as [string, Record<string, any>])
                  .filter(([id]) => Boolean(id))
              : [];
        if (entries.length > 0) {
          setPeerCards((prev) => {
            const next = { ...prev };
            for (const [deviceId, p] of entries) {
              if (!deviceId || !p || typeof p !== "object") continue;
              const stateRaw = String(p.state ?? "idle").toLowerCase();
              const cardState: PeerHeartbeatCard["state"] =
                stateRaw === "busy" || stateRaw === "working"
                  ? stateRaw
                  : stateRaw === "thinking" || stateRaw === "running_tool" || stateRaw === "typing"
                    ? "working"
                    : "idle";
              next[deviceId] = {
                deviceId,
                displayName: String(p.displayName ?? p.display_name ?? prev[deviceId]?.displayName ?? ""),
                online: p.online === true,
                state: cardState,
                busyWithLocalUser: Boolean(p.busyWithLocalUser ?? p.busy_with_local_user ?? false),
                activeModel: p.activeModel ?? p.active_model ?? undefined,
                activeRoles: Array.isArray(p.activeRoles ?? p.active_roles) ? (p.activeRoles ?? p.active_roles) : []
              };
            }
            return next;
          });
        }
      } catch {
        // Silent fallback if backend command isn't merged yet.
      }
    }

    // Poll immediately, then every 15 seconds.
    void pollPeers();
    peerPollTimerRef.current = setInterval(() => void pollPeers(), 15000);

    return () => {
      if (peerPollTimerRef.current) {
        clearInterval(peerPollTimerRef.current);
        peerPollTimerRef.current = null;
      }
    };
  }, [currentTab?.type, workspaceTab, chatDevicesPanelOpen]);
}

export default App;
