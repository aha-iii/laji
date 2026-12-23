import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import type { ApprovalChoice, ModeSwitchChoice, PlanChoice, ToolCancelMode } from "@laji/client-core/shared/messages";
import type { QuestionsChoice } from "./QuestionsCard";
import { AUTO_MODEL_ID, type ConversationState, ModelOption, RunItem, RunView } from "@laji/client-core/shared/model";
import { isImagePath, parseReferenceFolderEntries, partitionExplicitPathsForDisplay, stripAttachmentMentions, stripReferenceFolders } from "@laji/client-core/shared/prompt";
import { desktopOutcomeLabel } from "../desktop-summary";
import { FileTypeBadge } from "./FileTypeBadge";
import { ForkSessionDialog } from "./ForkSessionDialog";
import {
  delegatedSubagentMirrorRuns,
  firstPendingQuestion,
  lastRestoredFromItems,
  normalizeConversationState,
  pendingApprovals,
  pendingPlans,
  rollupRunChanges,
  visibleRunsOf,
  visibleTimelineRuns,
} from "@laji/client-core/shared/reducer";
import { isTerminalStatus } from "@laji/client-core/shared/events";
import { initialProcessCollapsed } from "@laji/client-core/shared/process-collapse";
import { summarizeArgs, toolDisplayLabel } from "@laji/client-core/shared/args";
import { formatDateTime, formatDuration, formatRunStart, formatTokens, formatTokensExact, selectionRange, shortId } from "../format";
import { extractFileCommentsFromPrompt, formatCommentSnippet, parseLineRangeLabel } from "../file-comments";
import {
  addQuote,
  extractQuoteItemsFromPrompt,
  findQuoteRangeInConversation,
  hasQuoteSendHandler,
  locateQuoteInConversation,
  removeQuote,
  requestQuoteSend,
  updateQuoteComment,
  useQuotes,
  type QuoteItem,
} from "../quote-selection";
import { isBrowserOpenablePath } from "../browser-openable";
import { setFilePathMenuHandlers } from "./FilePathMenuBus";
import { buildAttachmentClipboard } from "../paste-attach";
import { blobFromUrl } from "../image-actions";
import { FilePathContextMenu } from "./FilePathContextMenu";
import { useI18n, type WebviewI18n } from "../i18n";
import { useUiStyle } from "../ui-style";
import { ApprovalCard } from "./ApprovalCard";
import { CheckpointRestoredNote } from "./CheckpointRestoredNote";
import { ContextCompactedNote } from "./ContextCompactedNote";
import { EventCard } from "./EventCard";
import { FilesChangedCard } from "./FilesChangedCard";
import { Icon } from "./Icon";
import { InlineImageCard } from "./InlineImageCard";
import { useImageHoverPreview } from "./useImageHoverPreview";
import { Markdown } from "./Markdown";
import { ModelFallbackNote } from "./ModelFallbackNote";
import { MediaRejectedNote } from "./MediaRejectedNote";
import { McpConnectorExcludedNote } from "./McpConnectorExcludedNote";
import { AnswerCard } from "./AnswerCard";
import { PlanCard, type OpenPlanPayload } from "./PlanCard";
import { QuestionsCard } from "./QuestionsCard";
import { groupRunItems, lastAssistantId } from "../group-run-items";
import { planApprovesWithExecution, resolveAgentPlanMerge } from "@laji/client-core/shared/plan-merge";
import { parsePlanTitle, resolvePlanBuildState } from "../run-activity";
import { resolveRunArtifacts, resolveRunFiles } from "../run-artifacts";
import { AgentPlanMergeSection } from "./AgentPlanMergeSection";
import {
  assistantIdsSuppressedForPlanWorkflow,
  buildTimelineSegments,
  isProtocolPlaceholderAssistantText,
  shouldShowFinalAnswer,
} from "../timeline-segments";
import { RunActivitySummary } from "./RunActivitySummary";
import { ActivityStreamFeed } from "./ActivityStreamFeed";
import { missingDecision } from "./decision-fallback";
import { SubagentCard } from "./SubagentCard";
import { TodoPanel } from "./TodoPanel";
import { pickTodoAnchorOwnerSegment, todoPanelAnchorSource } from "../todo-panel-data";
import { ToolCard } from "./ToolCard";
import { WorkPhaseBlock } from "./WorkPhaseBlock";
import { ReconnectingLine } from "./ReconnectingLine";
import { RunPreflightCard } from "./RunPreflightCard";
import { resolveRunPreflightPhase } from "@laji/client-core/shared/run-preflight";
import { formatRunErrorModelLabel, shouldShowModelOnError } from "@laji/client-core/shared/run-model-label";
import { RunErrorCard, StreamErrorActionsContext } from "./RunErrorCard";
import { formatRunError } from "../run-error-format";
import { hasPendingHistory, isRunAwaitingHistory } from "../history-arrival";
import { useDelayedFlag } from "../hooks/useDelayedFlag";
import { useRunMountWindow, type ConversationRenderMode } from "../hooks/useRunMountWindow";
import { visibleRunItemsForDisplay } from "../run-display";
import { hasReviewableChanges, isChangesRolledBack, StreamRunChanges } from "./StreamRunChanges";
import { RunArtifactsBlock } from "./RunArtifactsBlock";
import {
  buildContinueStreamBlocks,
  isBudgetPausedRun,
  isDaemonRestartedFailure,
  isSilentContinuePrompt,
  type ContinueStreamBlock,
  mergeContinueChainRun,
  runContinueReason,
} from "@laji/client-core/shared/run-continue";
import type { ConversationUsageSummary } from "@laji/client-core/shared/conversation-prefs";
import { shouldShowInChatUsageSummary } from "@laji/client-core/shared/conversation-prefs";
import { PauseHarnessTail } from "./PauseHarnessTail";
/** Stable React key for a stream segment (index alone remounts ActivityStreamFeed and drops rows). */
function streamSegmentKey(
  runId: string,
  items: RunItem[],
  segIdx: number,
  /** 裁剪窗口的锚点 id：尾部窗口头每追加一行就前移，拿它当 key 会让 feed 每行都重挂。 */
  anchorId?: string,
): string {
  if (anchorId !== undefined) return `${runId}-${anchorId}-${segIdx}`;
  const first = items[0];
  return first ? `${runId}-${first.id}` : `${runId}-stream-${segIdx}`;
}

export { visibleRunItemsForDisplay } from "../run-display";
export { RUN_ITEMS_WINDOW } from "../run-display";

/** 一个流片段在 DOM 里的完整 key（也用作「待办卡持有片段」的身份）。 */
function streamSegmentFullKey(
  runId: string,
  seg: { items: RunItem[] },
  segIdx: number,
  keySuffix: string,
  keyAnchor?: string,
): string {
  return `${keySuffix}-${streamSegmentKey(runId, seg.items, segIdx, keyAnchor)}`;
}

/**
 * Pause 行内的一句话原因（daemon 重启 / 流断开 / 网络…）。
 *
 * 只返回错误分类的短标题，不返回 `body`：正文里那句「可以直接继续往下跑」是操作说明，
 * 而完整错误文本曾经被折进下方的追加指示框，下一次「继续工作」就会把它当 prompt 再发一遍。
 */
function runInterruptionKey(run: RunView) {
  const view = run.error
    ? formatRunError(run.error.code, run.error.message)
    : run.streamError
      ? formatRunError("", run.streamError)
      : null;
  // 未分类错误只剩「运行失败」四个字，在 Pause 行里不构成原因，宁可不显。
  if (!view || view.titleKey === "run.error.generic.title") return null;
  return view.titleKey;
}

/**
 * Models observed to stream a protocol-level reasoning channel in this session, keyed by
 * picker id. Routing ids like `auto` carry no declared capability, so without this the
 * timeline would re-learn "does this model think out loud?" from scratch on every run.
 */
const reasoningObservedModels = new Set<string>();

/**
 * Resolve the run's model reasoning capability for the live `Think` placeholder and the
 * Think / Note split.
 *
 * Three levels, in order of authority:
 * 1. declared capability from the profile (`true` / `false`),
 * 2. a model already seen streaming reasoning this session (`true`),
 * 3. `undefined` = unknown (first run of an auto-routed model) → caller falls back to the
 *    per-run runtime signal.
 */
function resolveModelSupportsReasoning(
  models: readonly ModelOption[] | undefined,
  modelId: string | null,
): boolean | undefined {
  if (!modelId) return undefined;
  const declared = models?.length ? models.find((m) => m.id === modelId)?.supportsReasoning : undefined;
  if (declared !== undefined) return declared;
  return reasoningObservedModels.has(modelId) ? true : undefined;
}

/** Record a run that streamed reasoning, so later runs of the same model skip the guesswork. */
function noteObservedReasoning(modelId: string | null, items: readonly RunItem[]): void {
  if (!modelId || reasoningObservedModels.has(modelId)) return;
  if (items.some((it) => it.kind === "reasoning")) reasoningObservedModels.add(modelId);
}

export interface ConversationProps {
  /**
   * Host-deferred turns (lazy history: seeded but not requested yet). Their skeleton rows are not
   * "loading" — nobody asked for them — so they never get the slow-load hint.
   */
  deferredRunIds?: ReadonlySet<string>;
  conversation: ConversationState;
  workspaceName: string;
  /** Workspace for the file references carried in a copied prompt. */
  workspaceRoot?: string | null;
  daemonBlocked: boolean;
  /** Daemon link is being re-established; show inline status in active runs. */
  reconnecting?: boolean;
  /** The link is down because the engine process is being (re)started, not a stream retry. */
  engineStarting?: boolean;
  connectionDetail: string | null;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  onDecidePlan(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onOpenPlan?(payload: OpenPlanPayload): void;
  onDecideQuestions?(runId: string, callId: string, choice: QuestionsChoice, answer: string): void;
  /** Pending questions docked in Composer — hide duplicate card in timeline. */
  dockQuestionsCallId?: string | null;
  /** Pending mode switch docked in the attention dock — hide duplicate card in timeline. */
  dockModeSwitchCallId?: string | null;
  onDecideModeSwitch?(runId: string, callId: string, choice: ModeSwitchChoice): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string, line?: number, endLine?: number, openMode?: "diff" | "file"): void;
  /** Open a browser-viewable workspace file in the system browser. */
  onOpenInBrowser?(path: string): void;
  /** Copy a workspace file path (absolute when the host resolves it). */
  onCopyFilePath?(path: string): void;
  /** Show a workspace file in the OS file manager (Explorer / Finder). */
  onRevealInFolder?(path: string): void;
  onOpenRunReview?(runId: string, checkpointId: string, paths: string[], surface?: "panel" | "dialog"): void;
  /** 宿主有右栏产物页时传：消息里的产物条只做入口，点一下打开右栏并定位到该轮（再点一下收起）。 */
  onOpenArtifactsPanel?(runId: string): void;
  /** 右栏产物页此刻停在哪一轮（`null`/缺省 = 没开），页脚入口据此显示按下状态。 */
  artifactsPanelRunId?: string | null;
  /**
   * Workspace-relative paths that still exist on disk, used to hide file-change rows whose file
   * vanished (created then deleted inside the run). `undefined` = unknown, rows are kept.
   */
  livePaths?: ReadonlySet<string> | null;
  /** Load another run (plan continuation) via history replay. */
  onOpenRun(runId: string): void;
  /** Open a delegated child run in a modal overlay (parent session unchanged). */
  onOpenSubagentRun?(runId: string): void;
  /** Sidebar session root when the first turn is not yet materialized on the timeline. */
  sessionRootRunId?: string | null;
  sessionRootPrompt?: string | null;
  /** Parallel multitask side runs shown under the anchor run. */
  parallelRuns?: RunView[];
  mainRunId?: string | null;
  onOpenParallelTask?(runId: string): void;
  onCancelRun?(runId: string): void;
  onRestoreCheckpoint(runId: string, checkpointId: string): void;
  /** Stop one running command / move it to the background (CancelTool); the run continues. */
  onCancelTool?(runId: string, callId: string, mode: ToolCancelMode): void;
  onViewCompactionArchive?(compactionId: string): void;
  /** Restore engine link (recoverConnection); not a full process restart. */
  onRecoverConnection?(): void;
  /** Desktop: jump to model / API key settings. */
  onOpenSettings?(): void;
  /** Put prompt in composer (`edit`) or resend immediately (`retry`). */
  onReusePrompt?(payload: { text: string; mode?: string; modelId?: string; mediaPaths?: string[]; attachmentPaths?: string[]; action: "edit" | "retry" }): void;
  /**
   * 从本轮分叉：新开一条会话，本轮之前的对话与产物都带过去，本会话原样不动。
   * 不传时消息行不出现分叉入口（VS Code 扩展等复用方保持原样）。
   */
  onForkRun?(runId: string, opts?: { worktree: boolean }): void;
  /**
   * 当前工作区能不能开工作树（git 仓库）。缺省 `true`：不能开时主进程会回退到共用
   * 工作空间并提示，所以不传也不会错，只是省不了一次选错。
   */
  forkWorktreeAvailable?: boolean;
  /** Resume budget pause or resubscribe after stream interruption. */
  onContinueWorking?(runId: string, followUpText?: string, mediaPaths?: string[]): void;
  /**
   * 暂停尾行里的跟进框：暂存粘贴/拖入的文件（与主输入框同一个宿主调用）。
   * 不传时跟进框仍是纯文本。
   */
  onPasteAttach?(
    files: File[],
    origin?: "paste" | "drop",
    extraPaths?: string[],
  ): Promise<string[]>;
  onPasteAttachError?(message: string): void;
  onOpenAttachment?(path: string): void;
  loadAttachmentPreview?(path: string): Promise<string | null>;
  /** Desktop / host: resolve workspace file paths for inline images and video. */
  loadMedia?: (path: string) => Promise<string | null>;
  onOpenExternal?: (url: string) => void;
  /** Right-click on a chat code fence — host shows the browser / system / copy menu. */
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
  /** When to show token / duration footer under each run (desktop Conversation settings). */
  conversationUsageSummary?: ConversationUsageSummary;
  /** Memory（记忆写入/会话摘要）行开关；`false` = 隐藏。默认 true（桌面「对话」设置）。 */
  showMemoryRows?: boolean;
  /** 上下文压缩行开关；`false` = 隐藏。默认 true（桌面「对话」设置）。 */
  showCompactRows?: boolean;
  /**
   * 「默认收起过程」：跑完的轮次只显示结论，过程留一行「工作过程 · N 步」可点开。
   * 缺省 false —— VS Code 扩展不复用本开关时，行为与加这个设置之前完全一致。
   */
  processDefaultCollapsed?: boolean;
  /** 输入框上方收口 dock 与时间线的展开联动：宿主持有，dock 点开时还原该轮过程。 */
  processOverride?: { runId: string; value: boolean } | null;
  onProcessOverride?: (value: { runId: string; value: boolean }) => void;
  /** 最近这几轮保持展开（0 = 全部收起；缺省 1）。 */
  processKeepRecentTurns?: number;
  /**
   * 时间线渲染档。缺省 `full`：所有轮次都挂载，与加窗口化之前完全一致（VS Code 扩展复用本组件，
   * 不经此 prop 时不该改变它的行为）。`window` 把远端已结束轮换等高占位，`fold` 把它们折成一行摘要。
   */
  renderMode?: ConversationRenderMode;
  /** 窗口化判定需要滚动根来算视口邻近度；缺省时退化为 `full` 的观感。 */
  scrollRoot?: RefObject<HTMLElement | null>;
  /**
   * Composer model entries; used to resolve `RunMeta.modelId → supportsReasoning` so the stream
   * never shows the live `Think` placeholder for a model that cannot emit reasoning.
   */
  models?: readonly ModelOption[];
}

