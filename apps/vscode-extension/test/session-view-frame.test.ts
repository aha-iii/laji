import { describe, expect, it } from "vitest";
import type { ConversationState, RunView } from "@laji/client-core/shared/model";
import { sessionViewForConversation } from "../src/panel/session-view-frame";

function run(over: Partial<RunView> & { runId: string }): RunView {
  const base = {
    parentRunId: null,
    prompt: over.runId,
    status: "completed",
    items: [],
    lastSeq: 0,
    replay: true,
  };
  return { ...base, ...over } as unknown as RunView;
}

function conversation(runs: RunView[]): ConversationState {
  return { runs } as unknown as ConversationState;
}

describe("sessionViewForConversation", () => {
  it("空会话是 draft，不是可信 ready", () => {
    const view = sessionViewForConversation(conversation([]));
    expect(view.phase).toBe("draft");
    expect(view.runIds).toEqual([]);
    expect(view.sessionRootRunId).toBeNull();
  });

  it("骨架行（终态 + 零行零水位）只能标 loading", () => {
    const view = sessionViewForConversation(conversation([run({ runId: "r1", status: "failed" })]));
    expect(view.phase).toBe("loading");
    expect(view.sessionRootRunId).toBe("r1");
  });

  it("部分历史（一轮已落地、一轮仍是骨架）只能标 loading", () => {
    const view = sessionViewForConversation(
      conversation([
        run({ runId: "r1", items: [{ kind: "message", seq: 1 } as never], lastSeq: 1 }),
        run({ runId: "r2", status: "completed" }),
      ]),
    );
    expect(view.phase).toBe("loading");
    expect(view.runIds).toEqual(["r1", "r2"]);
  });

  it("回放批次在飞时即使行看着齐全也不标 ready", () => {
    const landed = conversation([
      run({ runId: "r1", items: [{ kind: "message", seq: 1 } as never], lastSeq: 1 }),
    ]);
    expect(sessionViewForConversation(landed).phase).toBe("ready");
    expect(sessionViewForConversation(landed, { replayInFlight: true }).phase).toBe("loading");
  });

  it("全部落地：ready + daemon，sessionRoot 与本轮标题来自首行", () => {
    const view = sessionViewForConversation(
      conversation([
        run({
          runId: "root",
          prompt: "第一轮",
          items: [{ kind: "message", seq: 1 } as never],
          lastSeq: 1,
        }),
        run({ runId: "leaf", lastSeq: 3 }),
      ]),
    );
    expect(view.phase).toBe("ready");
    expect(view.origin).toBe("daemon");
    expect(view.sessionRootRunId).toBe("root");
    expect(view.title).toBe("第一轮");
    expect(view.runIds).toEqual(["root", "leaf"]);
  });

  it("本宿主自己创建并正在跑的轮次是 ready + live", () => {
    const view = sessionViewForConversation(
      conversation([run({ runId: "live", status: "executing", replay: false })]),
    );
    expect(view.phase).toBe("ready");
    expect(view.origin).toBe("live");
  });
});
