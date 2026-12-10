import { describe, expect, it } from "vitest";

import { immediateReplayRunIds } from "../src/panel/session-replay-window";
import type { RunStatusProto, RunSummaryProto } from "../src/shared/protocol";

function summary(runId: string, status: RunStatusProto): RunSummaryProto {
  return {
    run_id: runId,
    workspace_root: "/ws",
    mode: "RUN_MODE_AGENT",
    status,
    created_at_ms: "1",
    updated_at_ms: "2",
    user_prompt: runId,
    parent_run_id: "",
  };
}

const done = (id: string) => summary(id, "RUN_STATUS_COMPLETED");
const live = (id: string) => summary(id, "RUN_STATUS_EXECUTING");

describe("immediateReplayRunIds", () => {
  it("keeps only the newest finished turn when lazy history is on", () => {
    const chain = [done("a"), done("b"), done("c")];
    expect(immediateReplayRunIds(chain, { lazy: true, immediateTurns: 1 })).toEqual(["c"]);
  });

  it("always replays unfinished turns, wherever they sit in the chain", () => {
    // 延迟未结束的轮次等于丢事件：总线事件没有订阅者就丢。
    const chain = [done("a"), live("b"), done("c"), done("d")];
    expect(immediateReplayRunIds(chain, { lazy: true, immediateTurns: 1 })).toEqual(["b", "d"]);
  });

  it("replays the requested number of finished turns", () => {
    const chain = [done("a"), done("b"), done("c"), done("d")];
    expect(immediateReplayRunIds(chain, { lazy: true, immediateTurns: 2 })).toEqual(["c", "d"]);
  });

  it("replays the whole chain when lazy history is off", () => {
    const chain = [done("a"), done("b"), done("c")];
    expect(immediateReplayRunIds(chain, { lazy: false, immediateTurns: 1 })).toEqual(["a", "b", "c"]);
  });

  it("never defers everything even if the caller asks for zero turns", () => {
    const chain = [done("a"), done("b")];
    expect(immediateReplayRunIds(chain, { lazy: true, immediateTurns: 0 })).toEqual(["b"]);
  });
});
