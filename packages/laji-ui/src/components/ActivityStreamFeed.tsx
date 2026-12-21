// Vertical activity stream: reasoning → read → edit → shell, one step per line.

import { Fragment, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";

import { toolCategory } from "@laji/client-core/shared/args";
import type { RunStatus, TodoEntry } from "@laji/client-core/shared/events";
import type { ApprovalChoice, ModeSwitchChoice, PlanChoice, ToolCancelMode } from "@laji/client-core/shared/messages";
import type {
  RunItem,
  RunView,
  ToolItem,
  UiMode,
} from "@laji/client-core/shared/model";
import { formatRunError } from "../run-error-format";
import type { StreamBlock, StreamLineData } from "../activity-stream-group";
import { groupFileExploreLines, streamBlockKey } from "../activity-stream-group";
import { buildActivityStreamBlocks, filterHiddenRunItems } from "../activity-stream-pipeline";
import {
  enrichDelegateGroupWithChildRuns,
  isSpawnSubagentTool,
  isSubagentRunning,
  segmentRunItemsForStream,
} from "../subagent-delegate-timeline";
import { shouldShowFinalAnswer } from "../timeline-segments";
import type { SubagentDelegateGroup } from "../subagent-delegate-timeline";
import { isHeavyAssistantText, reasoningCapableFor } from "../activity-stream-lines";
import { parseShellTimeoutMs } from "../shell-boundary";
import { ExploreStepLine } from "./ExploreStepLine";
import { ShellHarnessBlock } from "./ShellHarnessBlock";
import { useI18n, type MessageKey } from "../i18n";
import {
  buildPlanPhaseContext,
  deriveLiveRunActionFromItems,
  derivePlanModePhaseLabelKey,
  isExploreBurstActive,
  isExploreGroupPhaseLive,
  isPlanPhaseCueSuppressed,
  isPlanWorkflowTimeline,
  planningLiveLabelKey,
  trailingExploreGroupKey,
} from "../run-activity";
import { ModeSwitchActivity } from "./ModeSwitchActivity";
import { missingDecision, warnMissingDecisionOnce } from "./decision-fallback";
import { ModeSwitchCard } from "./ModeSwitchCard";
import { PlanPhaseLine } from "./PlanPhaseLine";
import { NextStepLine } from "./NextStepLine";
import { Icon } from "./Icon";
import { WriteHarnessBlock } from "./WriteHarnessBlock";
import { FileExploreGroup } from "./FileExploreGroup";
import { StreamBatchFold } from "./StreamBatchFold";
import { batchFoldSummary, groupPiecesByHeading } from "../stream-batch-title";
import { ToolHarnessPendingBlock } from "./ToolHarnessPendingBlock";
import { SubagentControlHarnessRow } from "./SubagentControlHarnessRow";
import { DesktopLiveCard } from "./DesktopLiveCard";
import { RunErrorCard } from "./RunErrorCard";
import { WaitSubagentHarnessRow } from "./WaitSubagentHarnessRow";
import { GatePullHarnessRow } from "./GatePullHarnessRow";
import { SubagentDelegateSection } from "./SubagentDelegateSection";
import { PlanCard, type OpenPlanPayload } from "./PlanCard";
import { QuestionsCard, type QuestionsChoice } from "./QuestionsCard";
import { TodoPanel } from "./TodoPanel";
import { liveShimmerClass } from "../live-shimmer";
import {
  buildCompactHarnessModel,
  buildHarnessStreamModel,
  buildMemoryHarnessModel,
  buildTodoFinishedHarnessModel,
  buildTodoStartedHarnessModel,
} from "../harness-stream-kind";
import { priorToolsBefore } from "../side-result-display";
import { isGatePullTool } from "../stream-tool-labels";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { openFilePathMenu } from "./FilePathMenuBus";
import { ThoughtDetailsBlock } from "./ThoughtDetailsBlock";
import { InterimNoteBlock } from "./InterimNoteBlock";
import { harnessPolicyDenyMeta } from "../harness-policy-deny-meta";
import { harnessRunTerminatedToolMeta } from "../harness-run-terminated-meta";
import { formatToolFailureDisplay, skipInlineFailureOutput } from "../tool-failure-format";
import { resolveTodoPanelRows, shouldSuppressTodoPanelAnchor, todosForUpdateToolPanel } from "../todo-panel-data";
import { todoStepActivePreview } from "../todo-step-bundle";
import { buildInterleavedChunks, interleavedChunkKey, type InterleavedChunk } from "../interleaved-chunks";

/** One rendered piece of the activity feed: a delegate section or a single timeline block. */
type StreamPiece =
  | { kind: "delegate"; key: string; group: SubagentDelegateGroup }
  | { kind: "block"; key: string; block: StreamBlock };

interface Props {
  items: RunItem[];
  /** Full run timeline (when `items` is a slice). Used for final-answer detection and thought tail. */
  allRunItems?: RunItem[];
  terminal: boolean;
  /** Run still in progress — show live tail and "working" header. */
  live: boolean;
  /**
   * 打开会话时这批历史还在路上：正在跑的那轮的实时占位先不渲染，等整份时间线一帧到位再一起出现。
   * 占位（「思考中」/「规划下一步」）是 `live && !terminal` 合成的，跟数据到没到无关，所以只能在
   * 这里拦一下；主机那边已经把按住期间的实时行一并压住了。
   */
  historyOpening?: boolean;
  finalAssistantId: string | null;
  /** Composer mode — Ask keeps answer bubble; Auto/Agent routes pre-tool prose into Think. */
  runMode?: UiMode | null;
  /** Cancelled runs must keep Think in-stream (not promote to answer). */
  runStatus?: RunStatus | null;
  /**
   * Run's model can emit reasoning (`undefined` = unknown). `false` suppresses the live `Think`
   * placeholder shell — a non-reasoning model would otherwise flash `Think · 思考中…` and drop it
   * the moment its first prose lands as a `Note` row.
   */
  modelSupportsReasoning?: boolean;
  /** Memory（记忆写入/会话摘要）行开关；`false` = 从活动流隐藏。默认 true。 */
  showMemoryRows?: boolean;
  /** 上下文压缩行开关；`false` = 从活动流隐藏。默认 true。 */
  showCompactRows?: boolean;
  runId: string;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string, line?: number, endLine?: number, openMode?: "diff" | "file"): void;
  onRestoreCheckpoint?(checkpointId: string): void;
  /** Interrupt one tool call: stop it, or let its command keep running in the background. */
  onCancelTool?(callId: string, mode: ToolCancelMode): void;
  /** Open a delegated child run in a modal overlay. */
  onOpenSubagentRun?(runId: string): void;
  /** Cancel a delegated child run (same as parallel side-task cancel). */
  onCancelSubagentRun?(runId: string): void;
  /** @deprecated use onOpenSubagentRun for delegate rows */
  onOpenRun?(runId: string): void;
  onDecidePlan?(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onOpenPlan?(payload: OpenPlanPayload): void;
  onDecideQuestions?(runId: string, callId: string, choice: QuestionsChoice, answer: string): void;
  onDecideModeSwitch?(runId: string, callId: string, choice: ModeSwitchChoice): void;
  /** When set, pending questions with this callId render only in Composer dock. */
  hideQuestionsCallId?: string | null;
  /** When set, the pending mode switch with this callId renders only in the attention dock. */
  hideModeSwitchCallId?: string | null;
  /** Assistant prose before plan — shown only in the Plan harness row. */
  suppressPlanAssistantIds?: ReadonlySet<string>;
  /** Pre-`planProposed` draft stream (Plan mode). */
  /** Plan Build: todos panel rendered immediately after an approved plan card. */
  planTodos?: TodoEntry[];
  planBuildTitle?: string | null;
  /** Terminal state of the plan execution run (continuation), when different from this run. */
  planBuildTerminal?: boolean;
  /** Agent→Plan: Build executes; native Plan: confirm only. */
  planExecuteAfterApprove?: boolean;
  /** Live run todos — rendered at the first completed update_todos anchor in the stream. */
  runTodos?: TodoEntry[];
  /** Shared across timeline segments — only one TodoPanel per run. */
  todoPanelShownRef?: MutableRefObject<boolean>;
  /**
   * 全轮只留一张待办卡：非持有片段把锚点整段抑制。
   *
   * 流被 compaction / pause 切成多段时，每段各自是一个 Feed，也各建一份锚点对象，
   * 只有 `todoPanelShownRef` 这一层记得去重 —— 而它在多 Feed 场景下不生效（各自挂载时重置、
   * “已显示”分支仍然渲染）。所以持有权改由上层 `Conversation` 按片段算好再传进来。
   */
  suppressTodoPanel?: boolean;
  /** Child runs on the session (SubagentStarted can lag behind spawn tool rows). */
  subagentChildRuns?: readonly RunView[];
  /** Full session runs — child id resolution for delegate open/cancel. */
  sessionRuns?: readonly RunView[];
  /** 中断原因已并进 Pause 行时，不再重复渲染 daemon 重启的记录行。 */
  suppressDaemonRestartRow?: boolean;
}

export function ActivityStreamFeed({
  items,
  allRunItems,
  terminal,
  live,
  historyOpening = false,
  finalAssistantId,
  runMode = null,
  runStatus = null,
  modelSupportsReasoning,
  showMemoryRows = true,
  showCompactRows = true,
  runId,
  onApprove,
  onOpenDiff,
  onOpenFile,
  onRestoreCheckpoint,
  onCancelTool,
  onOpenSubagentRun,
  onCancelSubagentRun,
  onOpenRun,
  onDecidePlan,
  onOpenPlan,
  onDecideQuestions,
  onDecideModeSwitch,
  planTodos,
  planBuildTitle = null,
  planBuildTerminal,
  planExecuteAfterApprove = false,
  hideQuestionsCallId = null,
  hideModeSwitchCallId = null,
  suppressPlanAssistantIds,
  runTodos,
  todoPanelShownRef: todoPanelShownRefProp,
  suppressTodoPanel = false,
  subagentChildRuns = [],
  sessionRuns = [],
  suppressDaemonRestartRow = false,
}: Props) {
  const { t, tn } = useI18n();
  // Memory（记忆写入/会话摘要）与上下文压缩行：设置关闭时整类隐藏（见 filterHiddenRunItems）。
  const visibleItems = useMemo(
    () => filterHiddenRunItems(items, showMemoryRows, showCompactRows),
    [items, showMemoryRows, showCompactRows],
  );
  const interleavedChunks = useMemo(() => buildInterleavedChunks(visibleItems), [visibleItems]);
  // 长会话廉价虚拟化：条目数超过阈值时给容器挂 `--virtualized`，让视口外的行
  // 跳过 layout/paint（CSS `content-visibility`，见 ui-styles.css）。正常会话不受影响。
  const virtualizeStream = visibleItems.length > 150;
  const streamRef = useRef<HTMLDivElement | null>(null);
  // 只有已经真实渲染过一次的行才允许 `content-visibility: auto` 跳过（见 ui-styles.css）。
  // 否则新插入的历史行按 32px 估算排版，等用户滚到那里再换成真实高度（可能几百 px），
  // 上方骤增，把下方内容整块推走 —— 长会话上滑时的「突然定位到别处 + 闪一下」。
  // 门槛用「与视口相交过」：滚过的行浏览器已经用 `contain-intrinsic-size: auto` 记住
  // 真实尺寸，之后再跳过它不会改变高度。
  useEffect(() => {
    const root = streamRef.current;
    if (!virtualizeStream || !root || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        (entry.target as HTMLElement).dataset.rowSkippable = "1";
        observer.unobserve(entry.target);
      }
    });
    for (const el of Array.from(root.children)) {
      if (el instanceof HTMLElement && el.dataset.rowSkippable !== "1") observer.observe(el);
    }
    return () => observer.disconnect();
  }, [virtualizeStream, interleavedChunks]);
  const planPhaseCtx = useMemo(() => buildPlanPhaseContext(items), [items]);
  const planWorkflow = useMemo(() => isPlanWorkflowTimeline(items), [items]);
  const planPhaseLabelKey = useMemo(() => {
    if (!live || historyOpening || !planWorkflow) return null;
    return derivePlanModePhaseLabelKey(planPhaseCtx);
  }, [live, historyOpening, planWorkflow, planPhaseCtx]);
  const streamItems = useMemo(
    () =>
      visibleItems.filter(
        (it) => it.kind !== "questions" && it.kind !== "plan" && it.kind !== "modeSwitch",
      ),
    [visibleItems],
  );
  const timelineForLive = allRunItems ?? streamItems;
  const liveAction = useMemo(
    () => (live ? deriveLiveRunActionFromItems(timelineForLive, terminal, t) : null),
    [timelineForLive, live, terminal],
  );
  const [now, setNow] = useState(Date.now());
  const planningSinceRef = useRef<number | null>(null);
  const todoPanelShownLocalRef = useRef(false);
  const todoPanelShownRef = todoPanelShownRefProp ?? todoPanelShownLocalRef;
  useEffect(() => {
    todoPanelShownRef.current = false;
  }, [runId, todoPanelShownRef]);
  const hasRunningShell = timelineForLive.some(
    (it) => it.kind === "tool" && toolCategory(it.toolName) === "shell" && it.state === "running",
  );
  const hasRunningTool = timelineForLive.some((it) => it.kind === "tool" && it.state === "running");
  const hasDelegateSections = streamItems.some(
    (it) => it.kind === "subagent" || (it.kind === "tool" && isSpawnSubagentTool(it)),
  );
  const delegateWorkActive = useMemo(() => {
    if (!live || terminal) return false;
    const spawnBlocking = timelineForLive.some(
      (it) => it.kind === "tool" && isSpawnSubagentTool(it) && it.state === "running",
    );
    const subagentRunning = timelineForLive.some(
      (it) => it.kind === "subagent" && isSubagentRunning(it.status),
    );
    const waitBlocking = timelineForLive.some(
      (it) => it.kind === "tool" && it.toolName === "builtin:wait_subagent" && it.state === "running",
    );
    const detachedChildRunning = timelineForLive.some(
      (it) =>
        it.kind === "tool" &&
        isSpawnSubagentTool(it) &&
        it.state === "ok" &&
        /\bRunning\]/i.test(it.output),
    );
    return spawnBlocking || subagentRunning || waitBlocking || detachedChildRunning;
  }, [live, terminal, timelineForLive]);

  const isPlanning = liveAction?.phase === "planning";

  useEffect(() => {
    if (isPlanning) {
      if (planningSinceRef.current === null) {
        planningSinceRef.current = Date.now();
      }
    } else {
      planningSinceRef.current = null;
    }
  }, [isPlanning]);

  useEffect(() => {
    if (terminal && !hasRunningShell && !hasRunningTool && !isPlanning) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [terminal, hasRunningShell, hasRunningTool, isPlanning]);

  const planningElapsedMs =
    isPlanning && planningSinceRef.current !== null ? now - planningSinceRef.current : 0;
  const planningLabelKey = planningLiveLabelKey(planningElapsedMs) as MessageKey;
  const planningDisplayKey = (planPhaseLabelKey ?? planningLabelKey) as MessageKey;
  const exploreBurstActive = useMemo(
    () => isExploreBurstActive(timelineForLive, live, terminal),
    [timelineForLive, live, terminal],
  );

  const timeline = allRunItems ?? items;
  /**
   * Think / Note split authority, three levels:
   * 1. declared capability (`true` / `false`) — a model that separates reasoning at the
   *    protocol level must never have its `content` prose relabelled as Think,
   * 2. for an unknown model, whether this run actually streamed a reasoning row,
   * 3. otherwise `false` → text sniffing stays the last resort (`isHeavyAssistantText`).
   */
  const reasoningCapable = reasoningCapableFor(
    modelSupportsReasoning,
    timeline.some((it) => it.kind === "reasoning"),
  );
  const openSubagent = onOpenSubagentRun ?? onOpenRun;
  const omitFinalAssistant = shouldShowFinalAnswer(
    timeline,
    finalAssistantId,
    terminal,
    runMode,
    runTodos ?? [],
    runStatus,
  );
  const streamThinkWait = runMode != null && runMode !== "ask";
  const suppressTodoPanelAnchor = suppressTodoPanel === true || shouldSuppressTodoPanelAnchor(planTodos, visibleItems);
  const activeTodoId = useMemo(
    () => runTodos?.find((todo) => todo.status === "in_progress")?.id ?? null,
    [runTodos],
  );
  // TodoPanel 锚点去重状态（buildStreamLines 会在命中锚点时把它置 anchored=true）。
  const timelineSegments = useMemo(() => segmentRunItemsForStream(streamItems), [streamItems]);
  // ⚠️ 主 streamPieces 只用于派生判断（hasThoughtRow 等），从不渲染；真正渲染的是
  // interleavedChunks → streamPiecesFor 的二次构建。若两条路径共享同一个锚点对象，
  // useMemo 会先把它消费掉，渲染路径就再也插不进锚点 —— 卡片永远不出现。
  const buildStreamBlocks = (segItems: RunItem[], segIdx: number, keyPrefix: string, anchor: { anchored: boolean }) => {
    const blocks = buildActivityStreamBlocks(segItems, now, finalAssistantId, t, tn, {
      omitFinalAssistant,
      allItems: timeline,
      terminal,
      appendOnly: false,
      flatExplore: false,
      interimOwnRow: true,
      suppressTodoPanelAnchor,
      todoPanelAnchor: anchor,
      activeTodoId,
      suppressDaemonRestartRow,
      suppressAssistantIds: suppressPlanAssistantIds,
    });
    return blocks.map((block) => ({
      kind: "block" as const,
      key: `${keyPrefix}-${segIdx}-${streamBlockKey(block)}`,
      block,
    }));
  };
  const streamPieces = useMemo(
    () => {
      const throwawayAnchor = { anchored: suppressTodoPanelAnchor };
      return timelineSegments.flatMap<StreamPiece>((seg, segIdx) => {
        if (seg.kind === "delegate") {
          return [{ kind: "delegate" as const, key: seg.group.id, group: seg.group }];
        }
        return buildStreamBlocks(seg.items, segIdx, runId, throwawayAnchor);
      });
    },
    [
      runId,
      timelineSegments,
      now,
      finalAssistantId,
      runMode,
      t,
      tn,
      omitFinalAssistant,
      timeline,
      terminal,
      suppressTodoPanelAnchor,
      suppressDaemonRestartRow,
      activeTodoId,
      suppressPlanAssistantIds,
    ],
  );
  const hasThoughtRow = streamPieces.some(
    (p) => p.kind === "block" && p.block.kind === "line" && (p.block.line.kind === "reasoning" || p.block.line.kind === "interim"),
  );
  const trailingExploreGroup = useMemo(
    () => trailingExploreGroupKey(streamPieces, live, terminal) !== null,
    [live, terminal, streamPieces],
  );
  const suppressPlanPhaseCue = useMemo(
    () => isPlanPhaseCueSuppressed(timelineForLive, terminal, liveAction),
    [timelineForLive, terminal, liveAction],
  );
  const showPlanningTail =
    live &&
    !suppressPlanPhaseCue &&
    !hasRunningTool &&
    !delegateWorkActive &&
    !exploreBurstActive &&
    !trailingExploreGroup &&
    !planPhaseCtx.hasPendingQuestions &&
    !planPhaseCtx.hasPlan &&
    !(
      live &&
      planPhaseCtx.hasResolvedQuestions &&
      !planPhaseCtx.hasPendingQuestions
    ) &&
    (isPlanning || planPhaseLabelKey != null);

  if (streamPieces.length === 0 && interleavedChunks.length === 0 && !hasDelegateSections && !live) return null;

  const renderPiece = (piece: StreamPiece, keyPrefix: string, tailExploreKey: string | null) => {
      if (piece.kind === "delegate") {
        if (!openSubagent) return null;
        return (
          <SubagentDelegateSection
            key={`${keyPrefix}-${piece.key}`}
            group={enrichDelegateGroupWithChildRuns(piece.group, runId, sessionRuns.length > 0 ? sessionRuns : subagentChildRuns)}
            parentRunId={runId}
            subagentChildRuns={subagentChildRuns}
            sessionRuns={sessionRuns}
            onOpenRun={openSubagent}
            onCancel={onCancelSubagentRun}
          />
        );
      }
      const block = piece.block;
      if (block.kind === "file-explore") {
        /** 结论已经在写就不要再挂 live 头；只在仍可能追加 explore 工具、且它就是整条 feed 末位时保持组头。 */
        const phaseLive = isExploreGroupPhaseLive(exploreBurstActive, tailExploreKey, block.key);
        return (
          <FileExploreGroup
            key={`${keyPrefix}-${block.key}`}
            readCount={block.readCount}
            searchCount={block.searchCount}
            paths={block.paths}
            hasRead={block.hasRead}
            hasWrite={block.hasWrite}
            live={block.live}
            phaseLive={phaseLive}
            lines={block.lines}
            runId={runId}
            onApprove={onApprove}
            onOpenDiff={onOpenDiff}
            onOpenFile={onOpenFile}
            allRunItems={timeline}
          />
        );
      }
      return (
        <StreamLine
          key={`${keyPrefix}-${piece.key}`}
          line={block.line}
          runId={runId}
          terminal={terminal}
          runTodos={runTodos}
          allRunItems={timeline}
          reasoningCapable={reasoningCapable}
          todoPanelShownRef={todoPanelShownRef}
          shellExpandedDefault={false}
          onApprove={onApprove}
          onOpenDiff={onOpenDiff}
          onOpenFile={onOpenFile}
          onRestoreCheckpoint={onRestoreCheckpoint}
          onCancelTool={onCancelTool}
          onOpenSubagentRun={openSubagent}
        />
      );
  };

  /** 段内出现要用户回应/出错的行就不折——折了等于把审批藏起来。 */
  const pieceHoldsAttention = (piece: StreamPiece) =>
    piece.kind === "block" &&
    (piece.block.kind === "line"
      ? piece.block.line.kind === "approval" ||
        piece.block.line.kind === "tool-harness-pending" ||
        piece.block.line.kind === "error"
      : piece.block.lines.some(
          (l) => l.kind === "approval" || l.kind === "tool-harness-pending" || l.kind === "error",
        ));

  const pieceLines = (piece: StreamPiece): StreamLineData[] => {
    if (piece.kind === "delegate") return [];
    return piece.block.kind === "line" ? [piece.block.line] : piece.block.lines;
  };

  const isInterimPiece = (piece: StreamPiece) =>
    piece.kind === "block" && piece.block.kind === "line" && piece.block.line.kind === "interim";

  /**
   * 渲染顺序即阅读顺序：叙述平铺（它就是这段的正文），它下面的工具压成一条
   * 「模型写的标题」—— 正文在折叠条外面，点开只有工具行。
   */
  const renderStreamPieces = (pieceList: StreamPiece[], keyPrefix: string, tailExploreKey: string | null) =>
    groupPiecesByHeading(pieceList, isInterimPiece).flatMap((group, gi) => {
      const headed = isInterimPiece(group[0]!);
      const rest = headed ? group.slice(1) : group;
      const headEl = headed ? renderPiece(group[0]!, keyPrefix, tailExploreKey) : null;
      const out: ReactNode[] = [];
      /** 叙述是正文，不进折叠体 —— 折进去等于把读者正在看的那段藏起来。 */
      if (headEl) out.push(headEl);
      const summary = batchFoldSummary(rest.flatMap(pieceLines));
      /**
       * 折叠的前提是这挂真有动作要做（`hasWork`），不再等模型写的 `intent`：
       * 标题来自工具调用的参数，而工具卡本身不需要标题就能画。等 intent 才折，
       * live 期间顶层的 Write 卡会先裸露出来，几百毫秒后整批重渲染才套上标题，
       * 读者看到的是「先冒出一张卡、再冒出一个摘要」的错序。
       * 纯 Think 的批没有动作，折起来只剩空壳，仍然平铺。
       */
      if (rest.length > 0 && summary.hasWork && !rest.some(pieceHoldsAttention)) {
        out.push(
          <StreamBatchFold key={`${keyPrefix}-batch-${gi}`} summary={summary}>
            {rest.map((piece) => renderPiece(piece, keyPrefix, tailExploreKey))}
          </StreamBatchFold>,
        );
      } else {
        out.push(...rest.map((piece) => renderPiece(piece, keyPrefix, tailExploreKey)));
      }
      return out;
    });

  // 渲染路径专用锚点：每次 render 全新对象，跨 chunk 去重靠它在同一次渲染里推进。
  const chunkAnchor = { anchored: suppressTodoPanelAnchor };
  const streamPiecesFor = (chunkItems: RunItem[], keyPrefix: string, isLastChunk: boolean) => {
    const segs = segmentRunItemsForStream(chunkItems);
    const pieces = segs.flatMap<StreamPiece>((seg, segIdx) => {
      if (seg.kind === "delegate") {
        return [{ kind: "delegate" as const, key: seg.group.id, group: seg.group }];
      }
      return buildStreamBlocks(seg.items, segIdx, keyPrefix, chunkAnchor);
    });
    /** 只有最后一段的最后一件能接住 live；前面 chunk 里的 explore 组早就结束了。 */
    return renderStreamPieces(pieces, keyPrefix, isLastChunk ? trailingExploreGroupKey(pieces, live, terminal) : null);
  };

  const showLiveThinkShell =
    live &&
    streamThinkWait &&
    modelSupportsReasoning !== false &&
    !hasThoughtRow &&
    !hasRunningTool &&
    !delegateWorkActive &&
    !exploreBurstActive;

  return (
    <div
      ref={streamRef}
      className={`activity-stream${virtualizeStream ? " activity-stream--virtualized" : ""}`}
      aria-live="polite"
    >
      {showLiveThinkShell && !historyOpening ? (
        <ThoughtDetailsBlock words={0} text="" live tn={tn} t={t} onOpenFile={onOpenFile} />
      ) : null}
      {live &&
        !historyOpening &&
        !streamThinkWait &&
        liveAction &&
        !hasThoughtRow &&
        !hasRunningTool &&
        !delegateWorkActive &&
        (liveAction.phase === "thinking" || liveAction.phase === "waiting") && (
        <div className="activity-stream-live-head">
          <span className="spinner" aria-hidden />
          <span className={`activity-stream-action-title ${liveShimmerClass(true)}`.trim()}>{t(liveAction.labelKey)}</span>
          {liveAction.detail && (
            <span className="activity-stream-plain-detail muted">{liveAction.detail}</span>
          )}
        </div>
      )}
      {interleavedChunks.map((chunk, chunkIdx) => {
        if (chunk.kind === "questions") {
          if (hideQuestionsCallId && chunk.item.callId === hideQuestionsCallId && chunk.item.decision === "pending") {
            return null;
          }
          return (
            <QuestionsCard
              key={chunk.item.id}
              runId={runId}
              item={chunk.item}
              presentation="harness"
              onDecide={onDecideQuestions ?? missingDecision("onDecideQuestions")}
            />
          );
        }
        if (chunk.kind === "modeSwitch") {
          // pending 且已被右下角坞接管：流里不再长第二张，否则同一张卡两处都要点。
          if (hideModeSwitchCallId && chunk.item.decision === "pending" && chunk.item.callId === hideModeSwitchCallId) {
            return null;
          }
          if (chunk.item.decision === "pending" && onDecideModeSwitch) {
            return (
              <ModeSwitchCard
                key={chunk.item.id}
                runId={runId}
                item={chunk.item}
                onDecide={onDecideModeSwitch}
              />
            );
          }
          if (chunk.item.decision === "pending") {
            // 未传回调时会静默降级成只读卡片，按钮直接消失；开发期必须能发现。
            warnMissingDecisionOnce(`onDecideModeSwitch:${chunk.item.callId}`);
          }
          return <ModeSwitchActivity key={chunk.item.id} item={chunk.item} />;
        }
        if (chunk.kind === "plan") {
          // 计划卡在时间线上始终保留，坞里那份并存：卡负责「要不要批准」，产物行负责「文件在哪」。
          const showBuild =
            (chunk.item.decision === "approved" || chunk.item.decision === "edited") &&
            planTodos != null &&
            planTodos.length > 0 &&
            planBuildTitle;
          return (
            <Fragment key={chunk.item.id}>
              <PlanCard
                runId={runId}
                item={chunk.item}
                presentation="harness"
                executeAfterApprove={planExecuteAfterApprove}
                onDecide={onDecidePlan ?? (() => undefined)}
                onOpenPlan={onOpenPlan}
              />
              {showBuild ? (
                <>
                  {planPhaseCtx.updateTodosRunning ? (
                    <PlanPhaseLine labelKey="stream.planPhase.creatingTodos" live />
                  ) : null}
                  <TodoPanel
                    todos={planTodos}
                    terminal={planBuildTerminal ?? terminal}
                    planTitle={planBuildTitle}
                    presentation="harness"
                  />
                </>
              ) : null}
            </Fragment>
          );
        }
        const chunkKey = interleavedChunkKey(chunk, chunkIdx);
        /** 末尾还有规划行时，这一段就不再是屏幕上最后的东西。 */
        const isLastChunk = chunkIdx === interleavedChunks.length - 1;
        return <Fragment key={chunkKey}>{streamPiecesFor(chunk.items, chunkKey, isLastChunk)}</Fragment>;
      })}
      {showPlanningTail &&
        (planPhaseLabelKey ? (
          <PlanPhaseLine labelKey={planningDisplayKey} live />
        ) : (
          <NextStepLine labelKey={planningLabelKey} live />
        ))}
    </div>
  );
}

