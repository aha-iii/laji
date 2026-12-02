import { useState } from "react";

import { useI18n } from "../i18n";
import type { RunItem } from "@laji/client-core/shared/model";
import type { StreamLineData } from "../activity-stream-group";
import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import { exploreStepTailOneLine, exploreTailSourceLine } from "../explore-tail-preview";
import { buildExploreGroupHarnessModel } from "../harness-stream-kind";
import { exploreGroupTitle } from "../stream-tool-labels";
import { Icon } from "./Icon";
import { ExploreStepLine } from "./ExploreStepLine";
import { HarnessStreamRow } from "./HarnessStreamRow";

interface Props {
  readCount: number;
  searchCount: number;
  paths: string[];
  hasRead: boolean;
  hasWrite: boolean;
  live: boolean;
  /** Trailing explore while the model may still dispatch more read/search/MCP — not after the answer started. */
  phaseLive?: boolean;
  lines: StreamLineData[];
  allRunItems?: readonly RunItem[];
  runId: string;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string, line?: number, endLine?: number): void;
}

/** Collapsible explore batch — harness group head + flat harness step rows. */
export function FileExploreGroup({
  readCount,
  searchCount,
  paths,
  hasRead,
  hasWrite,
  live,
  phaseLive = false,
  lines,
  allRunItems,
  runId: _runId,
  onApprove: _onApprove,
  onOpenDiff: _onOpenDiff,
  onOpenFile,
}: Props) {
  const { t, tn } = useI18n();
  const [open, setOpen] = useState(false);

  const title = exploreGroupTitle({
    readCount,
    searchCount,
    pathCount: paths.length,
    stepCount: lines.length,
    hasWrite,
    hasRead,
    t,
    tn,
  });

  const pathHint = explorePathHint(paths);
  const showLive = live || phaseLive;
  const hasRunningStep = lines.some((l) => l.kind === "tool-running");
  /** Spinner on group head between tool batches; active tool row keeps its own live chrome. */
  const headExecuting = showLive && !hasRunningStep;
  const tailSource = exploreTailSourceLine(lines);
  const tailLine = showLive ? exploreStepTailOneLine(tailSource, t) : "";
  const previewEmpty = showLive && lines.length === 0;

  const headModel = buildExploreGroupHarnessModel({
    title,
    pathHint: showLive ? undefined : pathHint,
    live: showLive,
    executing: headExecuting,
    liveStatusLabel: t("stream.exploreLive"),
    summaryPreview: showLive ? tailLine : undefined,
  });
  const lastLineIdx = lines.length - 1;

  return (
    <details
      className={[
        "activity-stream-reasoning",
        "activity-stream-explore-group",
        "activity-stream-explore-group--harness",
        "activity-stream-explore-group--tail-preview",
        "activity-stream-explore-block",
        showLive ? "live" : "",
        previewEmpty ? "explore-preview-empty" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="activity-stream-explore-head activity-stream-reasoning-summary">
        <HarnessStreamRow model={headModel} shimmerName={false} className="harness-stream-row--explore-head" />
        <Icon name="chevron" size={12} className="chev stream-row-lead" />
      </summary>
      <div className="activity-stream-explore-body">
        {showLive && lines.length === 0 ? (
          <p className="explore-body-empty-hint">{t("stream.exploreBodyPending")}</p>
        ) : null}
        <div className="activity-stream-timeline">
          {lines.map((line, idx) => (
            <ExploreStepLine
              key={line.key}
              line={line}
              onOpenFile={onOpenFile}
              t={t}
              inExploreGroup
              trailLive={phaseLive && idx === lastLineIdx && line.kind !== "tool-running" && !hasRunningStep}
              allRunItems={allRunItems}
            />
          ))}
        </div>
      </div>
    </details>
  );
}

function explorePathHint(paths: string[]): string | undefined {
  if (paths.length === 0) return undefined;
  const names = paths.slice(0, 2).map(basename);
  const summary = names.join(", ");
  if (paths.length > 2) return `${summary} +${paths.length - 2}`;
  return summary;
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}
