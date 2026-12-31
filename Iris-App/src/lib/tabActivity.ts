/**
 * MAC-UX-EMISSION-LOG: Pure state helpers for per-tab emission lifecycle.
 * Emission states: "idle" | "running" | "complete"
 */

export type TabEmissionState = "idle" | "running" | "complete";

/**
 * Start or continue a tab's emission when generation begins.
 * Transitions to "running" regardless of prior state.
 */
export function startTabEmission(current: TabEmissionState): TabEmissionState {
  return "running";
}

/**
 * Mark a tab's emission as complete after generation finishes.
 * Transitions from "running" to "complete".
 */
export function completeTabEmission(current: TabEmissionState): TabEmissionState {
  return current === "running" ? "complete" : current;
}

/**
 * Clear completed emission on user interaction (pointerdown or non-modifier keydown).
 * Only clears if state is "complete"; ignores idle/running states.
 */
export function clearTabEmission(current: TabEmissionState): TabEmissionState {
  return current === "complete" ? "idle" : current;
}

/**
 * Check if a keyboard event should trigger emission clearing.
 * Ignores modifier-only key presses (Shift, Control, Alt, Meta).
 */
export function isNonModifierKey(key: string): boolean {
  const modifiers = ["Shift", "Control", "Alt", "Meta"];
  return !modifiers.includes(key);
}

/**
 * Compute the emission state for a specific tab given global generation state.
 * Returns "running" if this tab is actively generating, otherwise preserves existing state.
 */
export function computeTabEmission(
  tabId: number,
  respondingTab: number | null,
  currentStates: Record<number, TabEmissionState>
): TabEmissionState {
  const currentState = currentStates[tabId] || "idle";
  
  if (respondingTab === tabId) {
    return startTabEmission(currentState);
  }
  
  // If this tab was running but is no longer responding, mark complete
  if (currentState === "running" && respondingTab !== tabId) {
    return completeTabEmission(currentState);
  }
  
  return currentState;
}

/**
 * Compute the CSS emission value for a tab's underline.
 * Returns 0 for idle, pulsing animation class name for running, or 1 for complete.
 */
export function getTabEmissionCSS(state: TabEmissionState): number {
  switch (state) {
    case "idle": return 0;
    case "complete": return 1;
    case "running": return -1; // Special marker for pulse animation
  }
}

/**
 * Get the emission class name suffix for styling.
 */
export function getTabEmissionClassName(state: TabEmissionState): string {
  switch (state) {
    case "idle": return "";
    case "complete": return "--emission-complete";
    case "running": return "--emission-pulse";
  }
}