function renderTodoPanelOnce(
  todos: TodoEntry[],
  terminal: boolean | undefined,
  todoPanelShownRef: MutableRefObject<boolean>,
) {
  if (todos.length === 0) return null;
  if (todoPanelShownRef.current) {
    return (
      <div className="activity-stream-todo-panel">
        <TodoPanel todos={todos} terminal={terminal} presentation="harness" />
      </div>
    );
  }
  todoPanelShownRef.current = true;
  return (
    <div className="activity-stream-todo-panel">
      <TodoPanel todos={todos} terminal={terminal} presentation="harness" />
    </div>
  );
}

function StreamLine({
  line,
  runId,
  terminal,
  runTodos,
  allRunItems,
  reasoningCapable,
  todoPanelShownRef,
  shellExpandedDefault = false,
  onApprove,
  onOpenDiff,
  onOpenFile,
  onRestoreCheckpoint,
  onCancelTool,
  onOpenSubagentRun,
}: {
  line: StreamLineData;
  runId: string;
  terminal: boolean;
  runTodos?: TodoEntry[];
  allRunItems?: RunItem[];
  reasoningCapable: boolean;
  todoPanelShownRef: MutableRefObject<boolean>;
  shellExpandedDefault?: boolean;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string, line?: number, endLine?: number, openMode?: "diff" | "file"): void;
  onRestoreCheckpoint?(checkpointId: string): void;
  onCancelTool?(callId: string, mode: ToolCancelMode): void;
  onOpenSubagentRun?(runId: string): void;
}) {
  return (
    <StreamLineBody
      line={line}
      runId={runId}
      terminal={terminal}
      runTodos={runTodos}
      allRunItems={allRunItems}
      reasoningCapable={reasoningCapable}
      todoPanelShownRef={todoPanelShownRef}
      shellExpandedDefault={shellExpandedDefault}
      onApprove={onApprove}
      onOpenDiff={onOpenDiff}
      onOpenFile={onOpenFile}
      onRestoreCheckpoint={onRestoreCheckpoint}
      onCancelTool={onCancelTool}
      onOpenSubagentRun={onOpenSubagentRun}
    />
  );
}

