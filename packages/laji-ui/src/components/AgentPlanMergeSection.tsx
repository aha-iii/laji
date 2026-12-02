import { useMemo } from "react";

import type { AgentPlanMerge } from "@laji/client-core/shared/plan-merge";
import { shouldShowPlanExecFinalAnswer } from "@laji/client-core/shared/plan-merge";
import type { ApprovalChoice, ModeSwitchChoice, PlanChoice, ToolCancelMode } from "@laji/client-core/shared/messages";
import type { RunView } from "@laji/client-core/shared/model";
import { delegatedSubagentMirrorRuns } from "@laji/client-core/shared/reducer";
import { resolvePlanBuildState } from "../run-activity";
import { lastAssistantId } from "../group-run-items";
import {
  assistantIdsSuppressedForPlanWorkflow,
  buildTimelineSegments,
  isProtocolPlaceholderAssistantText,
  shouldShowFinalAnswer,
} from "../timeline-segments";
import { visibleRunItemsForDisplay } from "../run-display";
import type { OpenPlanPayload } from "./PlanCard";
import type { QuestionsChoice } from "./QuestionsCard";
import { ActivityStreamFeed } from "./ActivityStreamFeed";
import { AnswerCard } from "./AnswerCard";

type MergeProps = {
  merge: AgentPlanMerge;
  allRuns: RunView[];
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  onDecidePlan?(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onOpenPlan?(payload: OpenPlanPayload): void;
  onDecideQuestions?(runId: string, callId: string, choice: QuestionsChoice, answer: string): void;
  onDecideModeSwitch?(runId: string, callId: string, choice: ModeSwitchChoice): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onOpenFile(path: string): void;
  onRestoreCheckpoint?(runId: string, checkpointId: string): void;
  onCancelTool?(runId: string, callId: string, mode: ToolCancelMode): void;
  onOpenSubagentRun?(runId: string): void;
  onCancelRun?(runId: string): void;
  loadMedia?: (path: string) => Promise<string | null>;
  onOpenExternal?: (url: string) => void;
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
};

function MergeRunStream({
  run,
  allRuns,
  planExecuteAfterApprove = false,
  ...props
}: MergeProps & { run: RunView; planExecuteAfterApprove?: boolean }) {
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  const { visible } = visibleRunItemsForDisplay(run.items, terminal);
  const finalAssistantId = lastAssistantId(run.items);
  const showFinalAnswer = shouldShowFinalAnswer(
    run.items,
    finalAssistantId,
    terminal,
    run.mode,
    run.todos,
    run.status,
  );
  const planBuild = resolvePlanBuildState(run, allRuns);
  const suppressPlanAssistantIds = useMemo(
    () => assistantIdsSuppressedForPlanWorkflow(visible, run.mode),
    [visible, run.mode],
  );
  const segments = useMemo(
    () => buildTimelineSegments(visible, finalAssistantId, showFinalAnswer, []),
    [visible, finalAssistantId, showFinalAnswer],
  );

  return (
    <div className="plan-exec-merge-block" data-merged-run-id={run.runId}>
      {segments.map((seg, segIdx) =>
        seg.kind === "stream" ? (
          <ActivityStreamFeed
            key={`${run.runId}-merge-${segIdx}-${seg.items[0]?.id ?? "empty"}`}
            items={seg.items}
            allRunItems={run.items}
            terminal={terminal}
            live={!terminal}
            finalAssistantId={finalAssistantId}
            runMode={run.mode}
            runStatus={run.status}
            runId={run.runId}
            onApprove={props.onApprove}
            onOpenDiff={props.onOpenDiff}
            onOpenFile={props.onOpenFile}
            onRestoreCheckpoint={
              props.onRestoreCheckpoint
                ? (checkpointId) => props.onRestoreCheckpoint!(run.runId, checkpointId)
                : undefined
            }
            onCancelTool={
              props.onCancelTool ? (callId, mode) => props.onCancelTool!(run.runId, callId, mode) : undefined
            }
            onOpenSubagentRun={props.onOpenSubagentRun}
            onCancelSubagentRun={props.onCancelRun}
            onOpenRun={props.onOpenSubagentRun}
            onDecidePlan={props.onDecidePlan}
            onOpenPlan={props.onOpenPlan}
            onDecideQuestions={props.onDecideQuestions}
            onDecideModeSwitch={props.onDecideModeSwitch}
            suppressPlanAssistantIds={suppressPlanAssistantIds}
            planExecuteAfterApprove={planExecuteAfterApprove}
            planTodos={planBuild?.todos}
            planBuildTitle={planBuild?.title ?? null}
            planBuildTerminal={planBuild?.terminal}
            subagentChildRuns={delegatedSubagentMirrorRuns(run.runId, allRuns)}
            sessionRuns={allRuns}
            runTodos={run.todos}
          />
        ) : shouldShowPlanExecFinalAnswer(seg.item.text, terminal, run.items) &&
          !isProtocolPlaceholderAssistantText(seg.item.text) ? (
          <AnswerCard
            key={seg.item.id}
            text={seg.item.text}
            streaming={false}
            loadMedia={props.loadMedia}
            onOpenExternal={props.onOpenExternal}
            onOpenFile={props.onOpenFile}
            onCodeContextMenu={props.onCodeContextMenu}
          />
        ) : null,
      )}
    </div>
  );
}

/** Agent turn: fold switch_mode Plan child + execution continuation into one column. */
export function AgentPlanMergeSection(props: MergeProps) {
  const { merge } = props;
  const { planChild, execRun } = merge;

  return (
    <div className="plan-exec-merge">
      <MergeRunStream
        {...props}
        run={planChild}
        planExecuteAfterApprove
      />
      {execRun ? <MergeRunStream {...props} run={execRun} planExecuteAfterApprove={false} /> : null}
    </div>
  );
}
