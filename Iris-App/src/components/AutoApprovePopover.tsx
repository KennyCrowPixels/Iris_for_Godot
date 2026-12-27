import { useEffect, useRef, useState } from "react";
import { Settings } from "lucide-react";

/** Permission categories mirrored by the chat-footer Auto-Approve popover. */
export type AutoApproveCategory = "read" | "write" | "mcp" | "execute" | "subtasks" | "network";

export type AutoApproveState = {
  /** Master Autopilot toggle (permission mode "testing"). */
  enabled: boolean;
  /** Per-category auto-approve toggles. */
  categories: Record<AutoApproveCategory, boolean>;
  /** Step 4.2c-7: automatically recover from loop guards up to 3 times per turn. */
  autoRecoverLoopGuard?: boolean;
};

export const AUTO_APPROVE_CATEGORIES: { key: AutoApproveCategory; label: string }[] = [
  { key: "read", label: "Read" },
  { key: "write", label: "Write" },
  { key: "mcp", label: "MCP / Bridges" },
  { key: "execute", label: "Execute" },
  { key: "subtasks", label: "Subtasks" },
  { key: "network", label: "Network" },
];

export const DEFAULT_AUTO_APPROVE_STATE: AutoApproveState = {
  enabled: false,
  categories: { read: true, write: false, mcp: false, execute: false, subtasks: false, network: false },
  autoRecoverLoopGuard: false,
};

/** Number of individually granted categories (used for the "Auto-approve (N)" pill label). */
export function autoApproveGrantedCount(state: AutoApproveState): number {
  return AUTO_APPROVE_CATEGORIES.filter((category) => state.categories[category.key]).length;
}

/**
 * Sprint 4C-UI: single source of truth for which permission mode button is active.
 * - "autopilot" is active ONLY when the master autoApproveEnabled flag is true.
 * - "balanced" is active when Autopilot is off and the mode is not "always_ask".
 * - "always_ask" is active when Autopilot is off and the mode is "always_ask".
 */
export function permissionModeIsActive(
  settings: { mode: string; autoApproveEnabled: boolean },
  button: "balanced" | "always_ask" | "autopilot",
): boolean {
  if (button === "autopilot") return settings.autoApproveEnabled === true;
  if (settings.autoApproveEnabled) return false;
  if (button === "always_ask") return settings.mode === "always_ask";
  return settings.mode !== "always_ask";
}

type AutoApprovePopoverProps = {
  state: AutoApproveState;
  /** Called with the full next state whenever a toggle changes; the parent persists it. */
  onChange: (next: AutoApproveState) => void;
  /** Gear shortcut: jump straight to the Settings permissions section. */
  onOpenSettings: () => void;
};

/**
 * Compact chat-footer permissions popover. A pill trigger next to the model name
 * opens an upward 2-column permission grid with a gear shortcut to Settings and a
 * bottom bar with All / None quick buttons plus the master Enabled (Autopilot) toggle.
 * State is owned by the parent so it stays in sync with Settings and Rust flags.
 */
export function AutoApprovePopover({ state, onChange, onOpenSettings }: AutoApprovePopoverProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const granted = autoApproveGrantedCount(state);
  const allOn = granted === AUTO_APPROVE_CATEGORIES.length;

  const setCategory = (key: AutoApproveCategory, value: boolean) => {
    onChange({ ...state, categories: { ...state.categories, [key]: value } });
  };

  const setAll = (value: boolean) => {
    const categories = { ...state.categories };
    for (const category of AUTO_APPROVE_CATEGORIES) categories[category.key] = value;
    onChange({ ...state, categories });
  };

  const label = state.enabled
    ? "✓ Autopilot"
    : granted > 0
      ? `Auto-approve (${granted})`
      : "Auto-approve";

  return (
    <div className="auto-approve-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`auto-approve-pill${state.enabled ? " on" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Auto-approve permissions (Autopilot)"
        onClick={() => setOpen((prev) => !prev)}
      >
        {state.enabled ? "✓" : "⚙"} {label}
      </button>
      {open && (
        <div className="auto-approve-popover" role="dialog" aria-label="Auto-approve permissions">
          <div className="auto-approve-head">
            <span>Auto-Approve Permissions</span>
            <button
              type="button"
              className="auto-approve-gear"
              aria-label="Open Settings permissions"
              title="Open Settings permissions"
              onClick={() => { setOpen(false); onOpenSettings(); }}
            >
              <Settings size={13} />
            </button>
          </div>
          <div className="auto-approve-grid">
            {AUTO_APPROVE_CATEGORIES.map((category) => (
              <label
                key={category.key}
                className={!state.enabled && category.key !== "read" ? "disabled" : undefined}
                title={state.enabled ? category.label : "Enable Autopilot to grant categories"}
              >
                <input
                  type="checkbox"
                  checked={state.enabled || (category.key === "read" && state.categories.read)}
                  disabled={!state.enabled && category.key !== "read"}
                  onChange={(event) => setCategory(category.key, event.target.checked)}
                />
                {category.label}
              </label>
            ))}
          </div>
          <div className="auto-approve-foot">
            <button type="button" className="mini-btn" disabled={allOn} onClick={() => setAll(true)}>All</button>
            <button type="button" className="mini-btn" disabled={granted === 0} onClick={() => setAll(false)}>None</button>
            <label className="auto-approve-master" title="Master Autopilot toggle">
              <input
                type="checkbox"
                checked={state.enabled}
                onChange={(event) => {
                  const enabled = event.target.checked;
                  onChange({ ...state, enabled });
                }}
              />
              Enabled (Autopilot)
            </label>
            <label className="auto-approve-recover" title="Auto-recover from loop guards (max 3 pivots/turn): OFF pauses for Resume; ON resets the stuck streak, injects a pivot note, and continues autonomously up to 3 times per turn.">
              <input
                type="checkbox"
                checked={!!state.autoRecoverLoopGuard}
                onChange={(event) => {
                  onChange({ ...state, autoRecoverLoopGuard: event.target.checked });
                }}
              />
              Auto-recover loop guards
            </label>
          </div>
        </div>
      )}
    </div>
  );
}

export default AutoApprovePopover;