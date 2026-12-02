import { useEffect, useState } from "react";

import type { RunView } from "@laji/client-core/shared/model";
import { formatDuration, promptPreview, runElapsedMs } from "../format";
import { useT } from "../i18n";
import { TaskCancelBtn } from "./TaskActionBtn";

interface Props {
  run: RunView;
  isMain: boolean;
  onOpen?(runId: string): void;
  onCancel?(runId: string): void;
}

/** One live run row in the composer Task Hub (spinner leading, no status pill). */
export function TaskHubRunningRow({ run, isMain, onOpen, onCancel }: Props) {
  const t = useT();
  const [now, setNow] = useState(Date.now());
  const title = promptPreview(run.prompt, 120);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const elapsed = runElapsedMs(run, now);
  const canOpen = !isMain && onOpen;

  return (
    <div className="parallel-task-row subtask-row subtask-row-live task-hub-run-row">
      <span className="parallel-task-lead">
        <span className="run-live-indicator" aria-label={t("status.executing")}>
          <span className="spinner" aria-hidden />
        </span>
      </span>
      {canOpen ? (
        <button type="button" className="parallel-task-title subtask-row-name" title={title} onClick={() => onOpen(run.runId)}>
          <span className="parallel-task-title-text">{title}</span>
        </button>
      ) : (
        <span className="parallel-task-title subtask-row-name task-hub-run-title-static" title={title}>
          <span className="tag-main">{t("composer.taskHub.tag.main")}</span>
          <span className="parallel-task-title-text">{title}</span>
        </span>
      )}
      <span className="parallel-task-status" aria-hidden="true" />
      <span className="parallel-task-elapsed muted">{formatDuration(elapsed)}</span>
      <span className="parallel-task-cancel-slot">
        {onCancel ? (
          <TaskCancelBtn
            onClick={(e) => {
              e?.stopPropagation();
              onCancel(run.runId);
            }}
          />
        ) : null}
      </span>
    </div>
  );
}
