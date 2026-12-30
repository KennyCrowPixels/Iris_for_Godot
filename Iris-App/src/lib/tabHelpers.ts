// MAC-2: Pure helpers for tab_id allocation and chat history navigation

/**
 * Allocate the next monotonic tab ID, never reusing closed IDs.
 * @param existingIds - Current live tab IDs in the workspace
 * @param persistedHighWater - High-water mark from localStorage (iris_next_tab_id_hwm)
 * @returns Next safe tab ID that is always greater than all previously allocated IDs
 */
export function allocateNextTabId(existingIds: number[], persistedHighWater: number): number {
  return Math.max(0, persistedHighWater, ...existingIds) + 1;
}

/**
 * Determine whether ArrowUp/ArrowDown should recall chat history vs. move the caret normally.
 * @param args - Key press context (key, value, selectionStart, selectionEnd, historyActive)
 * @returns true if history recall should happen, false for normal text navigation
 */
export function shouldRecallHistoryOnArrow(args: {
  key: "ArrowUp" | "ArrowDown";
  value: string;
  selectionStart: number;
  selectionEnd: number;
  historyActive: boolean;
}): boolean {
  // Never intercept when text is selected (user wants normal selection behavior)
  if (args.selectionStart !== args.selectionEnd) return false;

  if (args.key === "ArrowUp") {
    // Recall history ONLY when:
    // - Input is empty, OR
    // - Cursor is at index 0 (start of input), OR
    // - History is already active AND cursor hasn't crossed a newline yet
    return (
      args.value.length === 0 ||
      args.selectionStart === 0 ||
      (args.historyActive && !args.value.slice(0, args.selectionStart).includes("\n"))
    );
  }

  if (args.key === "ArrowDown") {
    // Recall history ONLY when history is active AND cursor hasn't crossed a newline
    return args.historyActive && !args.value.slice(args.selectionStart).includes("\n");
  }

  return false;
}

// ---- MAC-6: Duplicate Tab helpers & carry-over prefs ----

/** Which parts of the source chat tab a duplicated tab should carry over. */
export type DuplicateTabCarryOver = {
  project: boolean;
  overrides: boolean;
  summary: boolean;
  taskNotes: boolean;
  messages: boolean;
};

/** Project linkage is ON by default; everything else starts OFF. */
export const DEFAULT_DUPLICATE_TAB_CARRY_OVER: DuplicateTabCarryOver = {
  project: true,
  overrides: false,
  summary: false,
  taskNotes: false,
  messages: false,
};

/**
 * MAC-6: Detect the Duplicate Tab shortcut (Cmd/Ctrl + Option/Alt + T).
 * Checking `code === "KeyT"` handles macOS Option+T emitting "†" instead of "t".
 */
export function isDuplicateTabShortcut(e: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; key?: string; code?: string }): boolean {
  return !!(e && (e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey && (e.code === "KeyT" || String(e.key || "").toLowerCase() === "t"));
}

/**
 * MAC-6: Build the payload for a duplicated tab, including ONLY the opted-in
 * fields. Never copies live step counters, raw Evidence traces, or loop-guard
 * state — those stay per-tab and are intentionally excluded.
 */
export function buildDuplicatedTabPayload(args: {
  sourceMessages?: any[];
  sourceProjectId?: string | null;
  sourceRoleOverride?: any;
  sourceNetworkAllowed?: boolean;
  sourceSummary?: string;
  sourceTaskNotes?: string;
  carryOver: DuplicateTabCarryOver;
}): Record<string, unknown> {
  const { carryOver } = args || ({} as any);
  const payload: Record<string, unknown> = {};
  if (carryOver?.project && args.sourceProjectId) payload.projectId = args.sourceProjectId;
  if (carryOver?.overrides) {
    if (args.sourceRoleOverride) payload.roleOverride = args.sourceRoleOverride;
    if (typeof args.sourceNetworkAllowed === "boolean") payload.networkAllowed = args.sourceNetworkAllowed;
  }
  if (carryOver?.summary && args.sourceSummary) payload.summary = args.sourceSummary;
  if (carryOver?.taskNotes && args.sourceTaskNotes) payload.taskNotes = args.sourceTaskNotes;
  if (carryOver?.messages && Array.isArray(args.sourceMessages)) payload.messages = args.sourceMessages;
  return payload;
}