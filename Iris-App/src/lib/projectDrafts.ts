// Pure helpers for project description / manipulation-root draft state in Settings -> Projects.
// Extracted from App.tsx so the dirty-guard + autosave race can be unit tested.

export interface ProjectLike {
  id: string;
  description?: string;
  manipulationRootPath?: string;
}

/**
 * Re-hydrate the description drafts map whenever the project list changes
 * (startup load or background refresh).
 *
 * BUG THIS FIXES: the old implementation rebuilt the map from `repoStore.projects`
 * on every store change. The 900ms debounced autosave (`queueProjectDraftAutosave`)
 * captured a STALE `repoStore` closure, so when it fired it persisted the pre-typing
 * snapshot — wiping the just-typed description ~1 second after typing stopped.
 *
 * Rules:
 * 1. Never overwrite an existing draft (dirty or not) from a background refresh.
 * 2. Only seed a draft for projects that are newly added to the list.
 */
export function mergeProjectDescriptionDrafts(
  prev: Record<string, string>,
  projects: ProjectLike[],
): Record<string, string> {
  const next: Record<string, string> = { ...prev };
  for (const p of projects) {
    if (!(p.id in next)) {
      next[p.id] = p.description ?? "";
    }
  }
  return next;
}

/** Same dirty-guard merge for the manipulation-root folder drafts. */
export function mergeProjectManipulationRootDrafts(
  prev: Record<string, string>,
  projects: ProjectLike[],
): Record<string, string> {
  const next: Record<string, string> = { ...prev };
  for (const p of projects) {
    if (!(p.id in next)) {
      next[p.id] = p.manipulationRootPath ?? "";
    }
  }
  return next;
}

/**
 * Recompute the dirty flags after a draft merge. A project is dirty when its
 * current drafts differ from the persisted project values. Projects that were
 * previously dirty stay dirty until an explicit save commits them.
 */
export function computeProjectDescriptionDirty(
  prev: Record<string, boolean>,
  drafts: Record<string, string>,
  rootDrafts: Record<string, string>,
  projects: ProjectLike[],
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...prev };
  for (const p of projects) {
    const draft = drafts[p.id] ?? p.description ?? "";
    const rootDraft = rootDrafts[p.id] ?? p.manipulationRootPath ?? "";
    const differs =
      draft.trim() !== (p.description ?? "").trim() ||
      rootDraft.trim() !== (p.manipulationRootPath ?? "").trim();
    next[p.id] = !!prev[p.id] ? (differs || !!prev[p.id]) : differs;
  }
  return next;
}

/**
 * Build the next RepoProjectStore when committing a project's drafts.
 * Reads the LATEST drafts (passed in by the caller) so a stale React closure
 * can never persist an empty description.
 */
export function applyProjectDraftsToStore<T extends ProjectLike>(
  store: { projects: T[] },
  projectId: string,
  description: string,
  manipulationRootPath: string,
): { projects: T[] } {
  return {
    projects: store.projects.map((p) =>
      p.id === projectId ? { ...p, description, manipulationRootPath } : p,
    ),
  };
}