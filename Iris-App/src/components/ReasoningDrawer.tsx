import { useState } from "react";
import { Check, Copy } from "lucide-react";

export type ReasoningWorkLogEntry = {
  ts: number;
  text: string;
  durationMs?: number;
};

export type ReasoningActionTraceEntry = {
  id: string;
  ts: number;
  action: string;
  reason: string;
  argsSummary: string;
  outcome: string;
};

export type ReasoningLog = {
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
  workLog: ReasoningWorkLogEntry[];
  actionTrace: ReasoningActionTraceEntry[];
};

function formatDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function formatStepDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 100) return "<0.1s";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return formatDuration(ms);
}

function workLogDurations(entries: ReasoningWorkLogEntry[]): Array<number | undefined> {
  return entries.map((entry, index) => {
    if (typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)) return entry.durationMs;
    const next = entries[index + 1];
    return next && Number.isFinite(next.ts) && Number.isFinite(entry.ts) ? Math.max(0, next.ts - entry.ts) : undefined;
  });
}

function formatWorkLogLines(entries: ReasoningWorkLogEntry[] | undefined): string {
  if (!entries?.length) return "(empty)";
  const durations = workLogDurations(entries);
  return entries
    .map((entry, index) => `${new Date(entry.ts).toLocaleTimeString()} | ${formatStepDuration(durations[index]).padStart(6)} | ${entry.text}`)
    .join("\n");
}

function formatActionTrace(entries: ReasoningActionTraceEntry[] | undefined): string {
  if (!entries?.length) return "(empty)";
  return entries
    .map((entry) => `${new Date(entry.ts * 1000).toLocaleTimeString()} | ${entry.action} | ${entry.reason} | ${entry.outcome}`)
    .join("\n");
}

export function buildReasoningClipboardText(log: ReasoningLog, title?: string, timestamp?: string): string {
  return [
    title ? `${title}${timestamp ? ` — ${timestamp}` : ""}` : "Reasoning log",
    `Planner: ${log.plannerPath || "(n/a)"} | ${log.plannerIntent || "(n/a)"} | ${log.plannerStrategy || "(n/a)"}`,
    `Route: ${log.routeSummary || "(n/a)"}`,
    `Runtime: ${log.runtimePhase || "idle"}${log.responseModel ? ` | ${log.responseModel}` : ""}${formatDuration(log.elapsedMs) ? ` | answered in ${formatDuration(log.elapsedMs)}` : ""}`,
    "",
    "Reasoning summaries (time | step duration | step):",
    formatWorkLogLines(log.workLog),
    "",
    "Action trace:",
    formatActionTrace(log.actionTrace),
    "",
    "Prompt snapshot:",
    log.prompt || "(empty)",
  ].join("\n");
}

type ReasoningDrawerProps = {
  log: ReasoningLog;
  title?: string;
  timestamp?: string;
};

export function ReasoningDrawer({ log, title = "Reasoning", timestamp }: ReasoningDrawerProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const stepCount = log.workLog?.length ?? 0;
  const durationLabel = formatDuration(log.elapsedMs);
  const summaryParts = [
    `${stepCount} step${stepCount === 1 ? "" : "s"}`,
    durationLabel ? durationLabel : null,
  ].filter(Boolean);
  const summary = summaryParts.length ? ` · ${summaryParts.join(" · ")}` : "";

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(buildReasoningClipboardText(log, title, timestamp));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable — fail silently, matching existing behavior.
    }
  }

  return (
    <div className="reasoning-drawer">
      <button
        type="button"
        className="reasoning-drawer-toggle"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        title={open ? "Collapse reasoning log" : "Expand reasoning log"}
      >
        <span className="reasoning-drawer-caret">{open ? "▾" : "▸"}</span>
        <span className="reasoning-drawer-label">{title}{summary}</span>
      </button>
      {open && (
        <div className="reasoning-drawer-panel">
          <div className="reasoning-drawer-header">
            <span className="reasoning-drawer-header-title">
              {title}{timestamp ? ` — ${timestamp}` : ""}
            </span>
            <button
              type="button"
              className="reasoning-drawer-copy"
              onClick={handleCopy}
              title="Copy this reasoning log to the clipboard"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <div className="reasoning-drawer-body">
            <div><strong>Planner:</strong> {log.plannerPath || "(n/a)"} | {log.plannerIntent || "(n/a)"} | {log.plannerStrategy || "(n/a)"}</div>
            <div><strong>Route:</strong> {log.routeSummary || "(n/a)"}</div>
            <div><strong>Profile:</strong> {log.selectedProfile || "(n/a)"}{log.profileReason ? ` | ${log.profileReason}` : ""}</div>
            <div><strong>Runtime:</strong> {log.runtimePhase || "idle"}{log.responseModel ? ` | ${log.responseModel}` : ""}{formatDuration(log.elapsedMs) ? ` | answered in ${formatDuration(log.elapsedMs)}` : ""}</div>
            <div><strong>Phase hints:</strong> {log.plannerPhase || "(n/a)"}{log.plannerResumeHint ? ` | ${log.plannerResumeHint}` : ""}{log.checkpointCount ? ` | checkpoints: ${log.checkpointCount}` : ""}</div>
            <div>
              <strong>Reasoning summaries</strong> <span className="reasoning-drawer-muted">(time | step duration | step)</span>
              <pre className="reasoning-drawer-pre">{formatWorkLogLines(log.workLog)}</pre>
            </div>
            <div>
              <strong>Action trace</strong>
              <pre className="reasoning-drawer-pre">{formatActionTrace(log.actionTrace)}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}