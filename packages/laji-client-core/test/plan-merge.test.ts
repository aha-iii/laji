import { describe, expect, it } from "vitest";

import type { PlanItem, RunView } from "../src/shared/model";
import { createRunView, visibleRunsOf } from "../src/shared/reducer";
import { isPlanExecContinuation } from "../src/shared/plan-merge";

function baseRun(partial: Partial<RunView> = {}): RunView {
  return {
    ...createRunView({
      runId: "run-1",
      prompt: "p",
      parentRunId: null,
      mode: "auto",
      modelId: "m",
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: 0,
      replay: false,
    }),
    ...partial,
  };
}

function planItem(overrides: Partial<PlanItem> = {}): PlanItem {
  return {
    kind: "plan",
    id: "plan-1",
    callId: "plan-call-1",
    planMarkdown: "# t\n## Plan\n- [ ] a",
    decision: "approved",
    continuationRunId: null,
    ...overrides,
  };
}

describe("plan merge — execution turn vs a follow-up the user typed", () => {
  it("folds only the run the plan named as its execution continuation", () => {
    const agent = baseRun({ runId: "agent-root", status: "completed" });
    const planRun = baseRun({
      runId: "plan-child",
      mode: "plan",
      parentRunId: "agent-root",
      status: "completed",
      items: [planItem({ continuationRunId: "exec-run" })],
      createdAtMs: 50,
    });
    const exec = baseRun({
      runId: "exec-run",
      parentRunId: "plan-child",
      status: "completed",
      createdAtMs: 100,
    });
    const followUp = baseRun({
      runId: "follow-up",
      parentRunId: "plan-child",
      status: "executing",
      prompt: "再帮我看看",
      createdAtMs: 200,
    });
    const runs = [agent, planRun, exec, followUp];

    expect(isPlanExecContinuation(exec, runs)).toBe(true);
    expect(isPlanExecContinuation(followUp, runs)).toBe(false);
    // 用户自己续的一轮是新的一行：计划结束后界面上要看得出「这是另一个 RUN」。
    expect(visibleRunsOf(runs).map((r) => r.runId)).toEqual(["agent-root", "follow-up"]);
  });

  it("falls back to the parent link when the plan names no execution run (old daemon)", () => {
    const agent = baseRun({ runId: "agent-root", status: "completed" });
    const planRun = baseRun({
      runId: "plan-child",
      mode: "plan",
      parentRunId: "agent-root",
      status: "completed",
      items: [planItem({ continuationRunId: null })],
      createdAtMs: 50,
    });
    const legacyExec = baseRun({ runId: "exec-run", parentRunId: "plan-child", status: "completed", createdAtMs: 100 });
    const runs = [agent, planRun, legacyExec];

    expect(isPlanExecContinuation(legacyExec, runs)).toBe(true);
    expect(visibleRunsOf(runs).map((r) => r.runId)).toEqual(["agent-root"]);
  });

  it("keeps a composer-native plan follow-up on its own row", () => {
    const planRun = baseRun({
      runId: "plan-root",
      mode: "plan",
      status: "completed",
      items: [planItem()],
    });
    const followUp = baseRun({
      runId: "follow-up",
      mode: "plan",
      parentRunId: "plan-root",
      status: "executing",
      prompt: "继续",
      createdAtMs: 100,
    });
    const runs = [planRun, followUp];

    expect(visibleRunsOf(runs).map((r) => r.runId)).toEqual(["plan-root", "follow-up"]);
  });
});
