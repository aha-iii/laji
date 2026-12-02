import type { ConversationState, RunView } from "@laji/client-core/shared/model";
import { activeRun } from "@laji/client-core/shared/reducer";
import { useT } from "../i18n";
import { Icon } from "./Icon";
import { RunTimeline } from "./RunTimeline";

interface Props {
  conversation: ConversationState;
  onClose(): void;
  onOpenFile(path: string): void;
}

/** Desktop side column: vertical tool / file timeline for the active run. */
export function ToolTimelinePanel({ conversation, onClose, onOpenFile }: Props) {
  const t = useT();
  const run = activeRun(conversation) ?? lastRun(conversation);

  return (
    <aside className="tool-timeline-panel" aria-label={t("timeline.panel.aria")}>
      <div className="tool-timeline-head">
        <span className="tool-timeline-title">{t("timeline.panel.title")}</span>
        <button type="button" className="icon-btn" title={t("timeline.panel.close")} onClick={onClose}>
          <Icon name="x" size={13} />
        </button>
      </div>
      {run ? (
        <div className="tool-timeline-body">
          <p className="tool-timeline-prompt" title={run.prompt}>
            {run.prompt}
          </p>
          <RunTimeline run={run} terminal={isTerminal(run)} onOpenFile={onOpenFile} />
        </div>
      ) : (
        <p className="tool-timeline-empty muted">{t("timeline.panel.empty")}</p>
      )}
    </aside>
  );
}

function lastRun(conversation: ConversationState): RunView | null {
  const runs = conversation.runs;
  return runs.length > 0 ? runs[runs.length - 1]! : null;
}

function isTerminal(run: RunView): boolean {
  return run.status === "completed" || run.status === "failed" || run.status === "cancelled";
}
