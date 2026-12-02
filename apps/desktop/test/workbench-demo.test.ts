import { describe, expect, it } from "vitest";

import { reduceConversation } from "@laji/client-core/shared/reducer";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";

import {
  WORKBENCH_DEMO_IDS,
  buildWorkbenchDemoRunList,
  getWorkbenchDemoReplay,
  getWorkbenchDemoSubagentReplay,
  isWorkbenchDemoRunId,
} from "../src/shared/workbench-demo";

const WS = "/tmp/cortex-workbench-demo";

describe("workbench-demo fixtures", () => {
  it("exposes eleven sidebar tasks with demo prefix ids", () => {
    const runs = buildWorkbenchDemoRunList(WS);
    expect(runs.length).toBe(11);
    expect(runs.every((r) => r.workspaceRoot === WS)).toBe(true);
    expect(runs.every((r) => isWorkbenchDemoRunId(r.runId))).toBe(true);
    expect(runs.some((r) => r.status === "awaiting")).toBe(true);
    expect(runs.some((r) => r.status === "executing")).toBe(true);
    expect(runs.some((r) => r.status === "failed")).toBe(true);
    expect(runs.some((r) => r.turnCount && r.turnCount > 1)).toBe(true);
  });

  it("replays approval scenario with reasoning, tools and approval card", () => {
    const bundle = getWorkbenchDemoReplay(WS, WORKBENCH_DEMO_IDS.approvalPending);
    expect(bundle).not.toBeNull();
    let conv = EMPTY_CONVERSATION;
    for (const turn of bundle!.turns) {
      conv = reduceConversation(conv, { type: "runCreated", run: turn.meta });
      for (const event of turn.events) {
        conv = reduceConversation(conv, { type: "runEvent", runId: turn.meta.runId, event });
      }
    }
    const run = conv.runs[0];
    expect(run?.status).toBe("awaiting");
    expect(run?.items.some((i) => i.kind === "reasoning")).toBe(true);
    expect(run?.items.some((i) => i.kind === "tool")).toBe(true);
    expect(run?.items.some((i) => i.kind === "approval" || (i.kind === "tool" && i.approval))).toBe(true);
  });

  it("subagent demo has four child replays covering all file-op shapes", () => {
    const childIds = [
      WORKBENCH_DEMO_IDS.subagentChildInsert,
      WORKBENCH_DEMO_IDS.subagentChildInline,
      WORKBENCH_DEMO_IDS.subagentChildDelete,
      WORKBENCH_DEMO_IDS.subagentChildCreate,
    ];
    for (const childId of childIds) {
      const sub = getWorkbenchDemoSubagentReplay(WS, childId);
      expect(sub).not.toBeNull();
      expect(sub!.events.some((e) => e.kind === "toolStarted")).toBe(true);
    }
    const bundle = getWorkbenchDemoReplay(WS, WORKBENCH_DEMO_IDS.subagent);
    let conv = EMPTY_CONVERSATION;
    for (const turn of bundle!.turns) {
      conv = reduceConversation(conv, { type: "runCreated", run: turn.meta });
      for (const event of turn.events) {
        conv = reduceConversation(conv, { type: "runEvent", runId: turn.meta.runId, event });
      }
    }
    const subagentItems = conv.runs[0]?.items.filter((i) => i.kind === "subagent");
    expect(subagentItems?.length).toBe(4);
  });

  it("multitask bundle has root + four parallel file-op branches", () => {
    const bundle = getWorkbenchDemoReplay(WS, WORKBENCH_DEMO_IDS.multitask);
    expect(bundle?.turns.length).toBe(5);
    const branches = bundle!.turns.slice(1);
    expect(branches.every((t) => t.meta.parentRunId === WORKBENCH_DEMO_IDS.multitask)).toBe(true);
    const writeBranches = branches.filter((t) =>
      t.events.some((e) => e.kind === "toolStarted" && e.toolName.includes("apply_patch")),
    );
    expect(writeBranches.length).toBeGreaterThanOrEqual(3);
    const runningBranch = branches.find((t) => !t.finalize);
    expect(runningBranch?.events.some((e) => e.kind === "toolStarted" && e.toolName.includes("write_file"))).toBe(true);
  });

  it("fileChangesCard demo lifts run.changes for StreamRunChanges footer", () => {
    const bundle = getWorkbenchDemoReplay(WS, WORKBENCH_DEMO_IDS.fileChangesCard);
    expect(bundle).not.toBeNull();
    let conv = EMPTY_CONVERSATION;
    for (const turn of bundle!.turns) {
      conv = reduceConversation(conv, { type: "runCreated", run: turn.meta });
      for (const event of turn.events) {
        conv = reduceConversation(conv, { type: "runEvent", runId: turn.meta.runId, event });
      }
    }
    const run = conv.runs[0];
    expect(run?.status).toBe("completed");
    expect(run?.changes).toEqual({
      checkpointId: "cp-fc-summary",
      files: expect.arrayContaining([
        expect.objectContaining({ path: "demo/hello.ts", kind: "modified" }),
        expect.objectContaining({ path: "demo/utils.ts", kind: "created" }),
      ]),
    });
    expect(run?.changes?.files.length).toBe(4);
    expect(run?.items.some((i) => i.kind === "filesChanged")).toBe(true);
  });

  it("editFiles demo covers create, insert, delete, and inline patch cards", () => {
    const bundle = getWorkbenchDemoReplay(WS, WORKBENCH_DEMO_IDS.editFiles);
    expect(bundle).not.toBeNull();
    let conv = EMPTY_CONVERSATION;
    for (const turn of bundle!.turns) {
      conv = reduceConversation(conv, { type: "runCreated", run: turn.meta });
      for (const event of turn.events) {
        conv = reduceConversation(conv, { type: "runEvent", runId: turn.meta.runId, event });
      }
    }
    const run = conv.runs[0];
    expect(run?.status).toBe("completed");
    const writeTools = run?.items.filter((i) => i.kind === "tool" && (i.toolName.includes("apply_patch") || i.toolName.includes("write_file")));
    expect(writeTools?.length).toBe(4);
    expect(run?.items.some((i) => i.kind === "tool" && i.toolName.includes("apply_patch") && i.writePreview?.includes("+++ b/demo/hello.ts"))).toBe(true);
    expect(run?.items.some((i) => i.kind === "tool" && i.writePreview?.includes("--- /dev/null"))).toBe(true);
    expect(run?.items.some((i) => i.kind === "tool" && i.writePreview?.includes("-  padding"))).toBe(true);
  });

  it("plan mode demo covers Questions → Answer → Plan → Build (todos + md write)", () => {
    const bundle = getWorkbenchDemoReplay(WS, WORKBENCH_DEMO_IDS.planMode);
    expect(bundle).not.toBeNull();
    let conv = EMPTY_CONVERSATION;
    for (const turn of bundle!.turns) {
      conv = reduceConversation(conv, { type: "runCreated", run: turn.meta });
      for (const event of turn.events) {
        conv = reduceConversation(conv, { type: "runEvent", runId: turn.meta.runId, event });
      }
    }
    const run = conv.runs[0];
    expect(run?.mode).toBe("plan");
    expect(run?.status).toBe("completed");
    expect(run?.items.some((i) => i.kind === "questions" && i.decision === "answered")).toBe(true);
    expect(run?.items.some((i) => i.kind === "plan" && i.decision === "approved")).toBe(true);
    expect(run?.items.some((i) => i.kind === "assistant")).toBe(true);
    expect(run?.todos.length).toBe(8);
    expect(run?.todos.some((t) => t.status === "in_progress")).toBe(true);
    expect(run?.items.some((i) => i.kind === "tool" && i.toolName === "builtin:write_file")).toBe(true);
    expect(run?.items.map((i) => i.kind)).toEqual([
      "questions",
      "reasoning",
      "tool",
      "assistant",
      "reasoning",
      "plan",
      "tool",
      "filesChanged",
      "assistant",
    ]);
  });
});
