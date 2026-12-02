import { useMemo, useRef, type KeyboardEvent, type MouseEvent } from "react";

import type { RunStatus, RunView, SubagentItem, ToolItem } from "@laji/client-core/shared/model";
import { subagentSpawnExecutionMode } from "@laji/client-core/shared/subagent-spawn";
import { subtaskDisplayTitle, subtaskOutcomePreview } from "@laji/client-core/shared/subagent-display";

import { formatDuration, runElapsedMs } from "../format";
import { liveShimmerClass } from "../live-shimmer";
import { useT } from "../i18n";
import { deriveLiveRunActionFromItems } from "../run-activity";
import { subtaskStreamLine } from "../run-stream-line";
import { parseSpawnSubagentArgs, resolveSubtaskActionRunId, resolveSubtaskRowStatus } from "../subagent-delegate-timeline";
import {
  expertAvatarHue,
  expertIdDisplayName,
  expertTeamName,
} from "../subagent-expert-mark";
import { ExpertMarkGlyph } from "./ExpertMarkGlyph";
import { Icon } from "./Icon";
import { SubagentExecModeIcon } from "./SubagentExecModeIcon";
import { SubagentDelegateOutcomeLine } from "./SubagentDelegateOutcomeLine";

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

function pathBasename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function cardTitle(item: SubagentItem, spawnTool?: ToolItem): string {
  const desc = spawnTool?.argumentsJson
    ? parseSpawnSubagentArgs(spawnTool.argumentsJson).description?.trim()
    : "";
  if (desc) return desc.length > 160 ? `${desc.slice(0, 159)}…` : desc;
  return subtaskDisplayTitle(item.task);
}

