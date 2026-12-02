import { useEffect, useMemo, useRef, useState } from "react";

import type { RunView } from "@laji/client-core/shared/model";
import { activeRunStatusClass, activeRunStatusKey, formatDuration, promptPreview, runElapsedMs, shortId } from "../format";
import { useT } from "../i18n";
import { TaskCancelBtn } from "./TaskActionBtn";

interface Props {
  open: boolean;
  /** All live runs (main + parallel). */
  runs: RunView[];
  /** Fixed anchor run — the one main task shown inline; not switchable. */
  mainRunId: string | null;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose(): void;
  /** Open a parallel side task in the detail modal. */
  onSelect(runId: string): void;
  onCancel?(runId: string): void;
}

export function RunningTasksPopover({ open, runs, mainRunId, anchorRef, onClose, onSelect, onCancel }: Props) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open, onClose, anchorRef]);

  const ordered = useMemo(() => {
    if (!mainRunId) return runs;
    return [...runs].sort((a, b) => {
      if (a.runId === mainRunId) return -1;
      if (b.runId === mainRunId) return 1;
      return a.createdAtMs - b.createdAtMs;
    });
  }, [runs, mainRunId]);

  if (!open || ordered.length === 0) return null;

  return (
    <div className="running-tasks-popover" ref={panelRef} role="dialog" aria-label={t("multitask.list.title")}>
      <div className="running-tasks-popover-head">{t("multitask.list.title")}</div>
      <ul className="running-tasks-list">
        {ordered.map((run) => {
          const isMain = mainRunId !== null && run.runId === mainRunId;
          const elapsed = runElapsedMs(run, now);
          return (
            <li key={run.runId}>
              <div className="running-tasks-row">
                {isMain ? (
                  <div className="running-tasks-item primary running-tasks-item-static" aria-current="true">
                    <span className="running-tasks-item-main">
                      <span className="running-tasks-item-title">{promptPreview(run.prompt)}</span>
                      <span className="running-tasks-item-meta">
                        <span className={`status-pill status-${activeRunStatusClass(run.status)}`}>
                          {t(activeRunStatusKey(run.status))}
                        </span>
                        <span className="muted">{formatDuration(elapsed)}</span>
                        <span className="muted run-id">{shortId(run.runId)}</span>
                      </span>
                    </span>
                    <span className="running-tasks-primary-badge">{t("multitask.list.primary")}</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="running-tasks-item"
                    onClick={() => {
                      onSelect(run.runId);
                      onClose();
                    }}
                  >
                    <span className="running-tasks-item-main">
                      <span className="running-tasks-item-title">{promptPreview(run.prompt)}</span>
                      <span className="running-tasks-item-meta">
                        <span className={`status-pill status-${activeRunStatusClass(run.status)}`}>
                          {t(activeRunStatusKey(run.status))}
                        </span>
                        <span className="muted">{formatDuration(elapsed)}</span>
                      </span>
                    </span>
                    <span className="running-tasks-chev muted" aria-hidden="true">
                      ›
                    </span>
                  </button>
                )}
                {onCancel ? (
                  <TaskCancelBtn
                    onClick={(e) => {
                      e?.stopPropagation();
                      onCancel(run.runId);
                    }}
                  />
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
