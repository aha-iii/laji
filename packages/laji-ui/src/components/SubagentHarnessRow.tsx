import { useMemo, useRef, type KeyboardEvent, type MouseEvent } from "react";

import type { RunStatus, RunView, SubagentItem, ToolItem } from "@laji/client-core/shared/model";
import { subagentSpawnExecutionMode } from "@laji/client-core/shared/subagent-spawn";
import { liveShimmerClass } from "../live-shimmer";
import { subagentHarnessKindTag } from "../harness-stream-kind";
import { useT } from "../i18n";
import { subtaskStreamLine } from "../run-stream-line";
import { resolveSubtaskActionRunId, resolveSubtaskRowStatus } from "../subagent-delegate-timeline";
import { subtaskHarnessBrief, subtaskHarnessFullTitle } from "../subagent-harness-brief";
import { Icon } from "./Icon";

const SUBTASK_STREAM_MAX = 72;

interface Props {
  item: SubagentItem;
  childRun?: RunView;
  spawnTool?: ToolItem;
  parentRunId: string;
  rowIndex: number;
  subagentChildRuns?: readonly RunView[];
  sessionRuns?: readonly RunView[];
  onOpen(runId: string): void;
  onCancel?(runId: string): void;
}

function isSubtaskRowLive(status: RunStatus): boolean {
  return status === "executing" || status === "created";
}

function truncateOneLine(text: string, max: number): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

/** Harness B subtask row: status · Explore|General · brief · open/stop icons. */
export function SubagentHarnessRow({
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
  const failed = effectiveStatus === "failed";
  const fullTitle = subtaskHarnessFullTitle(item);
  const { tag, tagLabel } = subagentHarnessKindTag(item.subagentKind);

  const resolveRuns = sessionRuns.length > 0 ? sessionRuns : subagentChildRuns;
  const actionRunId = resolveSubtaskActionRunId(
    item,
    childRun,
    spawnTool,
    { parentRunId, index: rowIndex },
    resolveRuns,
  );
  const canOpen = actionRunId.length > 0;
  const cancellable = Boolean(onCancel && live && actionRunId);

  const streamLine = useMemo(
    () =>
      subtaskStreamLine({ ...item, status: effectiveStatus }, childRun, t, spawnTool),
    [item, effectiveStatus, childRun, childRun?.items, childRun?.status, spawnTool, t],
  );

  const brief = useMemo(() => {
    if (failed && streamLine) return truncateOneLine(streamLine, SUBTASK_STREAM_MAX);
    const summary = subtaskHarnessBrief(item, spawnTool);
    if (summary) return summary;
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
    return t("subagent.title");
  }, [item, spawnTool, live, failed, streamLine, t]);

  const rowTitle = useMemo(() => {
    const parts = [fullTitle];
    if (live && streamLine) parts.push(streamLine);
    else if (failed && fullTitle && streamLine && brief !== fullTitle) parts.push(streamLine);
    return parts.filter(Boolean).join(" · ");
  }, [fullTitle, live, streamLine, failed, brief]);
  const openingRef = useRef(false);
  const openDetail = () => {
    if (!canOpen || openingRef.current) return;
    openingRef.current = true;
    onOpen(actionRunId);
    window.setTimeout(() => {
      openingRef.current = false;
    }, 600);
  };

  const onRowClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!canOpen) return;
    if ((e.target as HTMLElement).closest(".harness-subtask-action")) return;
    openDetail();
  };

  const onRowKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!canOpen) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openDetail();
    }
  };

  const nameShimmer = live ? liveShimmerClass(true) : "";

  return (
    <div
      className={`harness-subtask-wrap${live ? " is-live" : ""}${canOpen ? " is-openable" : ""}`}
    >
      <div
        className={`harness-stream-row harness-subtask-row${live ? " is-live" : " is-done"}${failed ? " failed" : ""}`}
        data-cat="subagent"
        role={canOpen ? "button" : undefined}
        tabIndex={canOpen ? 0 : undefined}
        title={rowTitle || (canOpen ? t("subagent.open.title") : undefined)}
        onClick={canOpen ? onRowClick : undefined}
        onKeyDown={canOpen ? onRowKeyDown : undefined}
      >
        <div className="harness-subtask-status" aria-hidden>
          {live ? (
            <span className="spinner" />
          ) : failed ? (
            <Icon name="x" size={16} className="harness-subtask-status-icon harness-subtask-status-icon--fail" />
          ) : effectiveStatus === "completed" ? (
            <Icon name="check" size={16} className="harness-subtask-status-icon harness-subtask-status-icon--ok" />
          ) : null}
        </div>
        <div className="harness-stream-body harness-subtask-body">
          <span className={`harness-stream-tag harness-stream-tag--${tag}`}>{tagLabel}</span>
          <span className="harness-stream-sep">·</span>
          <span className={`harness-stream-name harness-subtask-name ${nameShimmer}`.trim()}>{brief}</span>
        </div>
      </div>
      {canOpen || cancellable ? (
        <div className="harness-subtask-actions" aria-label={t("stream.rowActions")}>
          {canOpen ? (
            <button
              type="button"
              className="harness-subtask-action"
              title={t("subagent.open.title")}
              aria-label={t("subagent.open")}
              onClick={(e) => {
                e.stopPropagation();
                openDetail();
              }}
            >
              <Icon name="editorView" size={12} aria-hidden />
            </button>
          ) : null}
          {cancellable ? (
            <button
              type="button"
              className="harness-subtask-action harness-subtask-action--stop"
              title={t("runbar.cancel.title")}
              aria-label={t("runbar.cancel.title")}
              onClick={(e) => {
                e.stopPropagation();
                onCancel!(actionRunId);
              }}
            >
              <Icon name="stop" size={11} aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