type StreamLineBodyProps = {
  line: StreamLineData;
  runId: string;
  terminal?: boolean;
  runTodos?: TodoEntry[];
  allRunItems?: RunItem[];
  /** See `reasoningCapable` in `ActivityStreamFeed`: `true` = protocol-level reasoning channel. */
  reasoningCapable: boolean;
  todoPanelShownRef: MutableRefObject<boolean>;
  shellExpandedDefault?: boolean;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string, line?: number, endLine?: number, openMode?: "diff" | "file"): void;
  onRestoreCheckpoint?(checkpointId: string): void;
  onCancelTool?(callId: string, mode: ToolCancelMode): void;
  onOpenSubagentRun?(runId: string): void;
};

function TodoStepBundleBlock(props: StreamLineBodyProps & { line: Extract<StreamLineData, { kind: "todo-step-bundle" }> }) {
  const { line, runId, terminal, runTodos, allRunItems, reasoningCapable, todoPanelShownRef, shellExpandedDefault, onApprove, onOpenDiff, onOpenFile, onRestoreCheckpoint, onCancelTool, onOpenSubagentRun } = props;
  const { t, tn } = useI18n();
  const active = line.live ? todoStepActivePreview(line.lines, t) : null;
  // 完结的折叠行不带「N Tool / N Shell / N Write」计数尾巴（用户要求）；
  // live 中保留实时执行预览（正在写哪个文件 / 正在跑哪条命令）。
  const harness = buildTodoStartedHarnessModel(t("stream.todoStarted"), line.content, {
    meta: active ?? undefined,
    live: line.live,
  });
  // 步骤里有待审批卡时必须自动展开：审批卡被吸收进折叠行后，收起状态等于把
  // 审批藏起来（用户看不到要批什么）。决定落地后 pending 消失，details 收回。
  const pendingApproval = line.lines.some(
    (child) =>
      (child.kind === "approval" || child.kind === "tool-harness-pending" || child.kind === "tool-shell-pending") &&
      (child.tool.approval?.decision === "pending" || child.tool.state === "awaiting"),
  );

  // bundle 内的连续读取/搜索行同样要折成「Explore」组：归属制吸收发生在
  // groupFileExploreLines 之前，children 若不二次分组就会平铺成 22 个 Tool 行。
  const childBlocks = useMemo(
    () => groupFileExploreLines(line.lines, { flatExplore: false }),
    [line.lines],
  );

  // 步骤内没有任何「可见」内容且已完结时，不渲染折叠体。注意 lines.length===0
  // 不够：files-changed 在 StreamLineBody 里渲染为 null，只含它的 bundle 会得到
  // 一个"有子行但 body 全空"的折叠行（可见 chevron + 空白展开体）。
  const emptyBundle = !line.live && line.lines.every((child) => child.kind === "files-changed");

  // 结构必须与普通折叠行完全一致（details+summary），否则 chevron/Todo 图标
  // 会因缺少 summary 的 flex 布局而错位——只去掉可展开的 body，对齐全局复用。
  if (emptyBundle) {
    return (
      <details className="todo-step-bundle todo-step-bundle--empty">
        <summary className="todo-step-bundle-summary">
          {/* 空行无折叠体：箭头占位但字形不显示（visibility 保住宽高） */}
          <HarnessStreamRow
            model={buildTodoStartedHarnessModel(t("stream.todoStarted"), line.content, {})}
            shimmerName={false}
            className="todo-step-bundle-head"
            onPathContextMenu={openFilePathMenu}
          />
          <Icon name="chevron" size={12} className="chev stream-row-lead write-harness-chev" aria-hidden />
        </summary>
      </details>
    );
  }

  return (
    <details className={`todo-step-bundle${line.live ? " is-live" : ""}`} open={pendingApproval || undefined}>
      <summary className="todo-step-bundle-summary">
        <HarnessStreamRow
          model={harness}
          shimmerName={false}
          metaShimmer={line.live}
          className="todo-step-bundle-head"
          onPathContextMenu={openFilePathMenu}
        />
        <Icon name="chevron" size={12} className="chev stream-row-lead write-harness-chev" aria-hidden />
      </summary>
      <div className="todo-step-bundle-body">
        {childBlocks.map((block) =>
          block.kind === "file-explore" ? (
            <FileExploreGroup
              key={block.key}
              readCount={block.readCount}
              searchCount={block.searchCount}
              paths={block.paths}
              hasRead={block.hasRead}
              hasWrite={block.hasWrite}
              live={block.live}
              phaseLive={false}
              lines={block.lines}
              runId={runId}
              onApprove={onApprove}
              onOpenDiff={onOpenDiff}
              onOpenFile={onOpenFile}
              allRunItems={allRunItems}
            />
          ) : (
            <StreamLineBody
              key={block.line.key}
              line={block.line}
              runId={runId}
              terminal={terminal}
              runTodos={runTodos}
              allRunItems={allRunItems}
              reasoningCapable={reasoningCapable}
              todoPanelShownRef={todoPanelShownRef}
              shellExpandedDefault={shellExpandedDefault}
              onApprove={onApprove}
              onOpenDiff={onOpenDiff}
              onOpenFile={onOpenFile}
              onRestoreCheckpoint={onRestoreCheckpoint}
              onCancelTool={onCancelTool}
              onOpenSubagentRun={onOpenSubagentRun}
            />
          ),
        )}
      </div>
    </details>
  );
}

