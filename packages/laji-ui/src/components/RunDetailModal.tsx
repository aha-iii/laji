import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { subtaskModalPrompt } from "@laji/client-core/shared/subagent-display";
import type { RunView } from "@laji/client-core/shared/model";
import { formatDuration, promptPreview, runElapsedMs, shortId } from "../format";
import { useT } from "../i18n";
import { RunBlock, type ConversationProps } from "./Conversation";
import { Icon } from "./Icon";
import { TaskCancelBtn } from "./TaskActionBtn";

/** Ignore backdrop dismiss for this long after open (avoids same-gesture close). */
const BACKDROP_DISMISS_MS = 320;
const ELAPSED_TICK_MS = 1_000;

/**
 * 弹层只维护一个「尾部窗口」的渲染量：首帧渲这么多行，用户滚到顶部再往上加一批。
 *
 * 打开子 run 是**同步**渲染整条时间线，成本与已渲染行数线性相关（实测约 220ms/1000 行：
 * 4k 行的一次打开把主线程占住 ~0.86s，子 run 跑得越久越像「卡几秒才能滚动」）；而运行中
 * 每帧也会重渲整条已渲染行。固定尾部窗口后，两者都变成与打开时间和运行时长无关的常量。
 * 代价：更早的行需要用户往上滚才加载（用户关心的通常是最新进度）。
 */
const PROGRESSIVE_MIN_ROWS = 120;
const PROGRESSIVE_STEP_ROWS = 400;
/** 距顶部这么近就补一批（浏览器滚动锚定会把视口钉在原处，不会因上方插入而跳动）。 */
const PROGRESSIVE_LOAD_THRESHOLD_PX = 240;

/**
 * Elapsed label of its own. The 1s tick used to live on the modal, so every tick re-rendered the
 * whole child timeline underneath — the body is the expensive part and its content only changes on
 * stream frames.
 */
function RunElapsed({ run }: { run: RunView }) {
  const t = useT();
  const terminal =
    run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (terminal) return;
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, [terminal]);

  return (
    <span className="run-detail-modal-elapsed" title={t("multitask.modal.elapsed")}>
      {formatDuration(runElapsedMs(run, now))}
    </span>
  );
}

interface Props extends ConversationProps {
  run: RunView | null;
  open: boolean;
  onClose(): void;
  onCancelRun?(runId: string): void;
  /** Override modal title (default: multitask task detail). */
  modalTitle?: string;
  /** When true, omit the user bubble in the body and show a one-line prompt in the header instead. */
  hideUserPrompt?: boolean;
  /** Host-reported open failure (daemon unreachable, run missing, etc.). */
  loadError?: string | null;
}

export function RunDetailModal({
  run,
  open,
  onClose,
  onCancelRun,
  modalTitle,
  hideUserPrompt = false,
  loadError,
  ...conversationProps
}: Props) {
  const t = useT();
  const openedAtRef = useRef(0);
  const lastRunRef = useRef<RunView | null>(null);

  // Actions that surface content in the main window (diff review, file open) must dismiss this
  // modal first — the panel would otherwise open underneath the backdrop and stay hidden.
  const { onOpenDiff, onOpenFile, onOpenRunReview, ...restConversation } = conversationProps;

  useEffect(() => {
    if (run) lastRunRef.current = run;
    if (!open) lastRunRef.current = null;
  }, [run, open]);

  useEffect(() => {
    if (!open) return;
    openedAtRef.current = Date.now();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const displayRun = open ? (run ?? lastRunRef.current) : null;
  const terminal = displayRun
    ? displayRun.status === "completed" || displayRun.status === "failed" || displayRun.status === "cancelled"
    : false;

  const title = modalTitle ?? t("multitask.modal.title");
  /**
   * 尾部窗口：`readyRows` 是允许渲染的行数（自尾部算），滚到顶部才加一批。
   * `length <= readyRows` 时原样返回 run，短会话与已全部展开的会话零开销。
   */
  const bodyRef = useRef<HTMLDivElement>(null);
  const [readyRows, setReadyRows] = useState(PROGRESSIVE_MIN_ROWS);
  const itemCount = displayRun?.items.length ?? 0;
  const hiddenRows = Math.max(0, itemCount - readyRows);
  useEffect(() => {
    setReadyRows(PROGRESSIVE_MIN_ROWS);
  }, [displayRun?.runId, open]);
  const loadOlderRows = useCallback(() => {
    const el = bodyRef.current;
    if (!el || el.scrollTop > PROGRESSIVE_LOAD_THRESHOLD_PX) return;
    setReadyRows((n) => Math.min(itemCount, n + PROGRESSIVE_STEP_ROWS));
  }, [itemCount]);

  const promptLine = displayRun
    ? hideUserPrompt
      ? subtaskModalPrompt(displayRun.prompt)
      : promptPreview(displayRun.prompt, 160)
    : "";

  const closeModal = () => {
    onClose();
  };

  const onBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (Date.now() - openedAtRef.current < BACKDROP_DISMISS_MS) return;
    closeModal();
  };

  if (!open) return null;

  return createPortal(
    <div className="run-detail-modal-backdrop" role="presentation" onClick={onBackdropClick}>
      <div
        className="run-detail-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-busy={displayRun === null}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="run-detail-modal-head">
          <div className="run-detail-modal-head-text">
            <strong>{title}</strong>
            {displayRun && hideUserPrompt ? (
              <span className="muted run-detail-modal-prompt">{promptLine}</span>
            ) : null}
          </div>
          <div className="run-detail-modal-head-actions">
            {displayRun ? <RunElapsed run={displayRun} /> : null}
            <button
              type="button"
              className="btn btn-link btn-sm run-detail-modal-close"
              aria-label={t("multitask.modal.close")}
              onClick={(e) => {
                e.stopPropagation();
                closeModal();
              }}
            >
              <Icon name="x" size={14} />
              {t("multitask.modal.close")}
            </button>
          </div>
        </div>
        <div className="run-detail-modal-body" ref={bodyRef} onScroll={loadOlderRows}>
          {hiddenRows > 0 && displayRun ? (
            <p className="muted run-detail-modal-rows-hint">
              {t("subagent.modal.olderRows")}
            </p>
          ) : null}
          {displayRun ? (
            <RunBlock
              run={displayRun}
              streamRowBudget={readyRows}
              hideUserPrompt={hideUserPrompt}
              {...restConversation}
              onOpenDiff={(toolName, argumentsJson, preview, callId) => {
                closeModal();
                onOpenDiff(toolName, argumentsJson, preview, callId);
              }}
              onOpenFile={(path, line, endLine, openMode) => {
                closeModal();
                onOpenFile(path, line, endLine, openMode);
              }}
              onOpenRunReview={
                onOpenRunReview
                  ? (runId, checkpointId, paths) => {
                      closeModal();
                      onOpenRunReview(runId, checkpointId, paths);
                    }
                  : undefined
              }
            />
          ) : loadError ? (
            <p className="run-detail-modal-error">{loadError}</p>
          ) : (
            <p className="muted run-detail-modal-loading">{t("rc.loading")}</p>
          )}
        </div>
        {displayRun ? (
          <div className="run-detail-modal-footer">
            <span className="run-detail-modal-run-id" title={displayRun.runId}>
              {shortId(displayRun.runId)}
            </span>
            {!terminal && onCancelRun ? (
              <TaskCancelBtn onClick={() => onCancelRun(displayRun.runId)} title={t("runbar.cancel.title")} />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