/** Harness delegate card: accent · status · expert row · exec icon + title · sub line · stop. */
export function SubagentDelegateCard({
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
  const execMode = subagentSpawnExecutionMode(
    spawnTool?.toolName ?? "builtin:subagent",
    spawnTool?.argumentsJson,
  );
  const effectiveStatus: RunStatus = useMemo(
    () => resolveSubtaskRowStatus(item, childRun, spawnTool),
    [item, childRun, childRun?.status, item.status, spawnTool, spawnTool?.state, spawnTool?.output],
  );
  const live = isSubtaskRowLive(effectiveStatus);
  const failed = effectiveStatus === "failed";
  const title = cardTitle(item, spawnTool);

  const spawnArgs = spawnTool?.argumentsJson ? parseSpawnSubagentArgs(spawnTool.argumentsJson) : {};
  const expertId = spawnArgs.agent?.trim() || "";
  const expertName = expertId ? expertIdDisplayName(expertId) : "";
  /** Owning team chip — empty for standalone experts (registry has no team mapping). */
  const teamName = expertId ? expertTeamName(expertId) : "";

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
    () => subtaskStreamLine({ ...item, status: effectiveStatus }, childRun, t, spawnTool),
    [item, effectiveStatus, childRun, childRun?.items, childRun?.status, spawnTool, t],
  );

  /**
   * 内容门禁 + 陈旧呈现。
   *
   * `deriveLiveRunActionFromItems` 对空 items 恒返回「规划下一步」——那是「有活动但没在跑工具」
   * 的推断；镜像压根没收到东西时也会得到同一句，观感一致、含义相反。所以只在镜像确有内容
   * 且未被判定为失联时才推断具体动作，否则退到中性/失联表述（更不具体，而不是更假）。
   */
  const mirrorDesynced = Boolean(childRun?.mirrorDesynced);
  const liveAction = useMemo(
    () =>
      childRun && live && !mirrorDesynced && childRun.items.length > 0
        ? deriveLiveRunActionFromItems(childRun.items, false)
        : undefined,
    [childRun, live, mirrorDesynced, childRun?.items],
  );

  const statsLine = useMemo(() => {
    if (live || failed) return undefined;
    if (childRun) {
      const ms = runElapsedMs(childRun);
      if (ms > 0) return formatDuration(ms);
    }
    return undefined;
  }, [childRun, live, failed]);

  const outcomeLine = useMemo(() => {
    if (live || failed) return undefined;
    if (childRun) {
      const fromAssistant = subtaskOutcomePreview(childRun.items);
      if (fromAssistant) return fromAssistant;
    }
    if (effectiveStatus === "completed" && streamLine) return streamLine;
    return undefined;
  }, [live, failed, childRun, childRun?.items, effectiveStatus, streamLine]);

  const execTitle = execMode === "async" ? t("subagent.execution.async") : t("subagent.execution.sync");

  const openingRef = useRef(false);
  const openDetail = () => {
    if (!canOpen || openingRef.current) return;
    openingRef.current = true;
    onOpen(actionRunId);
    window.setTimeout(() => {
      openingRef.current = false;
    }, 600);
  };

  const onCardClick = (e: MouseEvent<HTMLElement>) => {
    if (!canOpen) return;
    if ((e.target as HTMLElement).closest(".subagent-card-tools")) return;
    openDetail();
  };

  const onCardKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!canOpen) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openDetail();
    }
  };

  const subShimmer = live ? liveShimmerClass(true) : "";

  return (
    <article
      className={`subagent-card${live ? " is-live" : failed ? " is-fail" : " is-done"}${canOpen ? " is-openable" : ""}`}
      data-exec={execMode}
      role={canOpen ? "button" : undefined}
      tabIndex={canOpen ? 0 : undefined}
      title={canOpen ? t("subagent.open.title") : undefined}
      onClick={canOpen ? onCardClick : undefined}
      onKeyDown={canOpen ? onCardKeyDown : undefined}
    >
      <div className="subagent-card-accent" aria-hidden />
      <div className="subagent-card-status" aria-hidden>
        {live ? (
          <span className="spinner" />
        ) : failed ? (
          <Icon name="x" size={16} className="subagent-card-status-icon subagent-card-status-icon--fail" />
        ) : effectiveStatus === "completed" ? (
          <Icon name="check" size={16} className="subagent-card-status-icon subagent-card-status-icon--ok" />
        ) : null}
      </div>
      <div className="subagent-card-content">
        {expertId ? (
          <div className="subagent-card-first">
            <span
              className="subagent-card-expert-mark"
              style={{ ["--expert-h" as string]: String(expertAvatarHue(expertId)) }}
              aria-hidden
            >
              <ExpertMarkGlyph id={expertId} />
            </span>
            <span className="subagent-card-expert-name">{expertName}</span>
            {teamName ? <span className="subagent-card-expert-team">{teamName}</span> : null}
          </div>
        ) : null}
        <div className="subagent-card-title-row subagent-card-title-row--exec-id">
          <SubagentExecModeIcon mode={execMode} title={execTitle} />
          <h3 className="subagent-card-title">{title}</h3>
        </div>
        {live && mirrorDesynced ? (
          <p className="subagent-card-sub is-stale-line">{t("subagent.stream.desynced")}</p>
        ) : live && liveAction ? (
          <p className="subagent-card-sub is-live-line">
            <span className="verb">{t(liveAction.labelKey as never)}</span>
            {liveAction.path ? (
              <>
                {" · "}
                <span className="path">{pathBasename(liveAction.path)}</span>
              </>
            ) : liveAction.detail ? (
              <>
                {" · "}
                <span className="path">{liveAction.detail}</span>
              </>
            ) : null}
          </p>
        ) : live && streamLine ? (
          <p className={`subagent-card-sub is-live-line ${subShimmer}`.trim()}>{streamLine}</p>
        ) : live ? (
          <p className="subagent-card-sub is-live-line">{t("subagent.stream.running")}</p>
        ) : failed && streamLine ? (
          <p className="subagent-card-sub is-err">{streamLine}</p>
        ) : (
          <>
            {outcomeLine ? (
              <SubagentDelegateOutcomeLine text={outcomeLine} />
            ) : streamLine && effectiveStatus === "completed" ? (
              <SubagentDelegateOutcomeLine text={streamLine} />
            ) : null}
            {statsLine ? (
              <p className="subagent-card-sub subagent-card-sub--duration">{statsLine}</p>
            ) : null}
          </>
        )}
      </div>
      {cancellable ? (
        <div className="subagent-card-tools">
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
        </div>
      ) : null}
    </article>
  );
}