export function StreamLineBody({
  line,
  runId,
  terminal = false,
  runTodos,
  allRunItems,
  reasoningCapable,
  todoPanelShownRef,
  shellExpandedDefault = false,
  onApprove,
  onOpenDiff,
  onOpenFile,
  onRestoreCheckpoint,
  onCancelTool,
  onOpenSubagentRun,
}: StreamLineBodyProps) {
  const { t, tn } = useI18n();

  if (line.kind === "error") {
    // 只有能落到「设置」的那种才是用户要处理的错；其余（连接/RST、无动作）降为记录行，
    // 不再用告警色把一次自愈过的重连说成「运行失败」。
    const errorView = formatRunError(line.item.code, line.item.message);
    return (
      <RunErrorCard
        view={errorView}
        rawCode={line.item.code}
        muted={errorView.action !== "settings"}
      />
    );
  }

  if (line.kind === "todo-step-bundle") {
    return (
      <TodoStepBundleBlock
        line={line}
        runId={runId}
        terminal={terminal}
        runTodos={runTodos}
        allRunItems={allRunItems}
        reasoningCapable={reasoningCapable}
        todoPanelShownRef={todoPanelShownRef}
        shellExpandedDefault={shellExpandedDefault}
        onApprove={onApprove}
        onOpenDiff={onOpenDiff}
        onOpenFile={onOpenFile}
        onRestoreCheckpoint={onRestoreCheckpoint}
        onCancelTool={onCancelTool}
        onOpenSubagentRun={onOpenSubagentRun}
      />
    );
  }

  const toolFailureFooter = (toolLine: Extract<StreamLineData, { tool: ToolItem }>) => {
    if (!("failed" in toolLine) || !toolLine.failed || !toolLine.tool.output.trim() || skipInlineFailureOutput(toolLine)) return null;
    const display = formatToolFailureDisplay(toolLine.tool.output, toolLine.tool.toolName, t);
    return (
      <span className="activity-stream-error-body" title={display.fullOutput}>
        {display.detail ?? display.title}
      </span>
    );
  };

  if (line.kind === "todo-panel-anchor") {
    const todos =
      "tool" in line
        ? todosForUpdateToolPanel(line.tool, runTodos, allRunItems)
        : resolveTodoPanelRows(runTodos, allRunItems, line.startedTodo);
    return renderTodoPanelOnce(todos, terminal, todoPanelShownRef);
  }

  if (line.kind === "tool-shell-pending") {
    const approval = line.tool.approval;
    return (
      <div className="activity-stream-shell-block">
        <ShellHarnessBlock
          tool={line.tool}
          running={false}
          failed={false}
          defaultExpanded
          pendingApproval={
            approval
              ? {
                  runId,
                  approval,
                  onApprove,
                }
              : undefined
          }
        />
      </div>
    );
  }

  if (line.kind === "tool-harness-pending" || line.kind === "approval") {
    return (
      <div className="activity-stream-line activity-stream-tool-pending-wrap">
        <ToolHarnessPendingBlock tool={line.tool} runId={runId} onApprove={onApprove} />
      </div>
    );
  }

  if (line.kind === "desktop-live") {
    return (
      <DesktopLiveCard
        tool={line.tool}
        live={line.live}
        failed={line.failed}
        elapsedMs={line.elapsedMs}
        runId={runId}
        onApprove={onApprove}
      />
    );
  }

  if (line.kind === "subagent-control") {
    if (line.tool.toolName === "builtin:wait_subagent") {
      return (
        <WaitSubagentHarnessRow
          tool={line.tool}
          live={line.live}
          failed={line.failed}
          items={allRunItems}
          onOpen={onOpenSubagentRun}
        />
      );
    }
    return (
      <SubagentControlHarnessRow
        tool={line.tool}
        live={line.live}
        failed={line.failed}
        items={allRunItems}
        onOpen={onOpenSubagentRun}
      />
    );
  }

  if (line.kind === "reasoning") {
    return (
      <ThoughtDetailsBlock
        words={line.words}
        text={line.text}
        live={line.live}
        durationMs={line.durationMs}
        tn={tn}
        t={t}
        onOpenFile={onOpenFile}
      />
    );
  }

  if (line.kind === "interim") {
    // Mid-run assistant prose is *narration* — the model talking to the user between tool
    // calls — not its private thinking. Providers that separate the two mark it at the
    // protocol level (DeepSeek `reasoning_content`, Anthropic `thinking` block, Gemini
    // `thought` part), so on a model we know has a reasoning channel we must not relabel
    // prose as Think: the reasoning row already carries the thinking.
    //
    // Sniffing the text is the last resort, for models that cannot emit reasoning at all
    // (a non-thinking model writes its reasoning straight into `content`). There the
    // heuristic keeps long analysis prose from collapsing into a one-line Note.
    if (!reasoningCapable && isHeavyAssistantText(line.text)) {
      return (
        <ThoughtDetailsBlock
          words={line.words}
          text={line.text}
          live={line.live}
          t={t}
          tn={tn}
          onOpenFile={onOpenFile}
        />
      );
    }
    return <InterimNoteBlock text={line.text} live={line.live} onOpenFile={onOpenFile} />;
  }

  if (line.kind === "tool-wait") {
    const callId = line.tool.callId;
    return (
      <ShellHarnessBlock
        line={line}
        tool={line.tool}
        running
        failed={false}
        elapsedMs={line.elapsedMs}
        timeoutMs={parseShellTimeoutMs(line.tool.argumentsJson)}
        detail={line.detail}
        defaultExpanded
        onStop={onCancelTool ? () => onCancelTool(callId, "kill") : undefined}
        onRunInBackground={onCancelTool ? () => onCancelTool(callId, "background") : undefined}
      />
    );
  }

  if (line.kind === "tool-cmd") {
    return (
      <ShellHarnessBlock
        line={line}
        tool={line.tool}
        running={false}
        failed={line.failed}
        detail={line.detail}
        defaultExpanded={shellExpandedDefault}
      />
    );
  }

  if (line.kind === "tool-running") {
    // 上下文「取回」工具（read_cleared_result）单独走专用行：`call_id` 与取回字符数
    // 只能从入参/返回体解析，通用兜底行拿不到。
    if (isGatePullTool(line.tool.toolName)) {
      return (
        <GatePullHarnessRow tool={line.tool} live failed={false} onOpenFile={onOpenFile} />
      );
    }
    const cat = toolCategory(line.tool.toolName);
    if (cat === "read" || cat === "search" || cat === "mcp") {
      return (
        <div className="activity-stream-action-line">
          <ExploreStepLine line={line} onOpenFile={onOpenFile} t={t} compact allRunItems={allRunItems} />
        </div>
      );
    }
    const priorTools = allRunItems ? priorToolsBefore(allRunItems, line.tool) : undefined;
    const harness = buildHarnessStreamModel(line, t, { priorTools });
    if (harness) {
      return (
        <div className="activity-stream-action-line activity-stream-action-line--harness">
          <span className="stream-row-lead mode-harness-lead" aria-hidden />
          <HarnessStreamRow
            model={harness}
            onOpenPath={harness.path ? (p) => onOpenFile(p) : undefined}
            onPathContextMenu={openFilePathMenu}
          />
        </div>
      );
    }
    return (
      <div className="activity-stream-line activity-stream-running">
        <span className="spinner" aria-hidden />
        <span className={`activity-stream-action-title ${liveShimmerClass(true)}`.trim()}>{line.label}</span>
        {line.path ? (
          <button type="button" className="activity-stream-file" onClick={() => onOpenFile(line.path!)} onContextMenuCapture={(e) => { e.preventDefault(); e.stopPropagation(); openFilePathMenu(line.path!, e.clientX, e.clientY); }}>
            {line.detail}
          </button>
        ) : (
          line.detail && <span className="activity-stream-plain-detail">{line.detail}</span>
        )}
      </div>
    );
  }

  if (line.kind === "tool-write") {
    const pendingApproval =
      line.tool.state === "awaiting" || line.tool.approval?.decision === "pending";
    return (
      <div className="activity-stream-write-block">
        <WriteHarnessBlock
          line={line}
          runId={runId}
          failed={line.failed}
          pendingApproval={pendingApproval}
          onOpenFile={onOpenFile}
          onOpenDiff={onOpenDiff}
          onApprove={pendingApproval ? onApprove : undefined}
          approval={line.tool.approval}
        />
        {toolFailureFooter(line)}
      </div>
    );
  }

  if (line.kind === "files-changed") {
    return null;
  }

  // Context compaction — one quiet row, same harness skeleton as Think/Explore:
  // chevron lead column · icon column · Compact · 上下文压缩 · −69%（token 区间不展示）。
  if (line.kind === "compact") {
    const shrinkPct =
      line.beforeTokens > 0 ? Math.round((1 - line.afterTokens / line.beforeTokens) * 100) : 0;
    const stripped = line.strippedImages ?? 0;
    const downsampled = line.downsampledImages ?? 0;
    const paths = line.omittedImagePaths ?? [];
    const row = (
      <div className="activity-stream-action-line activity-stream-action-line--harness activity-stream-compact-line" role="note">
        <span className="stream-row-lead mode-harness-lead" aria-hidden />
        <HarnessStreamRow
          model={buildCompactHarnessModel(t("stream.compact"))}
          shimmerName={false}
          trailing={
            <>
              {stripped > 0 ? (
                <span className="activity-stream-compact-pill">
                  {t("stream.compact.imagesStripped").replace("{n}", String(stripped))}
                </span>
              ) : null}
              {downsampled > 0 ? (
                <span className="activity-stream-compact-pill">
                  {t("stream.compact.imagesDownsampled").replace("{n}", String(downsampled))}
                </span>
              ) : null}
              {shrinkPct > 0 ? (
                <span className="activity-stream-compact-pill">−{shrinkPct}%</span>
              ) : null}
            </>
          }
        />
      </div>
    );
    // 没有图参与压缩时保持原来那一行；有图才展开明细，把「还能回看」这件事摆到台面上。
    if (paths.length === 0) return row;
    return (
      <details className="activity-stream-memory-fold" key={line.key}>
        <summary>{row}</summary>
        <div className="activity-stream-memory-fold-body">
          <div className="activity-stream-memory-fold-text">{t("stream.compact.imagesHint")}</div>
          <div className="activity-stream-compact-paths">
            {paths.map((p) => (
              <button
                key={p}
                type="button"
                className="activity-stream-compact-path"
                title={p}
                onClick={() => onOpenFile(p)}
                onContextMenuCapture={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openFilePathMenu(p, e.clientX, e.clientY);
                }}
              >
                {p}
              </button>
            ))}
          </div>
        </div>
      </details>
    );
  }

  if (line.kind === "memory") {
    // Memory · 写入/删除/编辑记忆 — details 折叠：收起一行摘要，展开看写入的原文。
    // 结果（去重 / 移除 / 拒收）由摘要行 meta chip 表达（`memoryOutcomeMeta`），正文只有内容本身。
    const model = buildMemoryHarnessModel(line);
    return (
      <details className="activity-stream-memory-fold" key={line.key}>
        <summary className="activity-stream-action-line activity-stream-action-line--harness" role="note">
          <HarnessStreamRow model={model} shimmerName={false} onPathContextMenu={openFilePathMenu} />
          <Icon name="chevron" size={12} className="chev stream-row-lead" aria-hidden />
        </summary>
        {line.note ? (
          <div className="activity-stream-memory-fold-body">
            <div className="activity-stream-memory-fold-text">{line.note}</div>
          </div>
        ) : null}
      </details>
    );
  }

  if (line.kind === "todo-started") {
    // Bundled upstream in `bundleTodoStepLines`; keep flat fallback for tests / partial pipelines.
    const todoStartedModel = buildTodoStartedHarnessModel(t("stream.todoStarted"), truncate(line.content, 160));
    return (
      <div className="activity-stream-todo-started-harness" role="status" title={line.content}>
        <HarnessStreamRow model={todoStartedModel} shimmerName={false} onPathContextMenu={openFilePathMenu} />
      </div>
    );
  }

  if (line.kind === "todo-finished") {
    // 没有「开始待办」行的步骤（模型跳步 / 续跑里出场即完成）：补一条终态行，
    // 让卡片里的每一步在时间线上都有落点。
    const todoFinishedModel = buildTodoFinishedHarnessModel(
      t(line.status === "cancelled" ? "stream.todoCancelled" : "stream.todoFinished"),
      truncate(line.content, 160),
    );
    return (
      <div className="activity-stream-todo-finished-harness" role="status" title={line.content}>
        <HarnessStreamRow model={todoFinishedModel} shimmerName={false} onPathContextMenu={openFilePathMenu} />
      </div>
    );
  }

  if (line.kind === "tool-plain") {
    if (isGatePullTool(line.tool.toolName)) {
      return (
        <GatePullHarnessRow tool={line.tool} live={false} failed={line.failed} onOpenFile={onOpenFile} />
      );
    }
    const cat = toolCategory(line.tool.toolName);
    if (cat === "read" || cat === "search" || cat === "mcp") {
      return (
        <div
          className={`activity-stream-action-line${line.failed ? " failed" : ""}`}
        >
          <ExploreStepLine line={line} onOpenFile={onOpenFile} t={t} compact allRunItems={allRunItems} />
        </div>
      );
    }
    const priorToolsPlain = allRunItems ? priorToolsBefore(allRunItems, line.tool) : undefined;
    const harnessBase = buildHarnessStreamModel(line, t, { priorTools: priorToolsPlain });
    if (harnessBase) {
      const policyMeta = line.failed ? harnessPolicyDenyMeta(line.tool, { failed: true }, t) : {};
      const runTermMeta = line.failed ? harnessRunTerminatedToolMeta(line.tool, { failed: true }, t) : {};
      const harness = {
        ...harnessBase,
        meta: policyMeta.meta ?? runTermMeta.meta ?? harnessBase.meta,
        metaTone: policyMeta.metaTone ?? runTermMeta.metaTone ?? harnessBase.metaTone,
        metaTitle: policyMeta.metaTitle ?? runTermMeta.metaTitle,
        metaReasonClickable: policyMeta.metaReasonClickable ?? runTermMeta.metaReasonClickable,
      };
      return (
        <div className={`activity-stream-action-line activity-stream-action-line--harness${line.failed ? " failed" : ""}`}>
          <span className="stream-row-lead mode-harness-lead" aria-hidden />
          <div className="activity-stream-action-line-body">
            <HarnessStreamRow
              model={harness}
              failed={line.failed}
              onOpenPath={harness.path ? (p) => onOpenFile(p) : undefined}
            onPathContextMenu={openFilePathMenu}
            />
            {toolFailureFooter(line)}
          </div>
        </div>
      );
    }
  }

  return (
    <div
      className={`activity-stream-line activity-stream-plain ${line.faded ? "faded" : ""} ${line.failed ? "failed" : ""}`}
    >
      {line.failed ? <Icon name="x" size={11} className="fail" /> : line.faded ? <Icon name="check" size={11} className="ok" /> : null}
      <span className="activity-stream-action-title">{line.label}</span>
      {line.path ? (
        <button type="button" className="activity-stream-file" title={line.path} onClick={() => onOpenFile(line.path!)} onContextMenuCapture={(e) => { e.preventDefault(); e.stopPropagation(); openFilePathMenu(line.path!, e.clientX, e.clientY); }}>
          {line.detail}
        </button>
      ) : (
        line.detail && <span className="activity-stream-plain-detail">{line.detail}</span>
      )}
      {toolFailureFooter(line)}
    </div>
  );
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function truncate(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}
