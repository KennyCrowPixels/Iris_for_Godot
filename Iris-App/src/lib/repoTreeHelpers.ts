/**
 * MAC-5: Pure helpers for the Workspace Repos/Projects file trees.
 *
 * - `toggleEntryWithDescendants` implements cascading folder checkbox toggles:
 *   toggling a directory selects/clears every nested child folder and file
 *   underneath it (deduplicated, order preserved) without touching siblings.
 * - `sanitizeRepoAssistantUrls` rewrites pasted Markdown links and angle-bracket
 *   wrapped URLs into clean bare URLs so `git clone` receives valid input.
 */

export type RepoTreeEntry = {
  id: string;
  path: string;
  isDir?: boolean;
  kind?: string;
};

function normalizeTreePath(raw: string): string {
  const replaced = String(raw || "").replace(/\\/g, "/");
  return replaced.replace(/\/+$/, "");
}

function isDirectoryEntry(entry: RepoTreeEntry): boolean {
  if (entry.isDir === true) return true;
  const kind = String(entry.kind || "").toLowerCase();
  return kind === "dir" || kind === "directory";
}

export function toggleEntryWithDescendants(args: {
  entries: Array<{ id: string; path: string; isDir?: boolean; kind?: string }>;
  selectedIds: string[];
  targetId: string;
}): string[] {
  const { entries, selectedIds, targetId } = args;
  const target = entries.find((e) => e.id === targetId);
  if (!target) return [...selectedIds];

  const selectedSet = new Set(selectedIds);

  if (!isDirectoryEntry(target)) {
    // Files toggle only themselves.
    if (selectedSet.has(targetId)) {
      selectedSet.delete(targetId);
    } else {
      selectedSet.add(targetId);
    }
    return Array.from(selectedSet);
  }

  const targetPath = normalizeTreePath(target.path);
  const prefix = `${targetPath}/`;

  const affected: string[] = [];
  const seen = new Set<string>();
  // The target itself is always part of the cascade, even if its id/path
  // does not appear in the entries list.
  if (!seen.has(target.id)) {
    seen.add(target.id);
    affected.push(target.id);
  }
  for (const entry of entries) {
    if (entry.id === target.id) continue;
    const p = normalizeTreePath(entry.path);
    if (p.startsWith(prefix)) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        affected.push(entry.id);
      }
    }
  }

  const wasSelected = selectedSet.has(targetId) || affected.some((id) => selectedSet.has(id));
  if (wasSelected) {
    for (const id of affected) selectedSet.delete(id);
  } else {
    for (const id of affected) selectedSet.add(id);
  }

  return Array.from(selectedSet);
}

export function sanitizeRepoAssistantUrls(input: string): string {
  let text = String(input || "");
  // [label](https://...) -> https://...
  text = text.replace(/\[[^\]]*\]\(\s*<?(https?:\/\/[^\s)]+?)>?\s*\)/gi, "$1");
  // Strip wrapping angle brackets: <https://...> -> https://...
  text = text.replace(/<(https?:\/\/[^>\s]+)>/gi, "$1");
  return text;
}