import { useEffect, useMemo, useState } from "react";

import type { RunView } from "@laji/client-core/shared/model";
import type { SubagentDelegateGroup } from "../subagent-delegate-timeline";
import {
  isSubagentRunning,
  parseSpawnSubagentArgs,
  resolveSpawnToolForDelegateRow,
  resolveSubtaskChildRun,
  resolveSubtaskRowStatus,
} from "../subagent-delegate-timeline";
import { buildSubagentsGroupHarnessModel } from "../harness-stream-kind";
import { expertTeamName } from "../subagent-expert-mark";
import { useT } from "../i18n";
import { Icon } from "./Icon";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { SubagentDelegateCard } from "./SubagentDelegateCard";

interface Props {
  group: SubagentDelegateGroup;
  parentRunId: string;
  subagentChildRuns?: readonly RunView[];
  sessionRuns?: readonly RunView[];
  onOpenRun(runId: string): void;
  onCancel?(runId: string): void;
}

/** Delegated sub-tasks — harness group head + in-group cards (exec icon + expert row). */
export function SubagentDelegateSection({
  group,
  parentRunId,
  subagentChildRuns = [],
  sessionRuns = [],
  onOpenRun,
  onCancel,
}: Props) {
  const t = useT();
  const resolveRuns = sessionRuns.length > 0 ? sessionRuns : subagentChildRuns;
  const spawnTools = group.spawnTools ?? (group.spawnTool ? [group.spawnTool] : []);
  const runningCount = group.subagents.filter((item, index) => {
    const spawnTool = resolveSpawnToolForDelegateRow(item, spawnTools, index);
    const childRun = resolveSubtaskChildRun(item, resolveRuns, spawnTool, { parentRunId, index });
    return isSubagentRunning(resolveSubtaskRowStatus(item, childRun, spawnTool));
  }).length;
  const subtaskCount = group.subagents.length;
  const live = runningCount > 0;

  const [open, setOpen] = useState(live);
  useEffect(() => {
    if (live) setOpen(true);
  }, [live]);

  /** Team label when every delegated member belongs to the same team; empty for mixed/standalone. */
  const uniformTeam = useMemo(() => {
    const names = new Set<string>();
    group.subagents.forEach((item, index) => {
      const spawnTool = resolveSpawnToolForDelegateRow(item, spawnTools, index);
      const agentId = spawnTool?.argumentsJson
        ? parseSpawnSubagentArgs(spawnTool.argumentsJson).agent?.trim() ?? ""
        : "";
      if (!agentId) return;
      const team = expertTeamName(agentId);
      if (team) names.add(team);
    });
    return names.size === 1 ? [...names][0]! : "";
  }, [group.subagents, spawnTools]);

  const countLabel = useMemo(() => {
    const base = t("subagent.section.count", { count: String(subtaskCount) }).replace(/^\s*·\s*/, "");
    return uniformTeam ? `${uniformTeam} · ${base}` : base;
  }, [t, subtaskCount, uniformTeam]);

  const headModel = buildSubagentsGroupHarnessModel({
    countLabel,
    live: false,
  });

  return (
    <details
      className={`activity-stream-reasoning activity-stream-delegate activity-stream-delegate--harness${live ? " live" : ""}`}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="activity-stream-delegate-summary-harness">
        <HarnessStreamRow model={headModel} className="harness-stream-row--subagents-head" shimmerName={false} />
        <Icon name="chevron" size={12} className="chev stream-row-lead" />
      </summary>
      <div className="activity-stream-delegate-body activity-stream-delegate-body--cards">
        {group.subagents.map((item, index) => {
          const spawnTool = resolveSpawnToolForDelegateRow(item, spawnTools, index);
          const childRun = resolveSubtaskChildRun(item, resolveRuns, spawnTool, {
            parentRunId,
            index,
          });
          return (
            <SubagentDelegateCard
              key={item.id}
              item={item}
              childRun={childRun}
              spawnTool={spawnTool}
              parentRunId={parentRunId}
              rowIndex={index}
              subagentChildRuns={subagentChildRuns}
              sessionRuns={sessionRuns}
              onOpen={onOpenRun}
              onCancel={onCancel}
            />
          );
        })}
      </div>
    </details>
  );
}
