import { useCallback, useEffect, useMemo, useState } from "react";

import type { ParallelQueueItem } from "@laji/client-core/shared/messages";
import type { RunView } from "@laji/client-core/shared/model";
import type { QueuedComposerPayload } from "../composer-queue";
import { promptPreview } from "../format";
import { useT } from "../i18n";
import { liveTaskHubRuns, orderTaskHubRuns, shouldShowTaskHub } from "../task-hub";
import { Icon } from "./Icon";
import { QueueRow } from "./QueueRow";
import { TaskHubRunningRow } from "./TaskHubRunningRow";

type TaskHubTab = "running" | "queue";

interface Props {
  runningRuns: RunView[];
  mainRunId: string | null;
  queue: readonly QueuedComposerPayload[];
  /** Parallel tasks held in the main-process queue (concurrency cap reached). */
  parallelQueue?: ParallelQueueItem[];
  canStart: boolean;
  onStartQueued(item: QueuedComposerPayload): void;
  onRemoveQueued(id: number): void;
  onUpdateQueued(id: number, prompt: string, attachedPaths: string[]): void;
  onStartParallelQueued?(id: string): void;
  onRemoveParallelQueued?(id: string): void;
  onUpdateParallelQueued?(id: string, prompt: string): void;
  onOpenTaskDetail?(runId: string): void;
  onCancelRun?(runId: string): void;
  /** 排队行的图片缩略图加载器；缺省时只显示占位。 */
  loadPreview?: (path: string) => Promise<string | null>;
  /** 宿主的粘贴/拖拽落盘通道，透传给排队行编辑态。 */
  onPasteAttach?: (files: File[], origin?: "paste" | "drop", extraPaths?: string[]) => Promise<string[]>;
  onPasteAttachError?: (message: string) => void;
}