interface Props extends ConversationProps {}

/** 锚点气泡的直径与错位步长：同坐标的多条引用按此步长依次下移，避免互相盖住。 */
const QUOTE_ANCHOR_STEP = 22;
const QUOTE_ANCHOR_MAX_STACK = 8;

function QuoteAnchorsOverlay() {
  const { t } = useI18n();
  const quotes = useQuotes();
  const [anchors, setAnchors] = useState<Array<{ q: QuoteItem; idx: number; top: number; left: number }>>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (activeId && !quotes.some((q) => q.id === activeId)) {
      setActiveId(null);
      setDraft("");
    }
  }, [quotes, activeId]);

  useEffect(() => {
    if (activeId) {
      inputRef.current?.focus();
    }
  }, [activeId]);

  useEffect(() => {
    if (!activeId) return;
    const onMouseDown = (e: MouseEvent) => {
      if (popoverRef.current?.contains(e.target as Node)) return;
      if ((e.target as HTMLElement | null)?.closest?.(".nd-quote-anchor-bubble")) return;
      setActiveId(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setActiveId(null);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [activeId]);

  useEffect(() => {
    let rafId = 0;
    const cssAny = globalThis.CSS as unknown as {
      highlights?: { set(name: string, h: unknown): void; delete(name: string): void };
    };
    const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;

    const recompute = () => {
      rafId = 0;
      if (quotes.length === 0) {
        cssAny?.highlights?.delete("laji-quote-active");
        setAnchors((prev) => (prev.length === 0 ? prev : []));
        return;
      }
      const scroller = document.querySelector<HTMLElement>(".nd-conversation-scroll");
      const clipRect = scroller?.getBoundingClientRect() ?? {
        top: 0,
        bottom: window.innerHeight,
        left: 0,
        right: window.innerWidth,
      };
      const ranges: Range[] = [];
      const next: Array<{ q: QuoteItem; idx: number; top: number; left: number }> = [];

      quotes.forEach((q, idx) => {
        const range = findQuoteRangeInConversation(q.text, q.runId);
        if (!range) return;
        ranges.push(range);
        const rects = range.getClientRects();
        const anchorRect = rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect();
        if (anchorRect.width === 0 && anchorRect.height === 0) return;
        if (anchorRect.bottom < clipRect.top || anchorRect.top > clipRect.bottom) return;
        next.push({
          q,
          idx,
          top: anchorRect.top + anchorRect.height / 2 - 10,
          left: Math.min(clipRect.right - 26, Math.max(clipRect.left + 8, anchorRect.right + 4)),
        });
      });

      // 多条引用落在同一行（或选区右端都被钳到滚动区右缘）时算出的坐标完全相同，
      // 20px 的圆点会叠成一颗；这里按先后顺序把冲突项下移一个步长，每条都能看到自己的气泡。
      for (let i = 0; i < next.length; i++) {
        const anchor = next[i];
        if (!anchor) continue;
        for (let step = 0; step < QUOTE_ANCHOR_MAX_STACK; step++) {
          const collides = next
            .slice(0, i)
            .some(
              (other) =>
                Math.abs(other.top - anchor.top) < QUOTE_ANCHOR_STEP &&
                Math.abs(other.left - anchor.left) < QUOTE_ANCHOR_STEP,
            );
          if (!collides) break;
          anchor.top += QUOTE_ANCHOR_STEP;
        }
      }

      if (cssAny?.highlights && HighlightCtor) {
        if (ranges.length > 0) {
          try {
            cssAny.highlights.set("laji-quote-active", new HighlightCtor(...ranges));
          } catch {
            // ignore
          }
        } else {
          cssAny.highlights.delete("laji-quote-active");
        }
      }

      setAnchors(next);
    };

    const schedule = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(recompute);
    };

    schedule();
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      cssAny?.highlights?.delete("laji-quote-active");
    };
  }, [quotes]);

  if (anchors.length === 0) return null;

  const activeAnchor = activeId ? anchors.find((a) => a.q.id === activeId) : undefined;
  const canSendDirectly = hasQuoteSendHandler();

  return (
    <>
      {anchors.map(({ q, idx, top, left }) => (
        <button
          key={q.id}
          type="button"
          className={`nd-quote-anchor-bubble${activeId === q.id ? " is-active" : ""}`}
          style={{ top, left }}
          title={q.comment ? `#${idx + 1} ${q.comment}` : `#${idx + 1} ${q.text}`}
          aria-label={q.comment ? `#${idx + 1} ${q.comment}` : `#${idx + 1}`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => {
            if (activeId === q.id) {
              setActiveId(null);
            } else {
              setActiveId(q.id);
              setDraft(q.comment ?? "");
            }
          }}
        >
          <Icon name="message" size={11} />
        </button>
      ))}
      {activeAnchor ? (
        <div
          ref={popoverRef}
          className="nd-quote-popover"
          style={{
            top: Math.max(12, Math.min(window.innerHeight - 160, activeAnchor.top - 138 > 12 ? activeAnchor.top - 138 : activeAnchor.top + 28)),
            left: Math.min(Math.max(12, window.innerWidth - 312), Math.max(12, activeAnchor.left - 140)),
            width: 300,
          }}
          role="dialog"
          aria-label={t("quote.dialog")}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="nd-quote-popover-preview" title={activeAnchor.q.text}>
            {activeAnchor.q.text}
          </div>
          <textarea
            ref={inputRef}
            className="nd-quote-popover-input"
            placeholder={t("quote.placeholder")}
            rows={2}
            value={draft}
            onChange={(e) => {
              const val = e.target.value;
              setDraft(val);
              updateQuoteComment(activeAnchor.q.id, val);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                e.preventDefault();
                setActiveId(null);
                return;
              }
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                if (canSendDirectly) {
                  const item = { ...activeAnchor.q, ...(draft.trim() ? { comment: draft.trim() } : {}) };
                  void requestQuoteSend(item);
                  removeQuote(activeAnchor.q.id);
                  setActiveId(null);
                }
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                setActiveId(null);
              }
            }}
          />
          <div className="nd-quote-popover-actions">
            <button
              type="button"
              className="nd-quote-popover-btn is-danger"
              title={t("quote.remove")}
              aria-label={t("quote.remove")}
              onClick={() => {
                removeQuote(activeAnchor.q.id);
                setActiveId(null);
              }}
            >
              <Icon name="x" size={13} />
            </button>
            <button
              type="button"
              className="nd-quote-popover-btn"
              title={t("quote.save")}
              aria-label={t("quote.save")}
              onClick={() => setActiveId(null)}
            >
              <Icon name="check" size={14} />
            </button>
            {canSendDirectly ? (
              <button
                type="button"
                className="nd-quote-popover-btn is-send"
                title={t("quote.send")}
                aria-label={t("quote.sendAria")}
                onClick={() => {
                  const item = { ...activeAnchor.q, ...(draft.trim() ? { comment: draft.trim() } : {}) };
                  void requestQuoteSend(item);
                  removeQuote(activeAnchor.q.id);
                  setActiveId(null);
                }}
              >
                <Icon name="arrow-up" size={14} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

function QuoteSelectionPopup() {
  const { t } = useI18n();
  const [pop, setPop] = useState<{
    text: string;
    runId?: string;
    top: number;
    left: number;
    anchorCenterX: number;
  } | null>(null);
  const [editing, setEditing] = useState(false);
  const [comment, setComment] = useState("");
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const editingRef = useRef(false);
  editingRef.current = editing;

  const closePopup = useCallback(() => {
    setPop(null);
    setEditing(false);
    setComment("");
  }, []);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
    }
  }, [editing]);

  useEffect(() => {
    const updateFromSelection = (e: MouseEvent) => {
      if (editingRef.current) {
        if (popoverRef.current?.contains(e.target as Node)) return;
        closePopup();
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setPop(null);
        return;
      }
      const text = sel.toString().trim();
      if (text.length < 2) {
        setPop(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const node = range.commonAncestorContainer;
      const el = node instanceof HTMLElement ? node : node.parentElement;
      if (!el?.closest(".conversation")) {
        setPop(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setPop(null);
        return;
      }
      const runEl = el.closest("[data-run-id]");
      const runId = runEl?.getAttribute("data-run-id") ?? undefined;
      setPop({
        text,
        runId,
        top: Math.min(window.innerHeight - 48, Math.max(8, rect.bottom + 6)),
        left: Math.min(window.innerWidth - 200, Math.max(8, rect.left)),
        anchorCenterX: Math.min(window.innerWidth - 24, Math.max(24, rect.left + rect.width / 2)),
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (editingRef.current && e.key === "Escape") {
        e.preventDefault();
        closePopup();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "l") {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
        const text = sel.toString().trim();
        if (!text) return;
        const range = sel.getRangeAt(0);
        const node = range.commonAncestorContainer;
        const el = node instanceof HTMLElement ? node : node.parentElement;
        if (!el?.closest(".conversation")) return;
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        e.preventDefault();
        const runEl = el.closest("[data-run-id]");
        const runId = runEl?.getAttribute("data-run-id") ?? undefined;
        setPop({
          text,
          runId,
          top: Math.min(window.innerHeight - 48, Math.max(8, rect.bottom + 6)),
          left: Math.min(window.innerWidth - 200, Math.max(8, rect.left)),
          anchorCenterX: Math.min(window.innerWidth - 24, Math.max(24, rect.left + rect.width / 2)),
        });
        setEditing(true);
      }
    };

    const onScroll = () => {
      if (!editingRef.current) setPop(null);
    };
    const onMouseDownOutside = (e: MouseEvent) => {
      if (!editingRef.current) return;
      if (popoverRef.current?.contains(e.target as Node)) return;
      closePopup();
    };
    document.addEventListener("mouseup", updateFromSelection);
    document.addEventListener("mousedown", onMouseDownOutside);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mouseup", updateFromSelection);
      document.removeEventListener("mousedown", onMouseDownOutside);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [closePopup]);

  const handleSaveQuote = useCallback(() => {
    if (!pop) return;
    addQuote(pop.text, { comment, runId: pop.runId });
    window.getSelection()?.removeAllRanges();
    closePopup();
  }, [pop, comment, closePopup]);

  const handleSendNow = useCallback(() => {
    if (!pop) return;
    const item = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      text: pop.text.length > 1500 ? `${pop.text.slice(0, 1500)}…` : pop.text,
      ...(comment.trim() ? { comment: comment.trim() } : {}),
      ...(pop.runId ? { runId: pop.runId } : {}),
    };
    if (hasQuoteSendHandler()) {
      void requestQuoteSend(item);
    } else {
      addQuote(pop.text, { comment, runId: pop.runId });
    }
    window.getSelection()?.removeAllRanges();
    closePopup();
  }, [pop, comment, closePopup]);

  if (!pop) return null;

  if (editing) {
    const popWidth = 300;
    const popLeft = Math.min(
      Math.max(12, window.innerWidth - popWidth - 12),
      Math.max(12, pop.anchorCenterX - popWidth / 2),
    );
    const showAbove = pop.top > 180;
    const popTop = showAbove ? Math.max(12, pop.top - 148) : Math.min(window.innerHeight - 150, pop.top + 4);
    const canSendDirectly = hasQuoteSendHandler();

    return (
      <div
        ref={popoverRef}
        className="nd-quote-popover"
        style={{ top: popTop, left: popLeft, width: popWidth }}
        role="dialog"
        aria-label={t("quote.dialog")}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="nd-quote-popover-preview" title={pop.text}>
          {pop.text}
        </div>
        <textarea
          ref={inputRef}
          className="nd-quote-popover-input"
          placeholder={t("quote.placeholder")}
          rows={2}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              e.preventDefault();
              closePopup();
              return;
            }
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              handleSendNow();
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleSendNow();
            }
          }}
        />
        <div className="nd-quote-popover-actions">
          <button
            type="button"
            className="nd-quote-popover-btn"
            title={t("quote.save")}
            aria-label={t("quote.save")}
            onClick={handleSaveQuote}
          >
            <Icon name="check" size={14} />
          </button>
          {canSendDirectly ? (
            <button
              type="button"
              className="nd-quote-popover-btn is-send"
              title={t("quote.send")}
              aria-label={t("quote.sendAria")}
              onClick={handleSendNow}
            >
              <Icon name="arrow-up" size={14} />
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      className="nd-quote-selection-pill"
      style={{ top: pop.top, left: pop.left }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => setEditing(true)}
    >
      <span>Quote</span>
      <kbd>⌘L</kbd>
    </button>
  );
}

/**
 * 用户气泡正文：粘进来的 markdown 保留格式渲染，过长时收起到底部「显示更多」。
 *
 * 渲染降级：只有命中 markdown 语法特征才走渲染器 —— 渲染管犸 breaks=false，
 * 纯多行文字直接进会丢换行（软换行被并段），那种仍走原有的 pre-wrap 纯文本。
 */
const USER_MSG_MD_HINT =
  /(^|\n)[ \t]{0,3}(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```|~~~)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)|(^|\n)[^\n]*\|[^\n]*\|/;

/** 收起时限高：超过这个高度才出「显示更多」。 */
const USER_MSG_FOLD_MAX = 320;

export function UserMsgBody({ body, onOpenFile }: { body: string; onOpenFile?: (path: string) => void }) {
  const { t } = useI18n();
  const md = useMemo(() => USER_MSG_MD_HINT.test(body), [body]);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  /** null = 还没量过：先按收起渲染（限高对矮内容不可见），量完再定折叠是否可用。 */
  const [overflowing, setOverflowing] = useState<boolean | null>(null);
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const measure = () => setOverflowing(el.scrollHeight > USER_MSG_FOLD_MAX + 4);
    measure();
    // 字体/图片晚到会改高度，ResizeObserver 兑底重测。
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [body, md]);
  const folded = !expanded && overflowing !== false;
  return (
    <>
      <div className={`user-msg-body${md ? " user-msg-body-md" : ""}${folded ? " is-folded" : ""}`}>
        <div ref={contentRef} className={md ? "assistant-answer" : undefined}>
          {md ? <Markdown text={body} profile="interim" onOpenFile={onOpenFile} /> : body}
        </div>
      </div>
      {overflowing ? (
        <button
          type="button"
          className={`user-msg-body-toggle${expanded ? " is-open" : ""}`}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? t("msg.showLess") : t("msg.showMore")}
          <Icon name="chevron" size={12} />
        </button>
      ) : null}
    </>
  );
}

function SessionRootBanner({ prompt }: { prompt: string }) {
  const { t } = useI18n();
  const uiStyle = useUiStyle();
  return (
    <article className={`run run-completed ui-style-${uiStyle} run-stream session-root-banner`}>
      <div className="user-msg">
        <div className="user-msg-head">
          <div className="user-msg-meta">
            <span className="mode-pill">{t("multitask.list.primary")}</span>
          </div>
          <UserMsgBody body={stripReferenceFolders(prompt)} />
        </div>
      </div>
      <div className="assistant">
        <RunPreflightCard />
      </div>
    </article>
  );
}

function ConversationBase(props: Props) {
  const allRuns = useMemo(
    () => normalizeConversationState(props.conversation).runs,
    [props.conversation],
  );
  // Right-click on an inline file chip (`a.md-file-link`, string-template HTML
  // without React handlers): same menu as the file-changes card, scoped by extension.
  const [fileChipMenu, setFileChipMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  // Deep activity-stream rows open the same menu through the bus; supply the handlers here
  // (the conversation host already owns them as props).
  useEffect(() => {
    setFilePathMenuHandlers({
      onOpenFile: (path, openMode) => props.onOpenFile(path, undefined, undefined, openMode),
      onOpenInBrowser: props.onOpenInBrowser,
      onCopyFilePath: props.onCopyFilePath,
      onRevealInFolder: props.onRevealInFolder,
    });
    return () => setFilePathMenuHandlers(null);
  }, [props.onOpenFile, props.onOpenInBrowser, props.onCopyFilePath, props.onRevealInFolder]);
  useEffect(() => {
    const onCtx = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const chip = target?.closest<HTMLAnchorElement>("a.md-file-link");
      if (!chip) return;
      const path = chip.getAttribute("data-file-path");
      if (!path) return;
      e.preventDefault();
      setFileChipMenu({ x: e.clientX, y: e.clientY, path });
    };
    document.addEventListener("contextmenu", onCtx, true);
    return () => document.removeEventListener("contextmenu", onCtx, true);
  }, []);
  const visibleRuns = useMemo(() => visibleTimelineRuns(props.conversation), [props.conversation]);
  const renderMode: ConversationRenderMode = props.renderMode ?? "full";
  // 只依赖「轮次 id 列表 + 终态集合」的稳定输入：items 每批都变，不能让它触发窗口重算。
  const runIds = useMemo(() => visibleRuns.map((run) => run.runId), [visibleRuns]);
  const terminalRunIds = useMemo(() => {
    const set = new Set<string>();
    for (const run of visibleRuns) if (isTerminalStatus(run.status)) set.add(run.runId);
    return set;
  }, [visibleRuns]);
  // 带待决交互的轮次常驻：审批/计划/提问卡片没被答完就把它换成占位，用户就再也答不了了。
  const pendingInteractionRunIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of pendingApprovals(props.conversation)) set.add(p.runId);
    for (const p of pendingPlans(props.conversation)) set.add(p.runId);
    const question = firstPendingQuestion(props.conversation);
    if (question) set.add(question.runId);
    return set;
  }, [props.conversation]);
  const mountWindow = useRunMountWindow({
    scrollRoot: props.scrollRoot ?? NO_SCROLL_ROOT,
    runIds,
    mode: renderMode,
    terminalRunIds,
    pinned: pendingInteractionRunIds,
  });
  // `full` 直接在组件侧钉死「全部挂载」，不依赖 hook 状态：切档或切会话时不会因残留状态闪出占位。
  const mountedRunIds = useMemo(
    () => (renderMode === "full" ? new Set(runIds) : mountWindow.mounted),
    [renderMode, runIds, mountWindow.mounted],
  );
  const runs = allRuns;
  // Root placeholder only when the timeline is otherwise empty — if follow-ups
  // are already visible, the host is materializing the anchor turn in the background.
  const showRootBanner =
    props.sessionRootRunId !== null &&
    props.sessionRootRunId !== undefined &&
    props.sessionRootPrompt !== null &&
    props.sessionRootPrompt !== undefined &&
    props.sessionRootPrompt.trim() !== "" &&
    !runs.some((r) => r.runId === props.sessionRootRunId) &&
    visibleRuns.length === 0;

  if (visibleRuns.length === 0 && !showRootBanner) {
    return null;
  }
  return (
    <div className="conversation">
      <QuoteSelectionPopup />
      <QuoteAnchorsOverlay />
      {showRootBanner ? <SessionRootBanner prompt={props.sessionRootPrompt!} /> : null}
      {/*
        Lazy-history boundary. A zero-height marker sitting above the oldest loaded turn, so the
        scroll hook can observe "deferred turns start here" instead of watching `scrollTop` — a
        jump from the turn navigation or a slice landing above the viewport reaches this point
        without ever satisfying a scroll-offset test. With nothing deferred it is a no-op.
      */}
      <div className="conversation-history-boundary" data-history-boundary="" aria-hidden="true" />
      {visibleRuns.map((run, index) =>
        mountedRunIds.has(run.runId) ? (
          <MemoRunBlock
            key={run.runId}
            run={mergeContinueChainRun(run, runs)}
            registerRow={mountWindow.registerRow}
            {...props}
          />
        ) : renderMode === "fold" ? (
          <FoldedRunSummary
            key={run.runId}
            runId={run.runId}
            turn={index + 1}
            rows={run.items.length}
            onExpand={mountWindow.pin}
          />
        ) : (
          <RunMountPlaceholder key={run.runId} runId={run.runId} height={mountWindow.heightOf(run.runId)} />
        ),
      )}
      {fileChipMenu ? (
        <FilePathContextMenu
          x={fileChipMenu.x}
          y={fileChipMenu.y}
          showBrowser={isBrowserOpenablePath(fileChipMenu.path)}
          onOpenFile={(intent) => props.onOpenFile(fileChipMenu.path, undefined, undefined, intent)}
          onOpenInBrowser={
            props.onOpenInBrowser ? () => props.onOpenInBrowser?.(fileChipMenu.path) : undefined
          }
          onCopyPath={() => props.onCopyFilePath?.(fileChipMenu.path)}
          onRevealInFolder={
            props.onRevealInFolder ? () => props.onRevealInFolder?.(fileChipMenu.path) : undefined
          }
          onClose={() => setFileChipMenu(null)}
        />
      ) : null}
    </div>
  );
}

const EMPTY_DEFERRED_RUN_IDS: ReadonlySet<string> = new Set<string>();

/** 没有滚动根时的占位引用：hook 读不到它就不会做窗口化，等于全部挂载。 */
const NO_SCROLL_ROOT = { current: null } as RefObject<HTMLElement | null>;

/** 骨架行超过这么久还没被真实内容替换，就补一句文字说明。 */
const HISTORY_PENDING_HINT_MS = 2_000;

/**
 * 复制整轮提问时保留全部附件引用。HTML 携带 Laji 的附件信息和图片，
 * 文本与第一张图片分别写入标准剪贴板槽，供其他应用使用。
 */
async function writePromptToClipboard(
  text: string,
  paths: readonly string[],
  workspaceRoot?: string | null,
  loadMedia?: (path: string) => Promise<string | null>,
): Promise<boolean> {
  const clipboard = navigator.clipboard;
  if (!clipboard) return false;
  const dataUrls = loadMedia
    ? (await Promise.all(paths.filter(isImagePath).map((p) => loadMedia(p).catch(() => null)))).filter(
        (url): url is string => typeof url === "string" && url !== "",
      )
    : [];
  const payload = buildAttachmentClipboard(text, paths, dataUrls, workspaceRoot);
  const first = dataUrls[0];
  if (paths.length > 0 && clipboard.write && typeof ClipboardItem !== "undefined") {
    const types: Record<string, Blob> = {
      "text/plain": new Blob([payload.text], { type: "text/plain" }),
      "text/html": new Blob([payload.html], { type: "text/html" }),
    };
    if (first !== undefined) {
      const blob = await blobFromUrl(first).catch(() => null);
      if (blob?.type.startsWith("image/")) types[blob.type] = blob;
    }
    try {
      await clipboard.write([new ClipboardItem(types)]);
      return true;
    } catch {
      /* 宿主不支持混合写入时退回纯文本 */
    }
  }
  try {
    await clipboard.writeText(payload.text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Placeholder for a finished turn whose stored rows have not arrived. Two bars on purpose: a row of
 * unknown height flattens the transcript while it loads, and every row below it then shifts when the
 * content lands.
 *
 * `showHint` 是超时后才亮的那行「会话加载中」：两块灰条在慢加载里跟一块空白没有区别，用户看不出
 * 到底是在加载还是这条轮次本来就没有内容。
 */
function RunPendingRows({ showHint = false }: { showHint?: boolean }) {
  const { t } = useI18n();
  return (
    <>
      <div className="run-pending" data-run-pending="" aria-hidden="true">
        <div className="run-pending-line" />
        <div className="run-pending-line run-pending-line-short" />
      </div>
      {showHint ? (
        <div className="run-pending-hint" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>{t("session.loading")}</span>
        </div>
      ) : null}
    </>
  );
}

/**
 * 远端已结束轮次的窗口占位：与真实行等高、不可见、无文案，用户看到的间距与全部挂载时一致。
 * 仍带 `data-run-id`：`useDeferredRunLoader` 靠它把「行在这里」测量出来（否则这一轮永远不会被
 * 按需补回）。占位高度取自缓存；缓存缺失时上游不会卸载它，所以这里不会出现零高度的行。
 */
function RunMountPlaceholder({ runId, height }: { runId: string; height: number | undefined }) {
  return (
    <div
      className="run-placeholder"
      data-run-id={runId}
      aria-hidden="true"
      style={height !== undefined ? { height } : undefined}
    />
  );
}

/** fold 档：远端已结束轮次折成一行摘要，点击后该轮常驻（pin）。 */
function FoldedRunSummary({
  runId,
  turn,
  rows,
  onExpand,
}: {
  runId: string;
  turn: number;
  rows: number;
  onExpand(runId: string): void;
}) {
  const { t } = useI18n();
  return (
    <div className="run-fold" data-run-id={runId}>
      <button type="button" className="run-fold-button" onClick={() => onExpand(runId)}>
        {t("run.foldSummary", { turn, rows })}
      </button>
    </div>
  );
}

/**
 * 主时间线在弹层每帧更新时也必须“零成本”：子 agent 的 `subagentDetail` 帧只该重渲弹层，但宿主
 * 的 ChatView 每次都会重渲，于是整条会话时间线（元素树重建 + diff）也跟着重跑。实测：子 agent 流式
 * 期间父会话 900 行时主线程每 10s 被长任务占住 4.7s（父会话 30 行时只有 0.27s）。
 * props 未变则跳过，这一优化与弹层的帧率无关。
 *
 * 注：laji-agent 目前仍每帧重渲 ChatView 并传入新的回调，浅比较因而未命中；要让本 memo 生效，
 * 需先让 App → ChatView 的回调稳定（或把弹层数据从主 state 里拆出去）。
 */
export const Conversation = memo(ConversationBase);

/**
 * 时间线里**未变化的那一轮**不该被一次无关的帧重渲（弹层帧、另一条 run 的流式帧）。
 * `mergeContinueChainRun` 对无续跑链的轮返回原引用，所以 memo 能在 run 引用未变时命中。
 */
const MemoRunBlock = memo(RunBlock);

/**
 * 暂停折叠框的预览加载器。
 *
 * 折叠框只认 `loadAttachmentPreview`，而四个宿主（VS Code 面板 / 桌面端 / laji-editor / Agent 窗口）
 * 里两个 prop 指向同一个函数：漏传前者时，续跑后那排缩略图就退化成「无法预览图片」占位。
 * 编辑态走本地 blob 预览，所以发出去之前看不出来。兜底到同义的 `loadMedia`。
 */
export function resolveAttachmentPreviewLoader(
  loadAttachmentPreview?: (path: string) => Promise<string | null>,
  loadMedia?: (path: string) => Promise<string | null>,
): ((path: string) => Promise<string | null>) | undefined {
  return loadAttachmentPreview ?? loadMedia;
}

export function RunBlock({
  run,
  workspaceRoot,
  reconnecting = false,
  engineStarting = false,
  hideUserPrompt = false,
  onApprove,
  onDecidePlan,
  onOpenPlan,
  onDecideQuestions,
  dockQuestionsCallId = null,
  dockModeSwitchCallId = null,
  onDecideModeSwitch,
  onOpenDiff,
  onOpenFile,
  onOpenInBrowser,
  onCopyFilePath,
  onRevealInFolder,
  livePaths = null,
  onOpenRunReview,
  onOpenArtifactsPanel,
  artifactsPanelRunId = null,
  onOpenRun,
  onOpenSubagentRun,
  onRestoreCheckpoint,
  onCancelTool,
  onViewCompactionArchive,
  onReusePrompt,
  onForkRun,
  forkWorktreeAvailable = true,
  onOpenSettings,
  onRecoverConnection,
  onContinueWorking,
  onPasteAttach,
  onPasteAttachError,
  onOpenAttachment,
  loadAttachmentPreview,
  loadMedia,
  onOpenExternal,
  onCodeContextMenu,
  onCancelRun,
  conversation,
  conversationUsageSummary,
  showMemoryRows = true,
  showCompactRows = true,
  processDefaultCollapsed = false,
  processKeepRecentTurns = 1,
  processOverride: hostProcessOverride,
  onProcessOverride,
  models,
  deferredRunIds = EMPTY_DEFERRED_RUN_IDS,
  registerRow,
  streamRowBudget,
}: Props & {
  run: RunView;
  /** 仅子 agent 弹层传入：只渲染尾部这么多行（见下方 `rendered`）。缺省 = 不截断。 */
  streamRowBudget?: number;
  hideUserPrompt?: boolean;
  /** 窗口化挂钩：把本行元素交给 `useRunMountWindow` 测量/观察高度。缺省 = 不参与窗口化。 */
  registerRow?: (runId: string) => (el: HTMLElement | null) => void;
}) {
  const { t, tn } = useI18n();
  const uiStyle = useUiStyle();
  const allRuns = normalizeConversationState(conversation).runs;
  /**
   * 「默认收起过程」的倒数位置按**时间线渲染的轮**算：桌面会话的后续轮都是子轮
   * （`parentRunId` 指向前一轮），拿根 run 当「轮」会把多轮会话算成只有一轮 ——
   * 结果 `turnIndexFromEnd` 返回 `null`、每轮都不收（2026-10-11 修）。
   * 子 agent / 并行分支 / 合并续跑由 `visibleRunsOf` 滤掉，它们不单独成轮。
   */
  const turnRuns = useMemo(
    () => visibleRunsOf(normalizeConversationState(conversation).runs),
    [conversation],
  );
  const streamLayout = true;
  const streamErrorActions = { onOpenSettings, onRecoverConnection };
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  /**
   * 本轮收尾装饰（文件变更卡 + 用量条）的渲染门槛。
   *
   * 续跑段与锚点在**同一行**渲染（`mergeContinueChainRun`），而这两块挂在整行末尾：运行中也渲染的话，
   * 续跑段的实时行就压在上一段的收尾上面，看着像这一轮已经跑完了（口径：继续的时候这两块消失，等整轮
   * 结束再一起显示）。所以用量汇总设置里的「始终显示」也压不住运行中的轮次：它管的是各终态轮要不要显示。
   */
  const showClosingChrome = terminal;
  /**
   * 卡片的数据源：优先用 daemon 的结束汇总，拿不到时用时间线上的逐次写入行回滚一份。
   * 汇总事件（`files_changed is_summary=true`）在终态之后才发出，客户端可能收不到（实测
   * `RunView.changes` 为 null），那样「文件变更」卡片会整块丢失、回滚后只剩一行 note。
   * 只在终态才回滚：运行中保持原有节奏，不让逐次行把卡片提前拉起来。
   */
  const changes = useMemo(
    () => run.changes ?? (terminal ? rollupRunChanges(run.items) : null),
    [run.changes, run.items, terminal],
  );
  /**
   * 回滚回执同理：run 级的 `restored` 会在重建（缓存贴行、水位被贴回）里迷路，而时间线上的
   * `checkpointRestored` 行还在——不沉底它，重进会话就会从「已撤销」跳回未撤销。
   */
  const restored = useMemo(() => run.restored ?? lastRestoredFromItems(run.items), [run.restored, run.items]);
  const showReconnecting = reconnecting && !terminal;
  /**
   * 复用这轮提问（复制 / 重试 / 编辑）只依赖 `run.prompt`：重开会话贴回的历史行（`run.replay`）
   * 同样带着 prompt，以前拿它排除，刷新会话后整行动作直接消失。历史行的 prompt 也出自同一字段
   * （见 `displayPrompt`），所以三枚按钮在两类行上语义一致。
   */
  const canReuse = onReusePrompt !== undefined;
  /** 复制提问后的短暂反馈：图标切成对勾，1.2s 后复原（与「复制回答」同一手感）。 */
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  /** 气泡顶部那行 chip 的展开态：同时只开一个弹层，和 composer 上那行的手感一致。 */
  const [msgCtxOpen, setMsgCtxOpen] = useState<"refs" | "comments" | "quotes" | null>(null);
  const msgCtxRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (msgCtxOpen === null) return;
    const onDown = (event: MouseEvent) => {
      if (!msgCtxRef.current?.contains(event.target as Node)) setMsgCtxOpen(null);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [msgCtxOpen]);
  const sel = run.selection;
  const { filePaths: attachmentPaths } = partitionExplicitPathsForDisplay(run.explicitPaths);
  const imagePaths = attachmentPaths.filter(isImagePath);
  const filePaths = attachmentPaths.filter((p) => !isImagePath(p));
  const chipPaths = loadMedia ? filePaths : attachmentPaths;
  const attachmentPreview = resolveAttachmentPreviewLoader(loadAttachmentPreview, loadMedia);
  // The per-commit cost that matters: a session commits once per outbound event batch, and this
  // derivation walks every item of every turn on the timeline. Keyed on the item array, it is
  // skipped entirely for turns the current batch did not touch.
  const visible = useMemo(
    () => visibleRunItemsForDisplay(run.items, terminal).visible,
    [run.items, terminal],
  );
  /** 产物清单：与文件变更并列，同一个文件可以两边都出现。
   *  面板 tab「全部」= 产物 + 改动过的文件，页脚报同一个总数——
   *  以前这里只数产物，同一屏上「全部 4」和「产物 2」并排，读起来就是对不上。 */
  const artifacts = useMemo(
    () => resolveRunArtifacts(visible, run.runId, changes?.files ?? []),
    [visible, run.runId, changes],
  );
  const filesTouched = useMemo(
    () => resolveRunFiles(visible, run.runId, changes?.files ?? []).length,
    [visible, run.runId, changes],
  );
  const artifactTotal = artifacts.length + filesTouched;
  /** 产物入口并进轮次页脚：页脚在的宿主就不再为产物单独占一行。
   *  只有当页脚被设置关掉、或宿主没有右栏产物页时，才退回行内那一条。 */
  const artifactsInFooter =
    artifactTotal > 0 &&
    Boolean(onOpenArtifactsPanel) &&
    shouldShowInChatUsageSummary(conversationUsageSummary, terminal);
  // Idempotent session cache: lets the next run of this model know it has a reasoning channel
  // without waiting to see the first reasoning delta again.
  noteObservedReasoning(run.modelId, visible);
  const finalAssistantId = lastAssistantId(run.items);
  const planPendingInStream = visible.some((i) => i.kind === "plan" && i.decision === "pending");
  const planHarnessOwnsProse = run.mode === "plan" && !terminal && planPendingInStream;
  const showFinalAnswer =
    shouldShowFinalAnswer(run.items, finalAssistantId, terminal, run.mode, run.todos, run.status) &&
    !planHarnessOwnsProse;
  const streamThinkWait = run.mode != null && run.mode !== "ask";
  const suppressPlanAssistantIds = useMemo(
    () => assistantIdsSuppressedForPlanWorkflow(visible, run.mode),
    [visible, run.mode],
  );
  const todoPanelShownRef = useRef(false);
  useEffect(() => {
    todoPanelShownRef.current = false;
  }, [run.runId]);
  /**
   * 同一条预算的另一半：`renderUnits` → `renderItem` 这条支路渲染的是**不进活动流**的行
   *（`error` / `event` / `checkpointRestored` / 各种 note，活动流的 kind 表里没有它们），所以它也要
   * 按同一个 `streamRowBudget` 自尾部切 —— 否则这些行照样按全量渲染，首帧量还是常数不了。活动流那条
   * 支路见上面的 `streamBlocks`：两处边界都落在同一行（两边的行集都源自 `visible` 的同一段尾部）。
   *
   * 只裁掉**头部**，且不动 `run.items`：续跑链、文件变更卡、restored 等 run 级派生读的是完整
   * items（`allRuns`），因此不会被截断带出错误结论。
   */
  const rendered = useMemo(
    () =>
      streamRowBudget && visible.length > streamRowBudget
        ? visible.slice(visible.length - streamRowBudget)
        : visible,
    [visible, streamRowBudget],
  );
  const renderUnits = useMemo(() => groupRunItems(rendered), [rendered]);
  const wallMs = run.metrics?.wallMs ?? (run.endedAtMs ? run.endedAtMs - run.createdAtMs : 0);
  /**
   * H5 工作条：收起本轮的过程行。
   * 控件在任何终态都出现（之前用“无工具失败”当门槛，结果截图里根本没有收展入口）。
   *
   * 「默认收起过程」不能只在挂载那一次算：设置是**异步**到的（IPC 回来之前
   * `processDefaultCollapsed` 还是 undefined），懒加载下更早的轮次也可能比本轮晚进
   * `turnRuns`——那样初值会永远停在「展开」。改成派生 + 手动优先：用户一旦自己点过收展
   * （`processOverride`），之后不再被默认值覆写。
   *
   * 派生必须在 render 期算，不能挂载后用 effect 写回去：effect 版首帧一定会按「展开」
   * 渲染，paint 之后才塌成一行——读者先看到一整块过程行，然后它当场收起（「闪一下」），
   * 同时整块高度突降，把正在看的下方内容向上顶走。长会话懒加载时更早的轮次晚进
   * `turnRuns`，这条路径会被反复触发。
   *
   * override 宿主可上提（ChatView 的输入框上方收口 dock 与这里共用同一份），
   * 未上提时退回本组件自持（子 agent 弹层等单独用法）。 */
  const [localProcessOverride, setLocalProcessOverride] = useState<{
    runId: string;
    value: boolean;
  } | null>(null);
  const processOverride = onProcessOverride ? (hostProcessOverride ?? null) : localProcessOverride;
  const setProcessOverride = onProcessOverride ?? setLocalProcessOverride;
  const processCollapsed =
    processOverride?.runId === run.runId
      ? processOverride.value
      : initialProcessCollapsed(run, turnRuns, { processDefaultCollapsed, processKeepRecentTurns });
  const canCollapseProcess = terminal;
  const hideProcess = processCollapsed && canCollapseProcess;
  /** 收展过程与底部工作条共用 processOverride：两处入口互相跟随，都保留。 */
  const toggleProcess = () => setProcessOverride({ runId: run.runId, value: !processCollapsed });
  /**
   * 折叠态的 H 案（`docs/prototypes/harness-run-fold-styles.html:311`）：头行之外补一行「最后一步」，
   * 让时间线收起后读者仍知道这一轮停在哪。文案取时间线里最后一条工具行的标签——展开后同一行是
   * 同一句话，不另拼一套说法；只有思考没有工具行时退化成没有这一行。
   */
  const retryThisRun = canReuse
    ? () =>
        onReusePrompt!({ text: stripReferenceFolders(run.prompt), mode: run.mode ?? undefined, modelId: run.modelId ?? undefined, mediaPaths: imagePaths.length > 0 ? imagePaths : undefined, action: "retry" })
    : undefined;
  /**
   * 从这里分叉：宿主新开一条会话，本轮（含）之前的历史带过去，本会话原样不动。
   * 只给有结论的轮次入口：空回答、失败、正在跑的轮次没有可继承的东西。
   */
  const [forkOpen, setForkOpen] = useState(false);
  const forkThisRun =
    onForkRun && (run.status === "completed" || run.status === "cancelled")
    ? () => setForkOpen(true)
    : undefined;
  const runModelLabel = useMemo(
    () => (run.modelId && models ? models.find((mo) => mo.id === run.modelId)?.label : undefined),
    [models, run.modelId],
  );
  const noToolsFailure =
    run.status === "failed" &&
    run.items.some((i) => i.kind === "error" && (i.code === "no_tools" || i.message.includes("no_tools:")));
  const continueReason = runContinueReason(run, allRuns);
  const silentResumePrompt = isSilentContinuePrompt(run.prompt);
  /** 气泡下方动作行：复制/编辑要 onReusePrompt，收展过程只要终态，两者任一成立就出现。 */
  const haveMsgActions = (canReuse || canCollapseProcess) && !silentResumePrompt;
  const refFolders = useMemo(() => parseReferenceFolderEntries(run.prompt), [run.prompt]);
  const displayPrompt = silentResumePrompt
    ? ""
    : stripAttachmentMentions(refFolders.body.trim(), attachmentPaths);
  /** 气泡顶部那行 chip 的数据源：参考目录 / 批注 / 引号都只存在于 prompt 文本里，
   *  发送时由 composer 拼进去，历史行没有独立字段可以读。 */
  const parsedComments = useMemo(
    () => extractFileCommentsFromPrompt(displayPrompt),
    [displayPrompt],
  );
  const msgComments = parsedComments.comments;
  const parsedQuotes = useMemo(() => extractQuoteItemsFromPrompt(parsedComments.body), [parsedComments]);
  const msgQuotes = parsedQuotes.quotes;
  const msgRefDirs = refFolders.entries;
  const msgCommentGroups = useMemo(() => {
    const groups = new Map<string, (typeof msgComments)[number][]>();
    for (const c of msgComments) {
      const list = groups.get(c.path);
      if (list) list.push(c);
      else groups.set(c.path, [c]);
    }
    return [...groups];
  }, [msgComments]);
  const hasMsgContext = msgRefDirs.length > 0 || msgComments.length > 0 || msgQuotes.length > 0;
  const msgBody = parsedQuotes.body;
  const copyPrompt = () => {
    const text = displayPrompt || (attachmentPaths.length === 0 ? run.prompt : "");
    if (!text.trim() && attachmentPaths.length === 0) return;
    void writePromptToClipboard(text, attachmentPaths, workspaceRoot, loadMedia).then((ok) => {
      if (!ok) return;
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1200);
    });
  };
  const continueStreamBlocks = useMemo(
    () => buildContinueStreamBlocks(run.runId, visible, allRuns),
    [allRuns, run.runId, visible],
  );
  /**
   * 弹层首帧预算：只把**尾部**这么多行交给活动流渲染（`streamRowBudget`，只由 `RunDetailModal` 传入，
   * 打开时是 `readyRows = 400`）。
   *
   * 弹层的行来自上面 `continueStreamBlocks` 的 `items`，经 `buildTimelineSegments` 送进
   * `ActivityStreamFeed`；下面那份 `rendered` 只盖得到 `renderUnits` 支路，所以之前打开弹层依旧同步
   * 渲染整条时间线（实测约 220ms/1000 行）。这里从块尾部往回累加行数，只保留落在预算内的尾部块，
   * 最新的那个块再按剩余预算截尾（至少留一行）；越早的块整块丢弃。
   *
   * 只换「交给渲染的这份副本」：`run.items` / `visible` / `allRuns` 一律不动，续跑链、文件变更卡、
   * restored 等 run 级派生照旧读全量。`keyAnchor` 锚在裁剪前的块首行上，保证流式追加时 key 不跟着窗口头走。
   */
  const streamBlocks = useMemo<Array<ContinueStreamBlock & { keyAnchor?: string }>>(() => {
    if (!streamRowBudget || streamRowBudget <= 0) return continueStreamBlocks;
    let rows = 0;
    for (const block of continueStreamBlocks) if (block.kind === "stream") rows += block.items.length;
    // 行数已在预算内：原样返回（主时间线不传 budget，恒走这条，零开销）。
    if (rows <= streamRowBudget) return continueStreamBlocks;
    const kept: Array<ContinueStreamBlock & { keyAnchor?: string }> = [];
    let budget = streamRowBudget;
    for (let i = continueStreamBlocks.length - 1; i >= 0 && budget > 0; i -= 1) {
      const block = continueStreamBlocks[i]!;
      // Pause 尾行本身不占行数（它挂在块之间），跟着窗口一起留下。
      if (block.kind === "pause") {
        kept.push(block);
        continue;
      }
      if (block.items.length > budget) {
        kept.push({
          ...block,
          items: block.items.slice(block.items.length - budget),
          keyAnchor: block.items[0]?.id,
        });
        break;
      }
      budget -= block.items.length;
      kept.push(block);
    }
    kept.reverse();
    return kept;
  }, [continueStreamBlocks, streamRowBudget]);
  /** 收起态下唯一可见的「继续工作」入口：最近一个带未继续暂停的 checkpoint（与 Pause 尾行同一数据源）。 */
  const activePauseCheckpoint = useMemo(() => {
    for (let i = continueStreamBlocks.length - 1; i >= 0; i -= 1) {
      const block = continueStreamBlocks[i]!;
      if (block.kind === "pause" && block.checkpoint.active) return block.checkpoint;
    }
    return null;
  }, [continueStreamBlocks]);
  const subagentChildRuns = useMemo(
    () => delegatedSubagentMirrorRuns(run.runId, allRuns),
    [allRuns, run.runId],
  );
  const agentPlanMerge = run.mode !== "plan" ? resolveAgentPlanMerge(run, allRuns) : null;
  const planBuild = resolvePlanBuildState(run, allRuns);
  /**
   * 待办卡片兜底。
   *
   * `streamLayout` 恒为 true（见上方的 `const streamLayout = true`），旧的 `!streamLayout` 直出分支
   * 已成死代码 —— 活动流布局下 TodoPanel **只**由时间线锚点渲染。锚点有任何一环不成立
   *（工具行还停在 `awaiting`、被「默认收起过程」折叠、回放缺行、跨片段时首个锚点在别的段），
   * 整个 run 就一张卡片都没有，且 UI 完全静默。这里在轮末补一次，保证「有 todos 就一定看得到」。
   */
  const todoAnchor = useMemo(
    () => todoPanelAnchorSource(visible, planBuild?.todos),
    [visible, planBuild],
  );
  /** 收起过程时 PlanCard 一起隐身，此时优先用计划步骤保持与展开态一致。 */
  const fallbackTodos = run.todos.length > 0 ? run.todos : planBuild?.todos ?? [];
  const showTodoFallback =
    fallbackTodos.length > 0 && (hideProcess || todoAnchor === null);
  /**
   * 待办卡全轮只出一张。
   *
   * 流被 compaction / pause 切成多段时每段各是一个 `ActivityStreamFeed`，各自建一份锚点对象
   * （见 feed 里的 `chunkAnchor`），于是同一份 4/4 清单会在两段里各插一次卡 —— 现场就是
   * 「过程区一张、结论下面又一张一样的」。锚点持有权收到这里：只有**第一个**含待办锚点的
   * 片段出卡，其余片段整段抑制。
   */
  const todoAnchorOwnerKey = useMemo(() => {
    const segs: Array<{ key: string; items: RunItem[] }> = [];
    for (const block of streamBlocks) {
      if (block.kind !== "stream") continue;
      const blockSegments = buildTimelineSegments(block.items, finalAssistantId, showFinalAnswer, []);
      blockSegments.forEach((seg, segIdx) => {
        if (seg.kind !== "stream") return;
        segs.push({
          key: streamSegmentFullKey(run.runId, seg, segIdx, block.keySuffix, block.keyAnchor),
          items: seg.items,
        });
      });
    }
    return pickTodoAnchorOwnerSegment(segs);
  }, [streamBlocks, finalAssistantId, showFinalAnswer, run.runId]);
  const inlinePlanBuild = planBuild != null;
  const buildPlanTitle = planBuild?.title ?? null;
  const planExecuteAfterApprove = planApprovesWithExecution(run, allRuns);
  const preflightPhase =
    !showReconnecting && !terminal ? resolveRunPreflightPhase(run) : null;
  // A finished turn whose rows are still with the host: it is either deferred (lazy history has not
  // been asked for it yet) or on its way. Either way the row must not read as an empty answer.
  // 打开会话时这批历史还在路上：正在跑的那轮的实时占位（「思考中」/「规划下一步」）先不渲染。
  // 占位是 `live && !terminal` 合成的，跟行到没到无关，所以只能在渲染端按会话级信号拦；主机那边
  // 已经把按住期间的实时行一并压住了。历史整份到位后两者同一帧出现，看到的就是「一次成型」。
  const historyOpening = useMemo(() => hasPendingHistory(conversation), [conversation]);
  // 内容还没到位 = 终态 + 无行 + 无水位（`isRunAwaitingHistory`，见 history-arrival.ts）。
  // 这里**不能**用 `run.replay`：它标记的是来源（历史回放 / 本面板创建），一轮在本面板里跑完
  // 之后它永远是 `false`。而懒加载推迟与帧字节预算都会把终态轮次清成 `items: [], lastSeq: 0`，
  // 于是「非 replay + 无行」既不给占位也没有内容 —— 整轮从时间线上消失。判据改用终态。
  const runPendingRows = isRunAwaitingHistory(run) && !showReconnecting;
  // 行在路上（懒加载里尚未请求的轮次不算在路上），超时还没到就亮一行字。
  const historyPendingHint = useDelayedFlag(
    runPendingRows && !deferredRunIds.has(run.runId),
    HISTORY_PENDING_HINT_MS,
  );
  return (
    <article
      className={`run run-${run.status} ui-style-${uiStyle} run-stream`}
      data-run-id={run.runId}
      ref={registerRow?.(run.runId)}
    >
      {!hideUserPrompt ? (
      <>
      {/* 动作行挂在气泡外侧（下方）才是「悬停气泡下方显示」的口径；放进气泡内部时
          它只能靠 .user-msg 的 hover 显形，鼠标一下移就闪断。 */}
      {/* 气泡外面、上方那一行：与 composer 输入框上方那行同构（同一批 chip），
          但历史只读 —— 没有 ×，也没有下面的模型 / 发送操作区。 */}
      {hasMsgContext ? (
          <div className="user-msg-context" ref={msgCtxRef}>
            {msgComments.length > 0 ? (
              <div className="composer-comments-anchor">
                {msgCtxOpen === "comments" ? (
                  <div className="composer-comments-popover" role="dialog" aria-label="文件批注列表">
                    {msgCommentGroups.map(([filePath, list]) => {
                      const base = filePath.split(/[\\/]/).pop() || filePath;
                      return (
                        <div key={filePath} className="composer-comments-group">
                          <div className="composer-comments-file">
                            <button
                              type="button"
                              className="composer-comments-filename-btn"
                              title={filePath}
                              onClick={() => {
                                onOpenFile(filePath, undefined, undefined, "file");
                                setMsgCtxOpen(null);
                              }}
                            >
                              {base}
                            </button>
                            <span className="composer-comments-count">{list.length}</span>
                          </div>
                          {list.map((c, idx) => {
                            const { startLine, endLine } = parseLineRangeLabel(c.range);
                            const locate = () => {
                              onOpenFile(filePath, startLine, endLine);
                              setMsgCtxOpen(null);
                            };
                            const snippet = c.quote ? formatCommentSnippet(c.quote) : "";
                            return (
                              <div key={`${filePath}-${idx}`} className="composer-comments-item">
                                <div className="composer-comments-item-head">
                                  <button
                                    type="button"
                                    className="composer-comments-line composer-comments-locate"
                                    title={t("comment.locate")}
                                    onClick={locate}
                                  >
                                    {c.range}
                                  </button>
                                </div>
                                {snippet ? (
                                  <button
                                    type="button"
                                    className="composer-comments-snippet composer-comments-locate"
                                    title={t("comment.locate")}
                                    onClick={locate}
                                  >
                                    {snippet}
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="composer-comments-text composer-comments-locate"
                                  title={t("comment.locate")}
                                  onClick={locate}
                                >
                                  {c.comment}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                <div className="ctx-chip-wrap on composer-comments-chip">
                  <button
                    type="button"
                    className="ctx-chip-main"
                    aria-expanded={msgCtxOpen === "comments"}
                    onClick={() => setMsgCtxOpen((v) => (v === "comments" ? null : "comments"))}
                  >
                    <Icon name="message" size={11} /> {msgComments.length}{" "}
                    {msgComments.length === 1 ? "Comment" : "Comments"}
                  </button>
                </div>
              </div>
            ) : null}
            {msgQuotes.length > 0 ? (
              <div className="composer-comments-anchor">
                {msgCtxOpen === "quotes" ? (
                  <div className="composer-comments-popover" role="dialog" aria-label={t("quote.listAria")}>
                    {msgQuotes.map((q, idx) => (
                      <div key={idx} className="composer-comments-item">
                        <div className="composer-comments-item-head">
                          <span className="composer-comments-line">{`#${idx + 1}`}</span>
                        </div>
                        <button
                          type="button"
                          className="user-msg-quote-text user-msg-quote-text-btn"
                          title={t("quote.locate")}
                          onClick={() => {
                            locateQuoteInConversation(q.text, undefined, run.runId);
                            setMsgCtxOpen(null);
                          }}
                        >
                          {q.text}
                        </button>
                        {q.comment ? (
                          <div className="composer-quote-comment-display">{q.comment}</div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="ctx-chip-wrap on composer-comments-chip">
                  <button
                    type="button"
                    className="ctx-chip-main"
                    aria-expanded={msgCtxOpen === "quotes"}
                    onClick={() => setMsgCtxOpen((v) => (v === "quotes" ? null : "quotes"))}
                  >
                    {"❝"} {msgQuotes.length} {msgQuotes.length === 1 ? "Quote" : "Quotes"}
                  </button>
                </div>
              </div>
            ) : null}
            {msgRefDirs.length > 0 ? (
              <div className="composer-comments-anchor">
                {msgCtxOpen === "refs" ? (
                  <div className="composer-comments-popover" role="dialog" aria-label={t("composer.sandbox.dirs.head")}>
                    {msgRefDirs.map((dir) => (
                      <div key={dir.path} className="composer-comments-file">
                        <span className="composer-comments-filename" title={dir.path}>{dirTailLabel(dir.path)}</span>
                        {dir.mode ? (
                          <span className="composer-comments-line composer-comments-dir-mode">
                            {dir.mode === "write" ? t("composer.sandbox.dirs.write") : t("composer.sandbox.dirs.read")}
                          </span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="ctx-chip-wrap on composer-comments-chip">
                  <button
                    type="button"
                    className="ctx-chip-main"
                    aria-expanded={msgCtxOpen === "refs"}
                    onClick={() => setMsgCtxOpen((v) => (v === "refs" ? null : "refs"))}
                  >
                    <Icon name="folder" size={11} /> {msgRefDirs.length}{" "}
                    {msgRefDirs.length === 1 ? "Folder" : "Folders"}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      <div className={`user-msg${haveMsgActions ? " has-actions" : ""}`}>
        {imagePaths.length > 0 && loadMedia ? (
          <div className="user-msg-images">
            {imagePaths.map((p) => (
              <InlineImageCard key={p} path={p} loadPreview={loadMedia} onOpen={() => onOpenFile(p)} variant="message" />
            ))}
          </div>
        ) : null}
        {chipPaths.length > 0 ? (
          <div className="user-msg-attachments">
            {chipPaths.map((p) => (
              <UserFileChip key={p} path={p} onOpen={onOpenFile} loadPreview={attachmentPreview} />
            ))}
          </div>
        ) : null}
        {msgBody !== "" ? (
          <div className="user-msg-head">
            <UserMsgBody body={msgBody} onOpenFile={onOpenFile} />
          </div>
        ) : null}
        {(run.openFilesCount > 0 || sel) && (
          <div className="user-msg-meta">
            {sel && (
              <button className="file-chip" title={t("run.selection.title", { path: sel.path })} onClick={() => onOpenFile(sel.path)}>
                <Icon name="selection" size={11} /> {selectionRange(sel.startLine, sel.endLine)}
              </button>
            )}
            {run.openFilesCount > 0 && <span className="muted">{tn("run.openFiles", run.openFilesCount)}</span>}
            {run.replay && (
              <span className="muted">
                {t("run.replayed")} · {shortId(run.runId)}
              </span>
            )}
          </div>
        )}
      </div>
      {haveMsgActions ? (
        <div className="user-msg-actions">
          <span
            className="user-msg-started"
            title={t("run.startedAt", { time: formatDateTime(run.createdAtMs) })}
          >
            {formatRunStart(run.createdAtMs)}
          </span>
          {canCollapseProcess ? (
            <button
              type="button"
              className="user-msg-action user-msg-fold"
              data-tip={processCollapsed ? t("runWorkBar.expand") : t("runWorkBar.collapse")}
              aria-label={processCollapsed ? t("runWorkBar.expand") : t("runWorkBar.collapse")}
              aria-expanded={!processCollapsed}
              onClick={toggleProcess}
            >
              <Icon name="chevron" size={16} />
            </button>
          ) : null}
          {canReuse ? (
            <button
              type="button"
              className="user-msg-action"
              data-tip={copiedPrompt ? t("runWorkBar.copied") : t("run.copyPrompt")}
              aria-label={t("run.copyPrompt")}
              onClick={copyPrompt}
            >
              <Icon name={copiedPrompt ? "check" : "copy"} size={16} />
            </button>
          ) : null}
          {canReuse ? (
            <button
              type="button"
              className="user-msg-action"
              data-tip={t("run.editPrompt")}
              aria-label={t("run.editPrompt")}
              onClick={() => onReusePrompt!({ text: stripReferenceFolders(run.prompt), mode: run.mode ?? undefined, modelId: run.modelId ?? undefined, mediaPaths: imagePaths.length > 0 ? imagePaths : undefined, attachmentPaths, action: "edit" })}
            >
              <Icon name="pencil" size={16} />
            </button>
          ) : null}
        </div>
      ) : null}
      </>
      ) : null}

      {/* 豆包形态：收口条在各轮开头（提问行之后、正文之前），「工作过程 · N 次调用 · 耗时 ›」，
          点整块还原时间线。 */}
      {/* 收口条常驻：展开态也在（点它收起），点在「展开/收起」间切换，不消失。 */}
      {showClosingChrome ? (
        <RunProcessFold
          run={run}
          expanded={!hideProcess}
          onToggle={toggleProcess}
        />
      ) : null}

      {!streamLayout && <RunActivitySummary run={run} terminal={terminal} onOpenFile={onOpenFile} />}

      <div className="assistant">
        {showReconnecting && run.items.length === 0 && (
          <ReconnectingLine engineStarting={engineStarting} />
        )}
        {runPendingRows ? <RunPendingRows showHint={historyPendingHint} /> : null}
        {!showReconnecting && preflightPhase && !streamThinkWait ? <RunPreflightCard run={run} /> : null}
        {!streamLayout && !inlinePlanBuild && (
          <TodoPanel todos={run.todos} terminal={terminal} planTitle={buildPlanTitle} />
        )}
        {streamLayout &&
          streamBlocks.map((block, blockIdx) => {
            if (block.kind === "pause") {
              const cp = block.checkpoint;
              /** Pause 尾行属于「过程」：收起过程时它跟着一起隐（用户口径）。 */
              if (hideProcess) return null;
              const interruptedRun =
                cp.reason === "stream_interrupted"
                  ? allRuns.find((r) => r.runId === cp.resumeRunId)
                  : undefined;
              const interruptionKey = interruptedRun ? runInterruptionKey(interruptedRun) : null;
              return (
                <PauseHarnessTail
                  key={cp.id}
                  reason={cp.reason}
                  reasonDetail={interruptionKey ? t(interruptionKey) : undefined}
                  budget={cp.budget}
                  savedFollowUp={cp.savedFollowUp}
                  savedAttachments={cp.savedAttachments}
                  continued={cp.continued}
                  showContinueAction={cp.active && onContinueWorking !== undefined}
                  onPasteAttach={cp.active ? onPasteAttach : undefined}
                  onPasteAttachError={onPasteAttachError}
                  onOpenAttachment={onOpenAttachment}
                  loadAttachmentPreview={attachmentPreview}
                  onContinue={
                    cp.active && onContinueWorking
                      ? (followUpText, mediaPaths) => onContinueWorking(cp.resumeRunId, followUpText, mediaPaths)
                      : undefined
                  }
                />
              );
            }
            const blockSegments = buildTimelineSegments(
              block.items,
              finalAssistantId,
              showFinalAnswer,
              [],
            );
            const lastStreamBlockIdx = streamBlocks.reduce(
              (acc, b, i) => (b.kind === "stream" ? i : acc),
              -1,
            );
            const blockLive = !terminal && blockIdx === lastStreamBlockIdx;
            return blockSegments.map((seg, segIdx) => {
              if (seg.kind !== "stream") {
                return noToolsFailure ? null : (
                <AnswerCard
                  key={seg.item.id}
                  text={seg.item.text}
                  streaming={!terminal && visible[visible.length - 1]?.id === seg.item.id}
                  loadMedia={loadMedia}
                  onOpenExternal={onOpenExternal}
                  onOpenFile={onOpenFile}
                  onCodeContextMenu={onCodeContextMenu}
                />
                );
              }
              if (hideProcess) return null;
              const segKey = streamSegmentFullKey(run.runId, seg, segIdx, block.keySuffix, block.keyAnchor);
              return (
                <StreamErrorActionsContext.Provider value={streamErrorActions}>
                <ActivityStreamFeed
                  key={segKey}
                  suppressTodoPanel={todoAnchorOwnerKey !== null && segKey !== todoAnchorOwnerKey}
                  items={seg.items}
                  allRunItems={visible}
                  terminal={terminal}
                  live={blockLive}
                  historyOpening={historyOpening}
                  suppressDaemonRestartRow={continueReason === "stream_interrupted"}
                  finalAssistantId={finalAssistantId}
                  runMode={run.mode}
                  runStatus={run.status}
                  runId={run.runId}
                  modelSupportsReasoning={resolveModelSupportsReasoning(models, run.modelId)}
                  showMemoryRows={showMemoryRows}
                  showCompactRows={showCompactRows}
                  onApprove={onApprove}
                  onOpenDiff={onOpenDiff}
                  onOpenFile={onOpenFile}
                  onRestoreCheckpoint={(checkpointId) => onRestoreCheckpoint(run.runId, checkpointId)}
                  onCancelTool={onCancelTool ? (callId, mode) => onCancelTool(run.runId, callId, mode) : undefined}
                  onOpenRun={onOpenSubagentRun ?? onOpenRun}
                  onOpenSubagentRun={onOpenSubagentRun ?? onOpenRun}
                  onCancelSubagentRun={onCancelRun}
                  onDecidePlan={onDecidePlan}
                  onOpenPlan={onOpenPlan}
                  onDecideQuestions={onDecideQuestions}
                  hideQuestionsCallId={dockQuestionsCallId}
                  hideModeSwitchCallId={dockModeSwitchCallId}
                  suppressPlanAssistantIds={suppressPlanAssistantIds}
                  onDecideModeSwitch={onDecideModeSwitch}
                  planExecuteAfterApprove={planExecuteAfterApprove}
                  planTodos={planBuild?.todos}
                  planBuildTitle={buildPlanTitle}
                  planBuildTerminal={planBuild?.terminal}
                  runTodos={run.todos}
                  todoPanelShownRef={todoPanelShownRef}
                  subagentChildRuns={subagentChildRuns}
                  sessionRuns={allRuns}
                />
                </StreamErrorActionsContext.Provider>
              );
            });
          })}
        {agentPlanMerge ? (
          <AgentPlanMergeSection
            merge={agentPlanMerge}
            allRuns={allRuns}
            onApprove={onApprove}
            onDecidePlan={onDecidePlan}
            onOpenPlan={onOpenPlan}
            onDecideQuestions={onDecideQuestions}
            onDecideModeSwitch={onDecideModeSwitch}
            onOpenDiff={onOpenDiff}
            onOpenFile={onOpenFile}
            onRestoreCheckpoint={onRestoreCheckpoint}
            onCancelTool={onCancelTool}
            onOpenSubagentRun={onOpenSubagentRun ?? onOpenRun}
            onCancelRun={onCancelRun}
            loadMedia={loadMedia}
            onOpenExternal={onOpenExternal}
            onCodeContextMenu={onCodeContextMenu}
          />
        ) : null}
        {showTodoFallback ? (
          /* 兜底清单卡挂在答案气泡**之前**：它收口的是这一轮的步骤，不是结论的附注。
             挂到 renderUnits 之后（旧行为）时，收起过程的轮次里顺序会读成
             「结论 → 步骤卡 → 改动文件 → 展开过程」，用户看到的就是“卡片为什么在结论后”。 */
          <div className="activity-stream activity-stream-todo-panel">
            <TodoPanel todos={fallbackTodos} terminal={terminal} presentation="harness" />
          </div>
        ) : null}
        {renderUnits.map((unit, idx) => {
          if (unit.kind === "work-phase") {
            if (streamLayout) return null;
            const lastRunItem = run.items[run.items.length - 1];
            const isLastUnit = idx === renderUnits.length - 1;
            const live =
              !terminal &&
              isLastUnit &&
              lastRunItem !== undefined &&
              (lastRunItem.kind === "reasoning" ||
                // 推理段收口后、工具行到达前（模型在拼工具参数）这一阶段仍在跑，
                // WorkPhaseBlock 的 phase 级动画不该在空档里熄掉。
                lastRunItem.kind === "reasoningFinished" ||
                lastRunItem.kind === "tool" ||
                (lastRunItem.kind === "assistant" && lastRunItem.id !== finalAssistantId));
            return (
              <WorkPhaseBlock
                key={unit.id}
                segments={unit.segments}
                runId={run.runId}
                terminal={terminal}
                live={live}
                wallMs={terminal ? wallMs : undefined}
                onApprove={onApprove}
                onOpenDiff={onOpenDiff}
                onOpenFile={onOpenFile}
                onOpenInBrowser={onOpenInBrowser}
                onCopyFilePath={onCopyFilePath}
                onRevealInFolder={onRevealInFolder}
                loadMedia={loadMedia}
                onOpenExternal={onOpenExternal}
                onCodeContextMenu={onCodeContextMenu}
              />
            );
          }
          const lastVisibleItem = visible[visible.length - 1];
          const isLastItem = unit.item.id === lastVisibleItem?.id;
          return renderItem(unit.item, isLastItem);
        })}
        {(showReconnecting || (run.streamState === "reconnecting" && !terminal)) && run.items.length > 0 && (
          <ReconnectingLine
            attempt={run.streamState === "reconnecting" ? run.streamAttempt : null}
            max={run.streamState === "reconnecting" ? run.streamAttemptMax : null}
            engineStarting={engineStarting}
          />
        )}
        {terminal &&
          run.status === "failed" &&
          run.streamError &&
          continueReason !== "stream_interrupted" && (
          <RunStreamErrorCard
            run={run}
            code="stream_error"
            message={run.streamError}
            models={models}
            onOpenSettings={onOpenSettings}
            onReconnect={onRecoverConnection}
          />
        )}
        {showClosingChrome &&
          changes &&
          (hasReviewableChanges(changes.files, livePaths) ||
            isChangesRolledBack(changes.checkpointId, restored)) && (
          <div className="activity-stream activity-stream-run-changes">
          <StreamRunChanges
            runId={run.runId}
            files={changes.files}
            checkpointId={changes.checkpointId}
            terminal={terminal}
            canRestore={terminal}
            restored={restored}
            livePaths={livePaths}
            onOpenFile={onOpenFile}
            onOpenInBrowser={onOpenInBrowser}
            onCopyFilePath={onCopyFilePath}
            onRevealInFolder={onRevealInFolder}
            onOpenRunReview={onOpenRunReview}
            onRestore={(checkpointId) => onRestoreCheckpoint(run.runId, checkpointId)}
          />
          </div>
        )}
        {showClosingChrome && artifacts.length > 0 && !artifactsInFooter && (
          <div className="activity-stream activity-stream-run-artifacts">
            <RunArtifactsBlock
              artifacts={artifacts}
              onOpenPlan={
                onOpenPlan ? (payload) => onOpenPlan({ runId: run.runId, ...payload }) : undefined
              }
              onOpenFile={onOpenFile}
              onOpenArtifactsPanel={
                onOpenArtifactsPanel ? () => onOpenArtifactsPanel(run.runId) : undefined
              }
            />
          </div>
        )}
        {showClosingChrome && shouldShowInChatUsageSummary(conversationUsageSummary, terminal) ? (
          <RunFooter
            run={run}
            hideStreamError={continueReason === "stream_interrupted"}
            collapsed={processCollapsed}
            onToggleCollapse={
              canCollapseProcess && !hideProcess
                ? () => {
                    setProcessOverride({ runId: run.runId, value: !processCollapsed });
                  }
                : undefined
            }
            onContinuePaused={
              activePauseCheckpoint && onContinueWorking
                ? () =>
                    onContinueWorking(
                      activePauseCheckpoint.resumeRunId,
                      activePauseCheckpoint.savedFollowUp || undefined,
                    )
                : undefined
            }
            onRetry={retryThisRun}
            onFork={forkThisRun}
            modelLabel={runModelLabel}
            artifactCount={artifactTotal}
            onOpenArtifacts={
              onOpenArtifactsPanel ? () => onOpenArtifactsPanel(run.runId) : undefined
            }
            artifactsOpen={artifactsPanelRunId === run.runId}
          />
        ) : null}
        {forkOpen && onForkRun ? (
          <ForkSessionDialog
            worktreeAvailable={forkWorktreeAvailable}
            onClose={() => setForkOpen(false)}
            onStart={({ worktree }) => {
              setForkOpen(false);
              onForkRun(run.runId, { worktree });
            }}
          />
        ) : null}
      </div>
    </article>
  );

  function renderItem(item: RunItem, last: boolean) {
    switch (item.kind) {
      case "assistant": {
        if (streamLayout) return null;
        if (item.id !== finalAssistantId) return null;
        if (isProtocolPlaceholderAssistantText(item.text)) return null;
        const noToolsFailure =
          run.status === "failed" &&
          run.items.some((i) => i.kind === "error" && (i.code === "no_tools" || i.message.includes("no_tools:")));
        if (noToolsFailure) return null;
        return (
          <AnswerCard
            key={item.id}
            text={item.text}
            streaming={!terminal && last}
            loadMedia={loadMedia}
            onOpenExternal={onOpenExternal}
            onOpenFile={onOpenFile}
            onCodeContextMenu={onCodeContextMenu}
          />
        );
      }
      case "reasoning":
      case "tool":
        return null;
      case "approval":
        if (streamLayout) return null;
        return <ApprovalCard key={item.id} runId={run.runId} approval={item.approval} onApprove={onApprove} onOpenDiff={onOpenDiff} />;
      case "error":
        // 时间线自己渲这一条（按能不能落到「设置」分级），这里再叠一张卡就是重复。
        if (streamLayout) return null;
        // daemon 重启时新 daemon 把上一轮判死的记录。这一轮并没有发火：暂停行与“继续”已经
        // 表达了它，再压一张「运行失败」红卡只会让人以为出事了。
        if (isDaemonRestartedFailure(item.code, item.message)) return null;
        return (
          <RunStreamErrorCard
            key={item.id}
            run={run}
            code={item.code}
            message={item.message}
            models={models}
            onOpenSettings={onOpenSettings}
            onReconnect={onRecoverConnection}
          />
        );
      case "filesChanged":
        if (streamLayout) return null;
        return (
          <FilesChangedCard
            key={item.id}
            files={item.files}
            checkpointId={item.checkpointId}
            summary={false}
            canRestore={false}
            onOpenFile={onOpenFile}
            onOpenInBrowser={onOpenInBrowser}
            onCopyFilePath={onCopyFilePath}
            onRevealInFolder={onRevealInFolder}
          />
        );
      case "contextCompacted":
        if (streamLayout) return null;
        return <ContextCompactedNote key={item.id} item={item} onViewArchive={onViewCompactionArchive} />;
      case "checkpointRestored":
        // The summary card shows the restored state; the note only stands alone when there is no card.
        if (changes && changes.files.length > 0) return null;
        return <CheckpointRestoredNote key={item.id} item={item} onRestore={(cp) => onRestoreCheckpoint(run.runId, cp)} />;
      case "event":
        if (item.payloadName === "intent_routed") return null;
        return <EventCard key={item.id} item={item} />;
      case "questions":
        if (streamLayout) return null;
        return (
          <QuestionsCard
            key={item.id}
            runId={run.runId}
            item={item}
            onDecide={onDecideQuestions ?? missingDecision("onDecideQuestions")}
          />
        );
      case "modeSwitch":
        return null;
      case "plan":
        if (streamLayout) return null;
        return (
          <PlanCard
            key={item.id}
            runId={run.runId}
            item={item}
            executeAfterApprove={planExecuteAfterApprove}
            onDecide={onDecidePlan}
            onOpenPlan={onOpenPlan}
          />
        );
      case "subagent":
        if (streamLayout) return null;
        return (
          <SubagentCard
            key={item.id}
            item={item}
            parentRunId={run.runId}
            rowIndex={run.items.filter((entry) => entry.kind === "subagent").findIndex((entry) => entry.id === item.id)}
            onOpenRun={onOpenSubagentRun ?? onOpenRun}
            onCancelRun={onCancelRun}
          />
        );
      case "modelFallback":
        return <ModelFallbackNote key={item.id} item={item} />;
      case "mcpConnectorExcluded":
        return <McpConnectorExcludedNote key={item.id} item={item} />;
      case "mediaRejected":
        return <MediaRejectedNote key={item.id} item={item} />;
    }
  }
}

function RunStreamErrorCard({
  run,
  code,
  message,
  models,
  onOpenSettings,
  onReconnect,
}: {
  run: RunView;
  code: string;
  message: string;
  models?: readonly ModelOption[];
  onOpenSettings?(): void;
  onReconnect?(): void;
}) {
  const view = formatRunError(code, message);
  const resolveLabel = models?.length
    ? (id: string) => models.find((m) => m.id === id)?.label
    : undefined;
  const modelLabel = shouldShowModelOnError(code, view.titleKey) ? formatRunErrorModelLabel(run, resolveLabel) : null;
  return (
    <RunErrorCard
      view={view}
      rawCode={code}
      modelLabel={modelLabel}
      onOpenSettings={onOpenSettings}
      onReconnect={onReconnect}
    />
  );
}

/**
 * 定案 A + 常驻切换：跑完的轮次留一行左对齐字 `已完成 1m24s ›`（无分隔点），
 * 不带图标；步数不占行面，收进悬停提示。展开态也渲染，点击原地切换，
 * 条本身不消失；展开/收起入口与 RunFooter 的「收起过程」同一状态。
 * 时长拿不到（未落 metrics 且无 endedAtMs）时只显示状态文案。
 */
export function runProcessFoldLabel(run: RunView, t: WebviewI18n["t"]): string {
  if (run.status === "cancelled") return t("status.cancelled");
  const desktop = desktopOutcomeLabel(run.items, t);
  if (desktop) return desktop;
  if (isBudgetPausedRun(run)) return t("status.suspended");
  if (run.status === "failed") return t("status.failed");
  return t("status.completed");
}

export function RunProcessFold({
  run,
  expanded,
  onToggle,
}: {
  run: RunView;
  /** 当前时间线是否展开（true = 过程可见，点击收起）。 */
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const wall = run.metrics?.wallMs ?? (run.endedAtMs ? run.endedAtMs - run.createdAtMs : 0);
  const steps = run.items.reduce((n, item) => (item.kind === "tool" ? n + 1 : n), 0);
  // 分/秒在 i18n 里拼，避免中文界面出现 formatDuration 的「2m 14s」。
  const durationText =
    wall <= 0
      ? ""
      : wall < 1000
        ? t("runWorkBar.duration.ms", { ms: Math.round(wall) })
        : wall < 60_000
          ? t("runWorkBar.duration.sec", { s: Math.round(wall / 1000) })
          : t("runWorkBar.duration.minSec", {
              m: Math.floor(wall / 60_000),
              s: Math.floor((wall % 60_000) / 1000),
            });
  return (
    <button
      type="button"
      className={`run-fold-bar${expanded ? " run-fold-bar--open" : ""}`}
      aria-expanded={expanded}
      title={
        steps > 0
          ? `${t("runWorkBar.process")} · ${t(steps === 1 ? "run.tools.one" : "run.tools.other", { n: steps })}`
          : t("runWorkBar.expand.title")
      }
      onClick={onToggle}
    >
      <span className="run-fold-head">
        <span className="run-fold-main">{runProcessFoldLabel(run, t)}</span>
        {durationText !== "" ? (
          <span className="run-fold-meta">{durationText}</span>
        ) : null}
        <Icon name="chevron" size={12} className="run-fold-chev run-fold-chev--tail" />
      </span>
    </button>
  );
}

function RunFooter({
  run,
  hideStreamError = false,
  collapsed = false,
  onToggleCollapse,
  onContinuePaused,
  onRetry,
  onFork,
  modelLabel,
  artifactCount = 0,
  fileCount = 0,
  onOpenArtifacts,
  artifactsOpen = false,
}: {
  run: RunView;
  hideStreamError?: boolean;
  /** H5 work bar: current timeline-collapsed state (chevron renders only with `onToggleCollapse`). */
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  /** 收起态下的「继续工作」入口（只在 collapsed 时渲染）：展开态由 Pause 尾行自带，不重复。 */
  onContinuePaused?: () => void;
  /** 重跑本轮的 prompt（= `onReusePrompt(action: "retry")`）。 */
  onRetry?: () => void;
  /** 从本轮分叉（新开一条会话，本轮历史带过去，本会话不动）。 */
  onFork?: () => void;
  /** 本轮**产物**个数（能被打开、能拿走的东西）。不含改过的文件。 */
  artifactCount?: number;
  /** 本轮改动过的文件数。只在没有产物时拿来当代入口：那 3 个 `.tsx` 不是产物，
   *  以前它们被加进 `artifactCount`，页脚就写成「产物 3」而右栏一个都不列。 */
  fileCount?: number;
  /** 打开右栏产物页并定位到本轮（再点一下收起）。 */
  onOpenArtifacts?: () => void;
  /** 右栏产物页正停在本轮：入口画成按下态，告诉用户「再点一下就是收起」。 */
  artifactsOpen?: boolean;
  /** Display label for `run.modelId` (falls back to the raw id). */
  modelLabel?: string;
}) {
  const { t } = useI18n();
  const m = run.metrics;
  const wall = m?.wallMs ?? (run.endedAtMs ? run.endedAtMs - run.createdAtMs : 0);
  const hasTokens = Boolean(m && (m.inputTokens > 0 || m.outputTokens > 0));
  const showWall = wall > 0;
  const [menuOpen, setMenuOpen] = useState(false);
  /** 「⋯」下拉的宿主节点：菜单弹出后点这以外任何地方都该关掉它。 */
  const moreRef = useRef<HTMLSpanElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const [copied, setCopied] = useState(false);
  /** 「⋯」菜单里的复制（复制消息 ID 等）用自己的反馈落点：不能点亮「复制回答」那个图标。 */
  const [copiedMenu, setCopiedMenu] = useState(false);
  /** 产物本身就是一轮的收尾信息：哪怕没有 token/耗时，只要交了东西，这行就不能消失。 */
  /** 入口只在真的交了东西时出现；只有代码改动时入口标签是「变更 N」，不是「产物 N」。 */
  const showDelivered = artifactCount > 0;
  const showArtifacts = (artifactCount > 0 || fileCount > 0) && Boolean(onOpenArtifacts);
  useEffect(() => {
    // 菜单是就地弹出的浮层，没有遮罩：只有「再点按钮 / 选菜单项」能关它，点页面别处就留一个
    // 悬空的面板。文档级 pointerdown（捕获相位）兜住外部点击，Escape 也放宽到整页——焦点此时
    // 可能已经不在这一行里。
    if (!menuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const host = moreRef.current;
      if (host && ev.target instanceof Node && host.contains(ev.target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      setMenuOpen(false);
      moreBtnRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);
  if (!hasTokens && !showWall && (!run.streamError || hideStreamError) && !showArtifacts) return null;

  const cachePct =
    m && m.cacheReadTokens > 0 && m.inputTokens > 0
      ? Math.round((m.cacheReadTokens / m.inputTokens) * 100)
      : 0;
  const cacheTooltip =
    m && m.cacheReadTokens > 0 ? t("run.metrics.cache", { n: formatTokensExact(m.cacheReadTokens), pct: cachePct }) : "";
  const durationPart = showWall ? t("run.metrics.durationPart", { duration: formatDuration(wall) }) : "";
  const groupTooltip =
    hasTokens && m
      ? t("run.metrics.tooltip", {
          input: formatTokensExact(m.inputTokens),
          output: formatTokensExact(m.outputTokens),
          cache: cacheTooltip,
          duration: durationPart,
        })
      : showWall
        ? t("run.metrics.wallTitle", { duration: formatDuration(wall) })
        : "";

  const costUsd = m && m.costUsdMicros > 0 ? m.costUsdMicros / 1_000_000 : 0;
  const profile = m?.profile?.trim() ?? "";
  // auto 档：用户选的是「智能路由」，不展示实际落到的 profile（否则会读成「auto-deepseek… (auto)」）。
  // profile 前缀兼容旧会话：早先的 auto 档把 `auto-…` 直接写进了 modelId。
  const isAuto = run.modelId === AUTO_MODEL_ID || profile.startsWith("auto-");
  // 显示名（models 里的 label，如「OpenCode Go / deepseek-v4-flash」）优先；原始 profile id 只做
  // 兜底与悬停提示——它是内部路由名，读者不关心。
  const modelDisplay = (modelLabel ?? "").trim();
  const modelLine = isAuto
    ? AUTO_MODEL_ID
    : modelDisplay !== ""
      ? modelDisplay
      : profile !== ""
        ? profile
        : (run.modelId ?? "");
  const answerText = (() => {
    for (let i = run.items.length - 1; i >= 0; i -= 1) {
      const item = run.items[i];
      if (item.kind === "assistant" && item.text.trim() !== "") return item.text;
    }
    return "";
  })();
  /** 复制成功后闪 1.2s；`flash` 决定反馈落在哪个按钮上（默认「复制回答」）。 */
  const copyText = (text: string, flash: (v: boolean) => void = setCopied) => {
    if (text.trim() === "") return;
    const write = navigator.clipboard?.writeText(text);
    if (!write) return;
    void write
      .then(() => {
        flash(true);
        window.setTimeout(() => flash(false), 1200);
      })
      .catch(() => {
        /* 剪贴板被拒（非安全上下文 / 用户拒绝）时静默失败，不打断阅读 */
      });
  };
  /** 导出本轮为 Markdown 文件（浏览器下载；宿主若禁用下载则不触发）。 */
  const exportMarkdown = () => {
    const title = run.prompt.split("\n")[0]?.trim() ?? "";
    const lines: string[] = [`# ${title !== "" ? title : t("runWorkBar.export")}`, ""];
    for (const item of run.items) {
      if (item.kind === "assistant" && item.text.trim() !== "") {
        lines.push(item.text.trim(), "");
      } else if (item.kind === "tool") {
        const mark = item.state === "ok" ? "✓" : item.state === "failed" ? "✗" : "…";
        /** 导出给外部看：用 i18n 显示名（跟随设置里的语言），不写内置 id，如 `builtin:read_file`。 */
        const label = toolDisplayLabel(item.toolName, t);
        const detail = summarizeArgs(item.toolName, item.argumentsJson).trim();
        lines.push(`- ${mark} ${detail !== "" ? `${label} · ${detail}` : label}`);
      }
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `laji-run-${run.runId.slice(0, 8)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="run-work-bar"
      role="toolbar"
      aria-label={t("runWorkBar.process")}
    >
      {/* 参照图式扁平行：动作图标在左、用量/模型在右，没有标题、没有分隔竖线 */}
      <span className="run-work-actions">
        {onToggleCollapse ? (
          <button
            type="button"
            className="run-work-act run-work-collapse"
            aria-expanded={!collapsed}
            aria-label={collapsed ? t("runWorkBar.expand") : t("runWorkBar.collapse")}
            title={collapsed ? t("runWorkBar.expand.title") : t("runWorkBar.collapse.title")}
            onClick={onToggleCollapse}
          >
            <Icon name="chevron" size={14} />
          </button>
        ) : null}
        {collapsed && onContinuePaused ? (
          <button
            type="button"
            className="run-work-continue"
            title={t("continueWorking.action")}
            aria-label={t("continueWorking.action")}
            onClick={onContinuePaused}
          >
            {t("continueWorking.action")}
          </button>
        ) : null}
        <button
          type="button"
          className="run-work-act"
          disabled={answerText === ""}
          title={copied ? t("runWorkBar.copied") : t("runWorkBar.copyAnswer")}
          aria-label={t("runWorkBar.copyAnswer")}
          onClick={() => copyText(answerText)}
        >
          <Icon name={copied ? "check" : "copy"} size={14} />
        </button>
        {onFork ? (
          <button
            type="button"
            className="run-work-act"
            title={t("runWorkBar.fork.title")}
            aria-label={t("runWorkBar.fork")}
            onClick={onFork}
          >
            <Icon name="branch" size={14} />
          </button>
        ) : null}
        {onRetry ? (
          <button
            type="button"
            className="run-work-act"
            title={t("runWorkBar.retry")}
            aria-label={t("runWorkBar.retry")}
            onClick={onRetry}
          >
            <Icon name="refresh" size={14} />
          </button>
        ) : null}
        <span className="run-work-more" ref={moreRef}>
          <button
            type="button"
            ref={moreBtnRef}
            className="run-work-act"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title={copiedMenu ? t("runWorkBar.copied") : t("runWorkBar.more")}
            aria-label={t("runWorkBar.more")}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <Icon name={copiedMenu ? "check" : "more"} size={14} />
          </button>
          {menuOpen ? (
            <div className="run-work-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                className="run-work-menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  copyText(run.runId, setCopiedMenu);
                }}
              >
                <Icon name="copy" size={12} className="run-work-menu-icon" />
                {t("runWorkBar.copyMessageId")}
              </button>
              <button
                type="button"
                role="menuitem"
                className="run-work-menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  exportMarkdown();
                }}
              >
                <Icon name="download" size={12} className="run-work-menu-icon" />
                {t("runWorkBar.export")}
              </button>
            </div>
          ) : null}
        </span>
      </span>
      <span className="run-work-meta">
        {showArtifacts ? (
          <button
            type="button"
            className="run-work-artifacts"
            title={t(artifactsOpen ? "artifacts.closeHint" : "artifacts.chipHint")}
            aria-label={t(artifactsOpen ? "artifacts.closeHint" : "artifacts.openInPanel")}
            aria-pressed={artifactsOpen}
            onClick={onOpenArtifacts}
          >
            <Icon name="artifacts" size={12} />
            {t(showDelivered ? "artifacts.title" : "files.changed")}
            <span className="run-work-artifacts-count">{showDelivered ? artifactCount : fileCount}</span>
          </button>
        ) : null}
        {hasTokens && m ? (
          <span className="run-usage-total" tabIndex={0} title={groupTooltip}>
            <Icon name="diamond" size={12} className="run-usage-glyph" />
            <strong>{formatTokens(m.inputTokens + m.outputTokens)}</strong>
            <span className="run-usage-pop" role="tooltip">
              {m.inputTokens > 0 ? (
                <span className="run-usage-row run-usage-row--in">
                  <span className="run-metric-icon" aria-hidden="true">
                    ↓
                  </span>
                  {t("run.metrics.inLabel")}
                  <strong>{formatTokens(m.inputTokens)}</strong>
                  <em>{formatTokensExact(m.inputTokens)}</em>
                </span>
              ) : null}
              {m.outputTokens > 0 ? (
                <span className="run-usage-row run-usage-row--out">
                  <span className="run-metric-icon" aria-hidden="true">
                    ↑
                  </span>
                  {t("run.metrics.outLabel")}
                  <strong>{formatTokens(m.outputTokens)}</strong>
                  <em>{formatTokensExact(m.outputTokens)}</em>
                </span>
              ) : null}
              {m.cacheReadTokens > 0 ? (
                <span className="run-usage-row run-usage-row--cache">
                  <span className="run-metric-icon" aria-hidden="true">
                    ⚡
                  </span>
                  {t("run.metrics.cacheLabel")}
                  {cachePct > 0 ? (
                    <span className="run-usage-pct">{cachePct}%</span>
                  ) : null}
                  <strong>{formatTokens(m.cacheReadTokens)}</strong>
                  <em>{formatTokensExact(m.cacheReadTokens)}</em>
                </span>
              ) : null}
            </span>
          </span>
        ) : null}
        {modelLine !== "" ? (
          <>
            {(m && (m.inputTokens > 0 || m.outputTokens > 0 || m.cacheReadTokens > 0)) ? (
              <span className="run-work-meta-sep" aria-hidden="true" />
            ) : null}
            <span
              className="run-work-profile"
              title={!isAuto && profile !== "" && profile !== modelLine ? profile : undefined}
            >
              <Icon name="event" size={12} />
              <b>{modelLine}</b>
            </span>
          </>
        ) : null}
        {showWall ? (
          <>
            {(m && (m.inputTokens > 0 || m.outputTokens > 0 || m.cacheReadTokens > 0)) ||
            modelLine !== "" ? (
              <span className="run-work-meta-sep" aria-hidden="true" />
            ) : null}
            <span
              className="run-work-time"
              title={t("run.metrics.wallTitle", { duration: formatDuration(wall) })}
            >
              <Icon name="clock" size={12} />
              {formatDuration(wall)}
            </span>
          </>
        ) : null}
        {/* Run 开始时间：meta 末尾固定追加（所有皮肤共享此 footer） */}
        {run.createdAtMs > 0 ? (
          <>
            <span className="run-work-meta-sep" aria-hidden="true" />
            <span
              className="run-work-time"
              title={t("run.metrics.startTitle", {
                time: new Date(run.createdAtMs).toLocaleString(),
              })}
            >
              <Icon name="history" size={12} />
              {formatDateTime(run.createdAtMs)}
            </span>
          </>
        ) : null}
      </span>
      {run.streamError && !hideStreamError ? <span className="metrics error-text">{run.streamError}</span> : null}
    </div>
  );
}

/** 附件 chip：图片情况下悬停弹出大图预览（预览不可用则退化为原行为）。 */
function UserFileChip({
  path,
  onOpen,
  loadPreview,
}: {
  path: string;
  onOpen(path: string): void;
  loadPreview?: (path: string) => Promise<string | null>;
}) {
  const hover = useImageHoverPreview({
    path,
    load: isImagePath(path) && loadPreview ? () => loadPreview(path) : undefined,
  });
  return (
    <>
      <div className="composer-attach-chip">
        <button
          type="button"
          className="composer-attach-open"
          title={path}
          onClick={() => onOpen(path)}
          {...hover.triggerProps}
        >
          <FileTypeBadge path={path} />
          <span className="composer-attach-name">{chipName(path)}</span>
        </button>
        {hover.panel}
      </div>
    </>
  );
}

/** 气泡里的附件与输入框一致，只显示文件名；完整路径留在 `title` 与打开动作上。 */
function chipName(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

/** 气泡顶部 chip 的目录标签：保留末两级目录，前缀省略号，与 composer 那行口径一致。 */
function dirTailLabel(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join("/")}`;
}
