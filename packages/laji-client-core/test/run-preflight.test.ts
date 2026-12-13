import { describe, expect, it } from "vitest";

import type { RunView } from "../src/shared/model";
import {
  resolveRunPreflightInternalPhase,
  resolveRunPreflightPhase,
} from "../src/shared/run-preflight";

function baseRun(over: Partial<RunView> = {}): RunView {
  return {
    runId: "r1",
    prompt: "ping",
    parentRunId: null,
    mode: "ask",
    modelId: "ollama/qwen",
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 0,
    replay: false,
    status: "executing",
    items: [],
    metrics: null,
    error: null,
    lastSeq: 0,
    endedAtMs: null,
    streamError: null,
    contextBreakdown: null,
    queryRefined: null,
    lastCompaction: null,
    changes: null,
    restored: null,
    todos: [],
    ...over,
  };
}

describe("resolveRunPreflightPhase", () => {
  it("returns null when terminal, output, or reasoning exists", () => {
    expect(resolveRunPreflightPhase(baseRun({ status: "completed" }))).toBeNull();
    expect(
      resolveRunPreflightPhase(
        baseRun({
          items: [{ kind: "assistant", id: "a1", text: "hi" }],
        }),
      ),
    ).toBeNull();
    expect(
      resolveRunPreflightPhase(
        baseRun({
          items: [{ kind: "reasoning", id: "t1", text: "hmm", startedAtMs: 0 }],
        }),
      ),
    ).toBeNull();
  });

  it("shows single understanding phase for all pre-thinking states", () => {
    expect(resolveRunPreflightPhase(baseRun({ status: "created" }))).toBe("understanding");
    expect(resolveRunPreflightPhase(baseRun({ status: "executing" }))).toBe("understanding");
    expect(
      resolveRunPreflightPhase(
        baseRun({
          contextBreakdown: {
            kind: "contextBreakdown",
            id: "cb",
            requestPressureTokens: 0,
            staticPrefixTokens: 0,
            dynamicContextTokens: 0,
            historyTokens: 0,
            maxContextTokens: 0,
            pressureRatio: 0,
            estimatedFromProvider: false,
            recentActions: [],
          },
        }),
      ),
    ).toBe("understanding");
    expect(
      resolveRunPreflightPhase(
        baseRun({
          mode: "plan",
          items: [{ kind: "plan", callId: "", continuationRunId: "", id: "p1", planMarkdown: "# Plan", decision: "pending" }],
        }),
      ),
    ).toBe("understanding");
  });
});

describe("resolveRunPreflightInternalPhase", () => {
  it("still distinguishes internal stages", () => {
    expect(resolveRunPreflightInternalPhase(baseRun({ status: "created" }))).toBe("run_created");
    expect(
      resolveRunPreflightInternalPhase(
        baseRun({
          queryRefined: {
            kind: "queryRefined",
            id: "qr",
            searchQueries: [],
            intent: "",
            byModel: false,
          },
          contextBreakdown: {
            kind: "contextBreakdown",
            id: "cb",
            requestPressureTokens: 0,
            staticPrefixTokens: 0,
            dynamicContextTokens: 0,
            historyTokens: 0,
            maxContextTokens: 0,
            pressureRatio: 0,
            estimatedFromProvider: false,
            recentActions: [],
          },
        }),
      ),
    ).toBe("model_connect");
    expect(
      resolveRunPreflightInternalPhase(
        baseRun({
          items: [{ kind: "reasoning", id: "t1", text: "x", startedAtMs: 0 }],
        }),
      ),
    ).toBe("thinking");
  });
});
