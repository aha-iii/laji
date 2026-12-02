import { useCallback, useEffect, useMemo, useState } from "react";

import type { ConversationState } from "@laji/client-core/shared/model";
import type { RunListEntry } from "@laji/client-core/shared/run-list";
import { activeSessionRunId, sameWorkspace, sessionTaskRuns } from "@laji/client-core/shared/run-list";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

export interface SidebarRunsState {
  runs: RunListEntry[];
  loading: boolean;
  error: string | null;
  activeRunId: string | null;
  refresh(): void;
  applyHostSidebarRuns(runs: RunListEntry[], error: string | null): void;
}

export function useSidebarRuns(opts: {
  workspaceRoot: string | null | undefined;
  parentRunId: string | null;
  conversation: ConversationState;
  request(): void;
}): SidebarRunsState {
  const [rawRuns, setRawRuns] = useState<RunListEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    setRawRuns(null);
    setError(null);
    opts.request();
  }, [opts.request]);

  const applyHostSidebarRuns = useCallback((runs: RunListEntry[], err: string | null) => {
    setRawRuns(runs);
    setError(err);
  }, []);

  useEffect(() => {
    refresh();
  }, [opts.workspaceRoot, refresh]);

  const runs = useMemo(() => {
    const root = opts.workspaceRoot;
    if (!root || rawRuns === null) return [];
    const sessions = sessionTaskRuns(rawRuns);
    return sessions.filter((r) => sameWorkspace(r.workspaceRoot, root));
  }, [rawRuns, opts.workspaceRoot]);

  const activeRunId = useMemo(
    () => activeSessionRunId(normalizeConversationState(opts.conversation).runs, opts.parentRunId),
    [opts.parentRunId, opts.conversation],
  );

  return {
    runs,
    loading: rawRuns === null && error === null,
    error,
    activeRunId,
    refresh,
    applyHostSidebarRuns,
  };
}
