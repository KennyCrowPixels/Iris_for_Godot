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