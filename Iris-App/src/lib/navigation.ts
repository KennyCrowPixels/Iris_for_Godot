// Step 1.2: top-level navigation mapping + code-block copy helpers.
// Extracted from App.tsx so the pure logic is unit-testable in plain Node
// (see tests/frontend.test.mjs). App.tsx must import these instead of
// re-declaring them.

export const SETTINGS_CHILD_TABS = ["General", "Identity", "Memory", "LLMs", "Permissions", "Network"] as const;
export const WORKSPACE_CHILD_TABS = ["Projects", "Repos", "Bridges", "Devices"] as const;
export type SettingsChildTab = (typeof SETTINGS_CHILD_TABS)[number];
export type WorkspaceChildTab = (typeof WORKSPACE_CHILD_TABS)[number];
export type SettingsTabKey = SettingsChildTab | WorkspaceChildTab | "Runtimes";
export type SettingsGroup = "settings" | "workspace" | "runtimes";

// Maps a settings-tab key to the top-level group that owns it.
export function settingsGroupForTab(key: SettingsTabKey): SettingsGroup {
  if ((WORKSPACE_CHILD_TABS as readonly string[]).includes(key)) return "workspace";
  if (key === "Runtimes") return "runtimes";
  return "settings";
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