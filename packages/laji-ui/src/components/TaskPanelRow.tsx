import { useRef, type KeyboardEvent, type MouseEvent } from "react";

import type { RunStatus } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import { Icon, type IconName } from "./Icon";

export interface TaskPanelRowProps {
  status: RunStatus;
  /** @deprecated Kind tags are not shown in task panel rows. */
  kind?: string;
  /** Execution model tag (sync / async) — shown immediately after the status lead. */
  executionTag?: string;
  /** Optional icon rendered before `executionTag` text (explore → scanSearch / general → bot). */
  executionTagIcon?: IconName;
  brief: string;
  /** Second line — sub-run stream / output summary (not status words). */
  meta?: string;
  briefTitle?: string;
  elapsedMs: number;
  canOpen?: boolean;
  /** Reserve a fixed-width column on the right for pause/stop (live delegate rows). */
  reserveActionSlot?: boolean;
  onOpen?(): void;
  onPause?(): void;
  onCancel?(): void;
}

function isTaskPanelRowLive(status: RunStatus): boolean {
  return status === "executing" || status === "created";
}

function taskPanelStatusClass(status: RunStatus): string {
  if (isTaskPanelRowLive(status)) return "running";
  if (status === "failed") return "failed";
  if (status === "completed") return "completed";
  if (status === "awaiting") return "suspended";
  if (status === "cancelled") return "cancelled";
  return "done";
}

function TaskPanelLead({ status }: { status: RunStatus }) {
  if (isTaskPanelRowLive(status)) {
    return <span className="spinner task-panel-row__spinner" aria-hidden />;
  }
  if (status === "completed") {
    return <Icon name="check" size={12} className="task-panel-row__lead-icon task-panel-row__lead-icon--ok" />;
  }
  if (status === "failed") {
    return <Icon name="x" size={12} className="task-panel-row__lead-icon task-panel-row__lead-icon--fail" />;
  }
  if (status === "awaiting") {
    return <Icon name="pause" size={12} className="task-panel-row__lead-icon task-panel-row__lead-icon--warn" />;
  }
  if (status === "cancelled") {
    return (
      <svg
        className="task-panel-row__lead-icon task-panel-row__lead-icon--muted"
        width={12}
        height={12}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M8 12h8" />
      </svg>
    );
  }
  return null;
}

/** Sub-agent / parallel row: [lead][sync|async][title+stream][actions]. */
export function TaskPanelRow({
  status,
  executionTag,
  executionTagIcon,
  brief,
  meta,
  briefTitle,
  elapsedMs: _elapsedMs,
  canOpen = false,
  reserveActionSlot = false,
  onOpen,
  onPause,
  onCancel,
}: TaskPanelRowProps) {
  const t = useT();
  const live = isTaskPanelRowLive(status);
  const failed = status === "failed";
  const openable = canOpen && onOpen !== undefined;
  const cancellable = Boolean(onCancel && live);
  const pausable = Boolean(live && (onPause || cancellable));
  const showExec = Boolean(executionTag);
  const showActionsCol = reserveActionSlot || cancellable;

  const openingRef = useRef(false);
  const openDetail = () => {
    if (!openable || openingRef.current) return;
    openingRef.current = true;
    onOpen!();
    window.setTimeout(() => {
      openingRef.current = false;
    }, 600);
  };

  const onRowClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!openable) return;
    if ((e.target as HTMLElement).closest(".task-panel-row__action")) return;
    openDetail();
  };

  const onRowKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!openable) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openDetail();
    }
  };

  const statusClass = taskPanelStatusClass(status);
  const layoutClass =
    showExec && showActionsCol
      ? " task-panel-row--exec-actions"
      : showExec
        ? " task-panel-row--exec"
        : showActionsCol
          ? " task-panel-row--actions"
          : "";

  return (
    <div
      className={`task-panel-row task-panel-row--${statusClass}${live ? " live" : ""}${layoutClass}${openable ? " task-panel-row--openable" : ""}${cancellable ? " task-panel-row--cancellable" : ""}${failed ? " task-panel-row--failed" : ""}`}
      data-status={status}
      role={openable ? "button" : undefined}
      tabIndex={openable ? 0 : undefined}
      title={openable ? t("subagent.open.title") : briefTitle ?? brief}
      onClick={openable ? onRowClick : undefined}
      onKeyDown={openable ? onRowKeyDown : undefined}
    >
      <span className="task-panel-row__lead">
        <TaskPanelLead status={status} />
      </span>
      {showExec ? (
        <span className="task-panel-row__exec-lead">
          {executionTagIcon ? <Icon name={executionTagIcon} size={12} /> : null}
          {executionTag}
        </span>
      ) : null}
      <div className="task-panel-row__main">
        <div className="task-panel-row__title-line">
          <span className="task-panel-row__title">{brief}</span>
        </div>
        {meta ? (
          <div className={`task-panel-row__stream${live ? " task-panel-row__stream--live" : ""}`} title={meta}>
            {meta}
            {live ? <span className="stream-cursor" aria-hidden /> : null}
          </div>
        ) : null}
      </div>
      {showActionsCol ? (
        <div className="task-panel-row__actions" aria-label={t("stream.rowActions")}>
          {cancellable ? (
            <>
              {pausable ? (
                <button
                  type="button"
                  className="task-panel-row__action"
                  title={onPause ? t("stream.pauseCommand") : t("subagent.pause.unavailable")}
                  disabled={!onPause}
                  onClick={(e) => {
                    e.stopPropagation();
                    onPause?.();
                  }}
                >
                  <Icon name="pause" size={12} aria-hidden />
                </button>
              ) : null}
              <button
                type="button"
                className="task-panel-row__action task-panel-row__action--stop"
                title={t("runbar.cancel.title")}
                onClick={(e) => {
                  e.stopPropagation();
                  onCancel!();
                }}
              >
                <Icon name="stop" size={11} aria-hidden />
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
