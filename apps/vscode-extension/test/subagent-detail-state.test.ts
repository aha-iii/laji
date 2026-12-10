import { describe, expect, it } from "vitest";

import { EMPTY_CONVERSATION } from "../src/shared/model";
import { appReducer, initialState, resolveOverlayRun } from "@laji/ui/state";

describe("subagentDetail overlay state", () => {
  it("does not replace a rich child timeline with an empty replay shell", () => {
    const runId = "child-1";
    const withRun = appReducer(initialState, {
      type: "host",
      msg: {
        type: "subagentDetail",
        open: true,
        runId,
        conversation: {
          runs: [
            {
              runId,
              prompt: "explore reducer",
              parentRunId: "parent-1",
              mode: "ask",
              modelId: "test",
              explicitPaths: [],
              openFilesCount: 0,
              selection: null,
              createdAtMs: 1,
              replay: true,
              status: "completed",
              endedAtMs: 2,
              lastSeq: 3,
              items: [{ kind: "assistant", id: "a1", text: "done", seq: 1 }],
              todos: [],
            },
          ],
        },
        error: null,
      },
    });

    const afterClosePing = appReducer(withRun, {
      type: "host",
      msg: {
        type: "subagentDetail",
        open: true,
        runId,
        conversation: EMPTY_CONVERSATION,
        error: null,
      },
    });

    expect(afterClosePing.subagentDetail.open).toBe(true);
    expect(afterClosePing.subagentDetail.conversation.runs).toHaveLength(1);
    expect(afterClosePing.subagentDetail.conversation.runs[0]?.runId).toBe(runId);
  });

  it("openSubagentDetail is a no-op when the same child is already open", () => {
    const runId = "child-1";
    const open = appReducer(initialState, { type: "openSubagentDetail", runId });
    const again = appReducer(open, { type: "openSubagentDetail", runId });
    expect(again).toBe(open);
  });

  it("merges terminal overlay updates instead of freezing mid-run steps", () => {
    const runId = "child-1";
    const live = appReducer(initialState, {
      type: "host",
      msg: {
        type: "subagentDetail",
        open: true,
        runId,
        conversation: {
          runs: [
            {
              runId,
              prompt: "explore reducer",
              parentRunId: "parent-1",
              mode: "ask",
              modelId: "test",
              explicitPaths: [],
              openFilesCount: 0,
              selection: null,
              createdAtMs: 1,
              replay: false,
              status: "executing",
              endedAtMs: null,
              lastSeq: 5,
              items: [
                { kind: "reasoning", id: "r1", text: "reading files", startedAtMs: 0 },
                { kind: "tool", id: "t1", callId: "c1", toolName: "builtin:read_file", argumentsJson: "{}", state: "running", output: "", outputBytes: 0, durationMs: 0, startedAtMs: 1 },
              ],
              todos: [],
            },
          ],
        },
        error: null,
      },
    });

    const done = appReducer(live, {
      type: "host",
      msg: {
        type: "subagentDetail",
        open: true,
        runId,
        conversation: {
          runs: [
            {
              runId,
              prompt: "explore reducer",
              parentRunId: "parent-1",
              mode: "ask",
              modelId: "test",
              explicitPaths: [],
              openFilesCount: 0,
              selection: null,
              createdAtMs: 1,
              replay: true,
              status: "completed",
              endedAtMs: 99,
              lastSeq: 6,
              items: [{ kind: "assistant", id: "a1", text: "done" }],
              todos: [],
            },
          ],
        },
        error: null,
      },
    });

    const run = done.subagentDetail.conversation.runs[0];
    expect(run?.status).toBe("completed");
    expect(run?.items.length).toBeGreaterThan(1);
  });

  it("resolveOverlayRun falls back to the only overlay run when header runId drifts", () => {
    const runId = "canonical-child";
    const detail = {
      open: true,
      runId: "requested-child",
      conversation: {
        runs: [
          {
            runId,
            prompt: "task",
            parentRunId: "parent",
            mode: "ask" as const,
            modelId: "test",
            explicitPaths: [],
            openFilesCount: 0,
            selection: null,
            createdAtMs: 1,
            replay: true,
            status: "completed" as const,
            endedAtMs: 2,
            lastSeq: 1,
            items: [],
            todos: [],
            metrics: null,
            error: null,
            streamError: null,
            changes: null,
            restored: null,
            contextBreakdown: null,
            queryRefined: null,
            lastCompaction: null,
          },
        ],
      },
      error: null,
    };
    expect(resolveOverlayRun(detail)?.runId).toBe(runId);
  });
});