export function ComposerTaskHub({
  runningRuns,
  mainRunId,
  queue,
  parallelQueue = [],
  canStart,
  onStartQueued,
  onRemoveQueued,
  onUpdateQueued,
  onStartParallelQueued,
  onRemoveParallelQueued,
  onUpdateParallelQueued,
  onOpenTaskDetail,
  onCancelRun,
  loadPreview,
  onPasteAttach,
  onPasteAttachError,
}: Props) {
  const t = useT();
  const liveRuns = useMemo(() => liveTaskHubRuns(runningRuns, runningRuns), [runningRuns]);
  const orderedLiveRuns = useMemo(() => orderTaskHubRuns(liveRuns, mainRunId), [liveRuns, mainRunId]);
  const queueCount = queue.length;
  const daemonQueueCount = parallelQueue.length;
  /** Everything waiting: composer follow-ups plus tasks the daemon is holding. */
  const queuedCount = queueCount + daemonQueueCount;
  const liveCount = liveRuns.length;
  const visible = shouldShowTaskHub(liveRuns, queuedCount);

  const [tab, setTab] = useState<TaskHubTab>("running");
  const [panelOpen, setPanelOpen] = useState(false);

  useEffect(() => {
    if (tab === "running" && liveCount === 0 && queuedCount > 0) setTab("queue");
    if (tab === "queue" && queuedCount === 0 && liveCount > 0) setTab("running");
  }, [tab, liveCount, queuedCount]);

  const toggleTab = useCallback(
    (next: TaskHubTab) => {
      if (panelOpen && tab === next) {
        setPanelOpen(false);
        return;
      }
      setTab(next);
      setPanelOpen(true);
    },
    [panelOpen, tab],
  );

  const startOne = useCallback(
    (id: number) => {
      if (!canStart) return;
      const item = queue.find((q) => q.id === id);
      if (!item) return;
      onRemoveQueued(id);
      onStartQueued(item);
    },
    [canStart, queue, onRemoveQueued, onStartQueued],
  );

  if (!visible) return null;

  return (
    <div className="composer-task-hub">
      <div className="composer-activity-pills composer-task-hub-tabs" role="tablist">
        {liveCount > 0 ? (
          <button
            type="button"
            role="tab"
            aria-selected={panelOpen && tab === "running"}
            aria-expanded={panelOpen && tab === "running"}
            className={`composer-activity-pill working composer-activity-pill-btn${panelOpen && tab === "running" ? " active" : ""}`}
            onClick={() => toggleTab("running")}
          >
            {t(liveCount === 1 ? "composer.activity.working.one" : "composer.activity.working.other", { n: liveCount })}
          </button>
        ) : null}
        {queuedCount > 0 ? (
          <button
            type="button"
            role="tab"
            aria-selected={panelOpen && tab === "queue"}
            aria-expanded={panelOpen && tab === "queue"}
            className={`composer-activity-pill queue composer-activity-pill-btn${panelOpen && tab === "queue" ? " active" : ""}`}
            onClick={() => toggleTab("queue")}
          >
            {t(queuedCount === 1 ? "composer.queue.count.one" : "composer.queue.count.other", { n: queuedCount })}
          </button>
        ) : null}
      </div>

      {panelOpen ? (
      <div className="task-hub">
        {tab === "running" && liveCount > 0 ? (
          <div className="task-panel active" role="tabpanel">
            <section className="task-section">
              <div className="task-section-head">
                <span>{t("composer.taskHub.section.running")}</span>
                <span className="task-section-count">{liveCount}</span>
              </div>
              <div className="task-section-list parallel-task-cards">
                {orderedLiveRuns.map((run) => (
                  <TaskHubRunningRow
                    key={run.runId}
                    run={run}
                    isMain={mainRunId !== null && run.runId === mainRunId}
                    onOpen={onOpenTaskDetail}
                    onCancel={onCancelRun}
                  />
                ))}
              </div>
            </section>
          </div>
        ) : null}

        {tab === "queue" && queuedCount > 0 ? (
          <div className="task-panel active" role="tabpanel">
            {daemonQueueCount > 0 ? (
              <section className="task-section">
                <div className="task-section-head">
                  <span>{t("composer.taskHub.section.daemonQueue")}</span>
                  <span className="task-section-count">{daemonQueueCount}</span>
                </div>
                <div className="task-section-list">
                  {parallelQueue.map((item) => (
                    <ParallelQueueRow
                      key={item.id}
                      item={item}
                      onUpdate={onUpdateParallelQueued}
                      onStart={onStartParallelQueued}
                      onRemove={onRemoveParallelQueued}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {queueCount > 0 ? (
              <section className="task-section">
                <div className="task-section-head">
                  <span>{t("composer.taskHub.section.queue")}</span>
                  <span className="task-section-count">{queueCount}</span>
                </div>
                <div className="task-section-list">
                  {queue.map((item) => (
                    <QueueRow
                      key={item.id}
                      item={item}
                      canStart={canStart}
                      onStart={startOne}
                      onRemove={onRemoveQueued}
                      onUpdate={onUpdateQueued}
                      loadPreview={loadPreview}
                      onPasteAttach={onPasteAttach}
                      onPasteAttachError={onPasteAttachError}
                    />
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
      ) : null}
    </div>
  );
}

/**
 * One daemon-held parallel task. Its run has not started yet, so the prompt is still
 * editable — editing rewrites the queued run in place (same queue slot).
 */
function ParallelQueueRow({
  item,
  onUpdate,
  onStart,
  onRemove,
}: {
  item: ParallelQueueItem;
  onUpdate?: (id: string, prompt: string) => void;
  onStart?: (id: string) => void;
  onRemove?: (id: string) => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.prompt);

  useEffect(() => {
    if (!editing) setDraft(item.prompt);
  }, [item.prompt, editing]);

  const commitEdit = useCallback(() => {
    const trimmed = draft.trim();
    setEditing(false);
    if (!trimmed || trimmed === item.prompt) return;
    onUpdate?.(item.id, trimmed);
  }, [draft, item.id, item.prompt, onUpdate]);

  const onEditKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commitEdit();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setDraft(item.prompt);
      setEditing(false);
    }
  };

  return (
    <div className="parallel-queue-row" title={item.prompt}>
      <span className="parallel-queue-row__lead" aria-hidden="true">
        ⏱
      </span>
      <div className="parallel-queue-row__main">
        {editing ? (
          <textarea
            className="queue-edit"
            value={draft}
            rows={1}
            autoFocus
            onChange={(e) => {
              setDraft(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${e.target.scrollHeight}px`;
            }}
            onBlur={commitEdit}
            onKeyDown={onEditKeyDown}
            aria-label={t("multitask.parallel.queuedEdit")}
          />
        ) : (
          <span className="parallel-queue-row__title">{promptPreview(item.prompt)}</span>
        )}
      </div>
      <div className="parallel-queue-row__actions">
        {onUpdate ? (
          <button
            type="button"
            className="task-panel-row__action"
            title={t("multitask.parallel.queuedEdit")}
            aria-label={t("multitask.parallel.queuedEdit")}
            disabled={editing}
            onClick={() => setEditing(true)}
          >
            <Icon name="pencil" size={12} aria-hidden />
          </button>
        ) : null}
        {onStart ? (
          <button
            type="button"
            className="task-panel-row__action"
            title={t("multitask.parallel.queuedStart")}
            aria-label={t("multitask.parallel.queuedStart")}
            onClick={() => onStart(item.id)}
          >
            <Icon name="send" size={12} aria-hidden />
          </button>
        ) : null}
        {onRemove ? (
          <button
            type="button"
            className="task-panel-row__action"
            title={t("multitask.parallel.queuedRemove")}
            aria-label={t("multitask.parallel.queuedRemove")}
            onClick={() => onRemove(item.id)}
          >
            <Icon name="trash" size={12} aria-hidden />
          </button>
        ) : null}
      </div>
    </div>
  );
}
