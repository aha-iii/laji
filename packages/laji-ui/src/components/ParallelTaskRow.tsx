import { useEffect, useMemo, useState } from "react";

import type { RunView } from "@laji/client-core/shared/model";
import { promptPreview, runElapsedMs } from "../format";
import { useT } from "../i18n";
import { runStreamLine } from "../run-stream-line";
import { TaskPanelRow } from "./TaskPanelRow";

interface Props {
  run: RunView;
  onOpen(runId: string): void;
  onCancel?(runId: string): void;
}

function isParallelRowLive(status: RunView["status"]): boolean {
  return status === "executing" || status === "created";
}

/** One parallel multitask row — same compact list chrome as delegated sub-tasks. */
export function ParallelTaskRow({ run, onOpen, onCancel }: Props) {
  const t = useT();
  const [now, setNow] = useState(Date.now());
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  const rowLive = isParallelRowLive(run.status);

  useEffect(() => {
    if (terminal) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [terminal]);

  const elapsed = runElapsedMs(run, now);
  const title = promptPreview(run.prompt, 120);
  const fullTitle = promptPreview(run.prompt, 2000);
  const stream = useMemo(() => runStreamLine(run, t), [run, t]);

  return (
    <TaskPanelRow
      status={run.status}
      brief={title}
      briefTitle={fullTitle}
      meta={stream}
      elapsedMs={elapsed}
      canOpen
      reserveActionSlot={rowLive}
      onOpen={() => onOpen(run.runId)}
      onCancel={onCancel && rowLive ? () => onCancel(run.runId) : undefined}
    />
  );
}
