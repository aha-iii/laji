import { useEffect, useMemo, useState } from "react";

import type { RunStatus, RunView, SubagentItem, ToolItem } from "@laji/client-core/shared/model";
import { subagentSpawnExecutionMode } from "@laji/client-core/shared/subagent-spawn";
import { subtaskDisplayTitle } from "@laji/client-core/shared/subagent-display";
import { useT } from "../i18n";
import type { IconName } from "./Icon";
import { resolveSubtaskActionRunId, resolveSubtaskRowStatus } from "../subagent-delegate-timeline";
import { subtaskStreamLine } from "../run-stream-line";
import { TaskPanelRow } from "./TaskPanelRow";

const SUBTASK_ROW_BRIEF_MAX = 48;

interface Props {
  item: SubagentItem;
  childRun?: RunView;
  spawnTool?: ToolItem;
  parentRunId: string;
  rowIndex: number;
  /** Mirrored delegate children for this parent turn. */
  subagentChildRuns?: readonly RunView[];
  /** Full session runs — used to resolve child id when mirror lags timeline events. */
  sessionRuns?: readonly RunView[];
  onOpen(runId: string): void;
  onCancel?(runId: string): void;
}

/** Task kind badge (explore / general) — not spawn sync/async, which confused users with parallel tasks. */
function subagentKindLabel(item: SubagentItem, t: ReturnType<typeof useT>): string {
  const kind = item.subagentKind.trim().toLowerCase();
  if (kind === "explore") return t("subagent.kind.explore");
  if (kind === "general") return t("subagent.kind.general");
  if (kind) return kind;
  return t("subagent.title");
}

/** Kind glyph before the badge text: explore → scan-search, general/other → bot. */
function subagentKindIcon(item: SubagentItem): IconName {
  const kind = item.subagentKind.trim().toLowerCase();
  if (kind === "explore") return "scanSearch";
  return "bot";
}

function isSubtaskRowLive(status: SubagentItem["status"]): boolean {
  return status === "executing" || status === "created";
}

/** One delegated sub-agent row in the activity stream. */
export function SubtaskRow({
  item,
  childRun,
  spawnTool,
  parentRunId,
  rowIndex,
  subagentChildRuns = [],
  sessionRuns = [],
  onOpen,
  onCancel,
}: Props) {
  const t = useT();
  const effectiveStatus: RunStatus = useMemo(
    () => resolveSubtaskRowStatus(item, childRun, spawnTool),
    [item, childRun, childRun?.status, item.status, spawnTool, spawnTool?.state, spawnTool?.output],
  );
  const live = isSubtaskRowLive(effectiveStatus);
  const terminal = !live && effectiveStatus !== "awaiting";
  const fullTitle = subtaskDisplayTitle(item.task);
  const taskSummary = useMemo(() => {
    const fromTask = subtaskDisplayTitle(item.task, SUBTASK_ROW_BRIEF_MAX);
    if (fromTask) return fromTask;
    if (live) {
      const mode = subagentSpawnExecutionMode(
        spawnTool?.toolName ?? "builtin:subagent",
        spawnTool?.argumentsJson,
      );
      if (mode === "sync" && spawnTool?.state === "running") {
        return t("subagent.stream.syncWaiting");
      }
      return t("subagent.stream.spawning");
    }
    const idHint = item.childRunId.slice(0, 8) || item.id.slice(0, 8);
    return idHint || t("subagent.title");
  }, [item.task, item.childRunId, item.id, live, spawnTool, t]);
  const resolveRuns = sessionRuns.length > 0 ? sessionRuns : subagentChildRuns;
  const resolveOpts = { parentRunId, index: rowIndex };
  const actionRunId = resolveSubtaskActionRunId(
    item,
    childRun,
    spawnTool,
    resolveOpts,
    resolveRuns,
  );
  const canOpen = actionRunId.length > 0;

  const [mountedAt] = useState(() => Date.now());
  const [frozenElapsed, setFrozenElapsed] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!terminal || frozenElapsed !== null) return;
    setFrozenElapsed(Math.max(0, Date.now() - mountedAt));
  }, [terminal, frozenElapsed, mountedAt]);

  useEffect(() => {
    if (terminal) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [terminal]);

  const elapsed = terminal ? (frozenElapsed ?? Math.max(0, Date.now() - mountedAt)) : Math.max(0, now - mountedAt);

  const streamLine = useMemo(
    () =>
      subtaskStreamLine(
        { ...item, status: effectiveStatus },
        childRun,
        t,
        spawnTool,
      ),
    [item, effectiveStatus, childRun, childRun?.items, childRun?.status, spawnTool, t],
  );

  return (
    <TaskPanelRow
      status={effectiveStatus}
      executionTag={subagentKindLabel(item, t)}
      executionTagIcon={subagentKindIcon(item)}
      brief={taskSummary}
      briefTitle={fullTitle}
      meta={streamLine}
      elapsedMs={elapsed}
      canOpen={canOpen}
      reserveActionSlot={live}
      onOpen={canOpen ? () => onOpen(actionRunId) : undefined}
      onCancel={onCancel && live && actionRunId ? () => onCancel(actionRunId) : undefined}
    />
  );
}
