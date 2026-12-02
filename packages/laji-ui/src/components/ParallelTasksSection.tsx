import type { RunView } from "@laji/client-core/shared/model";
import { isTerminalStatus } from "@laji/client-core/shared/events";
import { useT } from "../i18n";
import { ParallelTaskRow } from "./ParallelTaskRow";

interface Props {
  runs: RunView[];
  onOpen(runId: string): void;
  onCancel?(runId: string): void;
}

/** Parallel side tasks under the main run Activity Stream (does not expand steps inline). */
export function ParallelTasksSection({ runs, onOpen, onCancel }: Props) {
  const t = useT();
  if (runs.length === 0) return null;
  // The list keeps finished branches (they are hidden from the main timeline),
  // but the header counts what is still working.
  const runningCount = runs.filter((r) => !isTerminalStatus(r.status)).length;

  return (
    <div className="parallel-tasks-block">
      <div className="parallel-tasks-head">
        {runningCount > 0 ? (
          <span className="spinner parallel-tasks-head-spinner" aria-hidden />
        ) : (
          <span className="parallel-tasks-head-icon" aria-hidden="true">
            ⎇
          </span>
        )}
        <span className="parallel-tasks-head-title">{t("multitask.parallel.section")}</span>
        {runningCount > 0 ? (
          <span className="parallel-tasks-head-count muted">
            {t("multitask.parallel.runningCount", { n: runningCount })}
          </span>
        ) : null}
      </div>
      <div className="task-panel-rows parallel-task-cards">
        {runs.map((run) => (
          <ParallelTaskRow key={run.runId} run={run} onOpen={onOpen} onCancel={onCancel} />
        ))}
      </div>
    </div>
  );
}
