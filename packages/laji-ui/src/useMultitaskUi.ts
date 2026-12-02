import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ConversationState, RunView } from "@laji/client-core/shared/model";
import type { ParallelQueueItem } from "@laji/client-core/shared/messages";
import {
  activeComposerSessionRuns,
  activeRun,
  multitaskAnchorRunId,
  normalizeConversationState,
  parallelBranchRuns,
} from "@laji/client-core/shared/reducer";
import { isComposerSideTaskRun } from "./task-hub";

export function useMultitaskUi(conversation: ConversationState, parallelQueue: ParallelQueueItem[] = []) {
  const running = activeComposerSessionRuns(conversation);
  const workingCount = running.length;
  const mainRunId = useMemo(() => multitaskAnchorRunId(conversation), [conversation]);
  /** Whole batch, including branches that already finished. */
  const branchRuns = useMemo(() => parallelBranchRuns(conversation), [conversation]);
  const hasBatch = branchRuns.length > 0;

  const [tasksPopoverOpen, setTasksPopoverOpen] = useState(false);
  const [detailModalRunId, setDetailModalRunId] = useState<string | null>(null);
  const tasksAnchorRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (workingCount <= 1) setTasksPopoverOpen(false);
  }, [workingCount]);

  const parallelRuns = useMemo(() => {
    if (hasBatch) return branchRuns;
    const side = running.filter((r) => isComposerSideTaskRun(r));
    if (!mainRunId) return side.filter((r) => r.parallel === true);
    return side.filter((r) => r.runId !== mainRunId && r.parallel === true);
  }, [hasBatch, branchRuns, running, mainRunId]);

  const mainRun = useMemo((): RunView | null => {
    if (mainRunId && (hasBatch || workingCount > 1)) {
      return normalizeConversationState(conversation).runs.find((r) => r.runId === mainRunId) ?? null;
    }
    if (workingCount <= 1) return activeRun(conversation);
    return running[0] ?? activeRun(conversation);
  }, [conversation, hasBatch, workingCount, mainRunId, running]);

  const detailRun = useMemo(() => {
    if (!detailModalRunId) return null;
    return normalizeConversationState(conversation).runs.find((r) => r.runId === detailModalRunId) ?? null;
  }, [conversation, detailModalRunId]);

  const openTaskDetail = useCallback((runId: string) => {
    if (mainRunId && runId === mainRunId) return;
    setDetailModalRunId(runId);
    setTasksPopoverOpen(false);
  }, [mainRunId]);

  const closeTaskDetail = useCallback(() => setDetailModalRunId(null), []);

  const toggleTasksPopover = useCallback(() => setTasksPopoverOpen((v) => !v), []);

  const closeTasksPopover = useCallback(() => setTasksPopoverOpen(false), []);

  return {
    workingCount,
    running,
    parallelRuns,
    /** Parallel tasks held in the main-process queue (concurrency cap reached). */
    parallelQueue,
    // Kept once a batch exists so finished branches stay reachable; they are
    // hidden from the main timeline and have nowhere else to show.
    mainRunId: hasBatch || workingCount > 1 ? mainRunId : null,
    mainRun,
    tasksPopoverOpen,
    tasksAnchorRef,
    toggleTasksPopover,
    closeTasksPopover,
    detailRun,
    detailModalOpen: detailModalRunId !== null,
    openTaskDetail,
    closeTaskDetail,
  };
}
