import { useEffect, useRef, useState } from "react";

/** Role definition matching the backend contract (camelCase JSON). */
export type RoleDefinition = {
  id: string;
  name: string;
  badge: string;
  isBuiltin: boolean;
  systemPrompt: string;
  /** "standard" | "read_only" | "full_build" */
  toolPolicy: string;
  handoffContract: string;
  optionalModelOverride?: string | null;
};

/** Format the pill label for the role selector. */
export function formatRolePillLabel(roles: RoleDefinition[], primaryId: string, secondaryIds: string[]): string {
  if (primaryId === "auto" && secondaryIds.length === 0) return "Auto";
  
  const primary = roles.find(r => r.id === primaryId);
  const primaryName = primary?.name || primaryId;
  
  if (secondaryIds.length === 0) return primaryName;
  
  // Count unique secondaries (excluding duplicates of primary or "auto")
  const uniqueSecondaries = new Set(
    secondaryIds.filter(id => id !== primaryId && id !== "auto")
  );
  
  if (uniqueSecondaries.size === 0) return primaryName;
  
  return `${primaryName} +${uniqueSecondaries.size}`;
}

/** Toggle a secondary role, ensuring it's not the primary or "auto". */
export function toggleSecondaryRole(primaryId: string, secondaryIds: string[], targetId: string): string[] {
  if (targetId === primaryId || targetId === "auto") return secondaryIds;
  
  const set = new Set(secondaryIds);
  if (set.has(targetId)) {
    set.delete(targetId);
  } else {
    set.add(targetId);
  }
  return Array.from(set);
}

/** Validate a custom role draft before saving. */
export function validateCustomRoleDraft(draft: Partial<RoleDefinition>, existingRoles: RoleDefinition[]): string | null {
  if (!draft.id || draft.id.trim() === "") {
    return "Role ID is required.";
  }
  
  if (!draft.name || draft.name.trim() === "") {
    return "Role name is required.";
  }
  
  if (!draft.systemPrompt || draft.systemPrompt.trim() === "") {
    return "System prompt is required.";
  }
  
  // Prevent overwriting built-in roles
  const existing = existingRoles.find(r => r.id === draft.id);
  if (existing?.isBuiltin) {
    return "Cannot overwrite built-in role.";
  }
  
  return null;
}

type RoleSelectorPopoverProps = {
  roles: RoleDefinition[];
  primaryRoleId: string;
  secondaryRoleIds: string[];
  onPrimaryChange: (roleId: string) => void;
  onSecondaryToggle: (roleId: string) => void;
  onReset: () => void;
  onOpenSettings: () => void;
};

/**
 * Compact chat-footer role selector popover. A pill trigger next to AutoApprovePopover
 * opens an upward popover with primary role selector and secondary lenses multi-select.
 */
export function RoleSelectorPopover({
  roles,
  primaryRoleId,
  secondaryRoleIds,
  onPrimaryChange,
  onSecondaryToggle,
  onReset,
  onOpenSettings,
}: RoleSelectorPopoverProps) {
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

  const label = formatRolePillLabel(roles, primaryRoleId, secondaryRoleIds);
  const isOverridden = primaryRoleId !== "auto" || secondaryRoleIds.length > 0;

  return (
    <div className="role-selector-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`role-selector-pill${isOverridden ? " on" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Select role and secondary lenses"
        onClick={() => setOpen((prev) => !prev)}
      >
        {label}
      </button>
      {open && (
        <div className="role-selector-popover" role="dialog" aria-label="Role selector">
          <div className="role-selector-head">
            <span>Role Selection</span>
            <button
              type="button"
              className="role-selector-gear"
              aria-label="Open Settings roles"
              title="Open Settings roles"
              onClick={() => { setOpen(false); onOpenSettings(); }}
            >
              ⚙
            </button>
          </div>
          
          <div className="role-selector-section">
            <label className="role-selector-label">Primary Role</label>
            <select
              className="role-selector-select"
              value={primaryRoleId}
              onChange={(e) => onPrimaryChange(e.target.value)}
            >
              <option value="auto">Auto (no specialization)</option>
              {roles.map(role => (
                <option key={role.id} value={role.id}>
                  {role.name} ({role.toolPolicy})
                </option>
              ))}
            </select>
          </div>

          <div className="role-selector-section">
            <label className="role-selector-label">Secondary Lenses</label>
            <div className="role-selector-chips">
              {roles.filter(r => r.id !== primaryRoleId && r.id !== "auto").map(role => (
                <button
                  key={role.id}
                  type="button"
                  className={`role-selector-chip${secondaryRoleIds.includes(role.id) ? " active" : ""}`}
                  onClick={() => onSecondaryToggle(role.id)}
                >
                  {role.name}
                </button>
              ))}
            </div>
          </div>

          <div className="role-selector-foot">
            {isOverridden && (
              <button type="button" className="mini-btn" onClick={onReset}>
                Reset to Project Default
              </button>
            )}
            <button type="button" className="mini-btn" onClick={() => { setOpen(false); onOpenSettings(); }}>
              Manage Roles
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default RoleSelectorPopover;