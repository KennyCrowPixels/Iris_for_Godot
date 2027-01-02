// Step 1.2: top-level navigation mapping + code-block copy helpers.
// Extracted from App.tsx so the pure logic is unit-testable in plain Node
// (see tests/frontend.test.mjs). App.tsx must import these instead of
// re-declaring them.
//
// Step 1.2 patch: Settings, Workspace, and Runtimes are three completely
// separate top-level macrotabs (not a nested pill switcher). Each macrotab
// owns its own child-tab state so switching tabs never leaks content.

export const SETTINGS_CHILD_TABS = ["General", "Identity", "Memory", "LLMs", "Permissions", "Network"] as const;
export const WORKSPACE_CHILD_TABS = ["Projects", "Repos", "Bridges", "Devices", "Roles"] as const;
export type SettingsChildTab = (typeof SETTINGS_CHILD_TABS)[number];
export type WorkspaceChildTab = (typeof WORKSPACE_CHILD_TABS)[number];

// Top-level macrotab types. "runtimes" has NO child tabs — it renders its
// dedicated panel directly.
export type MacrotabType = "settings" | "workspace" | "runtimes";

// Per-macrotab child-tab keys (used for independent sub-tab state).
export type SettingsChildKey = SettingsChildTab;
export type WorkspaceChildKey = WorkspaceChildTab;

// Maps a child-tab key to the macrotab type that owns it.
export function macrotabForChildTab(key: SettingsChildTab | WorkspaceChildTab): MacrotabType {
  return (WORKSPACE_CHILD_TABS as readonly string[]).includes(key) ? "workspace" : "settings";
}

// Default sub-tab each macrotab opens on when focused without a deep-link.
export const MACROTAB_DEFAULT_SUBTAB: Record<MacrotabType, SettingsChildTab | WorkspaceChildTab | null> = {
  settings: "General",
  workspace: "Projects",
  runtimes: null,
};

// Sanitizes a deep-linked child key: returns the key when it belongs to the
// given macrotab, otherwise the macrotab's default sub-tab.
export function sanitizeChildTabForMacrotab(
  macrotab: MacrotabType,
  key: SettingsChildTab | WorkspaceChildTab | null | undefined,
): SettingsChildTab | WorkspaceChildTab | null {
  if (macrotab === "runtimes") return null;
  if (key && macrotabForChildTab(key) === macrotab) return key;
  return MACROTAB_DEFAULT_SUBTAB[macrotab];
}

// Newest-first project prepending: the freshly created project goes to index 0
// so its card is visible without scrolling. Never mutates the input store;
// generic over the full store shape (RepoProjectStore) so sibling fields survive.
export function prependProject<T extends { id: string }, S extends { projects: T[] }>(store: S, project: T): S {
  return { ...store, projects: [project, ...store.projects] };
}

// Extracts the raw text of a fenced code block from a markdown renderer element
// tree. The language label (if any) lives on the className of the inner <code>
// element ("language-rust" etc.) and is NEVER part of the copied text; textContent
// of the code element is the exact raw source.
export function extractCodeBlockText(node: { className?: unknown; children?: unknown } | null | undefined): { language: string; text: string } {
  let language = "";
  let text = "";
  const visit = (value: unknown): void => {
    if (value == null || text) return;
    if (typeof value === "string") { text = value; return; }
    if (Array.isArray(value)) { for (const child of value) visit(child); return; }
    if (typeof value === "object") {
      const element = value as { className?: unknown; children?: unknown; props?: { className?: unknown; children?: unknown } };
      const className = element.className ?? element.props?.className;
      if (typeof className === "string") {
        const match = className.match(/language-([\w+-]+)/);
        if (match) language = match[1];
      }
      visit(element.children ?? element.props?.children);
    }
  };
  visit(node);
  return { language, text };
}

// Copies the exact raw code text to the clipboard and flips the button label to
// "Copied!" for ~1.5s. Resolves false when the clipboard is unavailable.
export async function copyCodeBlockToClipboard(
  text: string,
  markCopied: () => void,
  reset: () => void,
  delayMs = 1500,
): Promise<boolean> {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    return false;
  }
  markCopied();
  setTimeout(reset, delayMs);
  return true;
}