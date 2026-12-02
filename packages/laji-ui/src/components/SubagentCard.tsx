import type { SubagentItem } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import { SubtaskRow } from "./SubtaskRow";

interface Props {
  item: SubagentItem;
  /** Load the child run in the panel (history replay of its own event stream). */
  onOpenRun(runId: string): void;
  onCancelRun?(runId: string): void;
}

/** Legacy non-stream path: one delegated sub-task row (same chrome as parallel cards). */
export function SubagentCard({ item, onOpenRun, onCancelRun }: Props) {
  const t = useT();
  return (
    <div className="delegated-tasks-block" aria-label={t("subagent.delegate.title")}>
      <div className="task-panel-rows">
        <SubtaskRow item={item} onOpen={onOpenRun} onCancel={onCancelRun} />
      </div>
    </div>
  );
}
