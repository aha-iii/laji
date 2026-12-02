import { describe, expect, it } from "vitest";

import { publishActiveTurn, subscribeActiveTurn } from "../../../packages/laji-ui/src/active-turn-bus";

describe("active-turn-bus", () => {
  it("订阅时先拿到当前轮次", () => {
    publishActiveTurn("run-a");
    const seen: (string | null)[] = [];
    const stop = subscribeActiveTurn((id) => seen.push(id));
    stop();
    expect(seen).toEqual(["run-a"]);
  });

  it("同值重复上报不惊动订阅方", () => {
    publishActiveTurn("run-b");
    const seen: (string | null)[] = [];
    const stop = subscribeActiveTurn((id) => seen.push(id));
    publishActiveTurn("run-b");
    publishActiveTurn("run-b");
    stop();
    expect(seen).toEqual(["run-b"]);
  });

  it("换轮时通知，且退订后不再收到", () => {
    publishActiveTurn("run-c");
    const seen: (string | null)[] = [];
    const stop = subscribeActiveTurn((id) => seen.push(id));
    publishActiveTurn("run-d");
    publishActiveTurn(null);
    stop();
    publishActiveTurn("run-e");
    expect(seen).toEqual(["run-c", "run-d", null]);
  });
});
