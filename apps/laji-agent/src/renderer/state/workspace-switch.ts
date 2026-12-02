// Open documents store **workspace-relative** paths. After a workspace switch the same
// path points at a different file, so keeping the previous root's tabs makes the panel
// show the old workspace's files and every read of them fails with ENOENT ("找不到").
// Only a real path change clears the tabs: re-pushing the same workspace (settings,
// title/theme refreshes, run switches inside one workspace) must keep them.

export interface OpenDocsState<T> {
  docs: T[];
  activeDocId: string | null;
}

export function openDocsAfterWorkspaceSwitch<T>(
  previousWorkspace: string | null | undefined,
  nextWorkspace: string | null | undefined,
  docs: T[],
  activeDocId: string | null,
): OpenDocsState<T> {
  if ((previousWorkspace ?? null) === (nextWorkspace ?? null)) return { docs, activeDocId };
  return { docs: [], activeDocId: null };
}
