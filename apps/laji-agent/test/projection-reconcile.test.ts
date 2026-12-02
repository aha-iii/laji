// 投影对账（水位 + 空洞）的回归守护。
//
// 事故形态：子代理后台早就跑完，界面永久转圈。根因之一是**投影从不与真相源对账** ——
// 渲染器只从增量事件推导，链路一断（崩溃重挂、IPC 丢帧、主机静默发散）就停在旧值，
// 而且没有任何机制能发现「我漏了」。
//
// 这里钉住四条不变式：
//   1) 水位只对「我已有的 run」判定 —— 不认识的 run 归快照路径管，否则会和 restore 撞成重复回放；
//   2) 落后只补差额（从本地水位续），不是重放全量；
//   3) 帧间断裂必须被识别为空洞；
//   4) **空洞时水位不得推进** —— 否则水位领先于投影，缺口会永久隐身。

import { describe, expect, it } from "vitest";

import type { ProjectionWatermark } from "@laji/client-core/shared/messages";
import type { RunMeta, RunStatus, RunView } from "@laji/client-core/shared/model";
import { createRunView } from "@laji/client-core/shared/reducer";

import {
  ProjectionWatermarks,
  detectProjectionGap,
  planReplayRequests,
} from "@laji/ui/projection-reconcile";

function run(id: string, lastSeq: number, status: RunStatus = "executing"): RunView {
  const meta: RunMeta = {
    runId: id,
    prompt: "",
    parentRunId: null,
    mode: null,
    modelId: null,
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 0,
    replay: false,
  };
  const base = createRunView(meta, status);
  return { ...base, lastSeq };
}

const conv = (...runs: RunView[]) => ({ runs });
const wm = (runId: string, maxSeq: number): ProjectionWatermark => ({ runId, maxSeq });

describe("planReplayRequests", () => {
  it("本地落后时补差额：从本地水位续，不回放全量", () => {
    expect(planReplayRequests(conv(run("r1", 5)), [wm("r1", 9)])).toEqual([{ runId: "r1", fromSeq: 5 }]);
  });

  it("本地水位为 0（从未收到帧）时从 0 起补", () => {
    expect(planReplayRequests(conv(run("r1", 0)), [wm("r1", 9)])).toEqual([{ runId: "r1", fromSeq: 0 }]);
  });

  it("本地持平或超前都不动", () => {
    expect(planReplayRequests(conv(run("r1", 9)), [wm("r1", 9)])).toEqual([]);
    expect(planReplayRequests(conv(run("r1", 12)), [wm("r1", 9)])).toEqual([]);
  });

  it("不认识的 run 不请求重放 —— 那是快照路径的职责，在这里请求会和 restore 撞成重复回放", () => {
    expect(planReplayRequests(conv(run("r1", 1)), [wm("r1", 2), wm("r2", 100)])).toEqual([
      { runId: "r1", fromSeq: 1 },
    ]);
    expect(planReplayRequests(conv(), [wm("r1", 100)])).toEqual([]);
  });

  it("权威水位无效（0 / 非有限值）时跳过", () => {
    expect(planReplayRequests(conv(run("r1", 3)), [wm("r1", 0), wm("r1", Number.NaN)])).toEqual([]);
    expect(planReplayRequests(conv(run("r1", 3)), [wm("r1", Number.POSITIVE_INFINITY)])).toEqual([]);
  });

  it("多个 run 各自判定，顺序跟随权威列表", () => {
    const reqs = planReplayRequests(conv(run("a", 2), run("b", 7), run("c", 0)), [
      wm("a", 4),
      wm("b", 7),
      wm("c", 1),
    ]);
    expect(reqs).toEqual([
      { runId: "a", fromSeq: 2 },
      { runId: "c", fromSeq: 0 },
    ]);
  });
});

describe("detectProjectionGap", () => {
  it("严格连号不算空洞", () => {
    expect(detectProjectionGap(5, 6)).toBe(false);
  });

  it("跳号算空洞", () => {
    expect(detectProjectionGap(5, 7)).toBe(true);
  });

  it("本地还没有帧时，这一帧就是开头，不算空洞", () => {
    expect(detectProjectionGap(0, 1)).toBe(false);
    expect(detectProjectionGap(0, 99)).toBe(false);
  });

  it("不带序号的本地合成帧（seq <= 0）不参与判定", () => {
    expect(detectProjectionGap(5, 0)).toBe(false);
    expect(detectProjectionGap(5, -1)).toBe(false);
  });

  it("重复帧不是空洞", () => {
    expect(detectProjectionGap(5, 5)).toBe(false);
    expect(detectProjectionGap(5, 3)).toBe(false);
  });
});

describe("ProjectionWatermarks", () => {
  it("连号批次推进水位且不报空洞", () => {
    const w = new ProjectionWatermarks();
    w.seed([{ runId: "r1", lastSeq: 3 }]);
    expect(w.observe("r1", [4, 5, 6])).toBeNull();
    expect(w.get("r1")).toBe(6);
  });

  it("断号返回补差请求，且水位停在断点前（关键：空洞时水位不得前进）", () => {
    const w = new ProjectionWatermarks();
    w.seed([{ runId: "r1", lastSeq: 5 }]);
    expect(w.observe("r1", [6, 7, 11])).toEqual({ runId: "r1", fromSeq: 5 });
    // 水位必须仍是 5：这一批会被整体丢弃，若水位推进到 11，补齐后的 6..11 会被当成重复帧丢掉。
    expect(w.get("r1")).toBe(5);
  });

  it("未 seed 的 run：首帧不报空洞，水位从它开始", () => {
    const w = new ProjectionWatermarks();
    expect(w.observe("fresh", [42])).toBeNull();
    expect(w.get("fresh")).toBe(42);
    // 之后的断号照常报
    expect(w.observe("fresh", [44])).toEqual({ runId: "fresh", fromSeq: 42 });
  });

  it("重复帧不推进水位", () => {
    const w = new ProjectionWatermarks();
    w.seed([{ runId: "r1", lastSeq: 7 }]);
    expect(w.observe("r1", [3, 7, 2])).toBeNull();
    expect(w.get("r1")).toBe(7);
  });

  it("seed 重置水位（快照是权威的开头）", () => {
    const w = new ProjectionWatermarks();
    w.seed([{ runId: "r1", lastSeq: 100 }]);
    w.seed([{ runId: "r1", lastSeq: 2 }]);
    expect(w.get("r1")).toBe(2);
    expect(w.observe("r1", [3])).toBeNull();
  });

  it("空洞后同一批的后续帧不再推进（整批作废）", () => {
    const w = new ProjectionWatermarks();
    w.seed([{ runId: "r1", lastSeq: 1 }]);
    expect(w.observe("r1", [5, 6, 7])).toEqual({ runId: "r1", fromSeq: 1 });
    expect(w.get("r1")).toBe(1);
  });

  it("seed 后补齐重放能正常推进", () => {
    const w = new ProjectionWatermarks();
    w.seed([{ runId: "r1", lastSeq: 1 }]);
    w.observe("r1", [5]); // 空洞 → 水位停在 1
    expect(w.observe("r1", [2, 3, 4, 5, 6])).toBeNull();
    expect(w.get("r1")).toBe(6);
  });
});
