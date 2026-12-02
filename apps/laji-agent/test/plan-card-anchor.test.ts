// 症状：Plan 模式 Run 在时间线上只剩一段流式正文，计划卡（PlanCard）整张不见，
// 用户看不到「这轮创建了一个计划」，也点不到「打开完整计划」/「确认计划」。
//
// 根因是活动流有两条渲染路径，计划卡只由其中一条持有：
// - `buildStreamLines`（主时间线行）**故意不产出 plan 行** —— 计划卡不是流行；
// - `buildInterleavedChunks`（插入卡分块）的 `plan` 分支是它唯一的锚点。
// 一旦插入卡分块漏掉 plan（或有人把它并入流行），整张卡会静默消失，没有任何报错。
// 这两条断言把「plan 只走插入卡分块」的约定钉住。
import { describe, expect, it } from "vitest";

import type { PlanItem, RunItem } from "@laji/client-core/shared/model";
import { buildInterleavedChunks } from "@laji/ui/interleaved-chunks";
import { buildStreamLines } from "@laji/ui/activity-stream-lines";

const RUN_ID = "run-plan-1";
const CALL_ID = "plan-call-1";

function planItem(): PlanItem {
  return {
    kind: "plan",
    id: `plan:${CALL_ID}`,
    callId: CALL_ID,
    planMarkdown: "## Plan\n\n# 黄山一日\n\n- [ ] 出发",
    planPath: ".laji/plans/20261112-黄山一日.plan.md",
    decision: "pending",
    continuationRunId: null,
  };
}

function assistantItem(id: string): RunItem {
  return { kind: "assistant", id, text: "结论：一日精华" };
}

const t = (key: string) => key;

describe("plan card anchor", () => {
  it("emits a plan chunk so the timeline renders PlanCard", () => {
    const items: RunItem[] = [assistantItem("a1"), planItem()];
    const chunks = buildInterleavedChunks(items);

    // 修复前若有人把 plan 并进流行，这里只会剩下一个 stream 块 → 计划卡消失。
    expect(chunks.map((c) => c.kind)).toEqual(["stream", "plan"]);
    const planChunk = chunks.find((c) => c.kind === "plan");
    expect(planChunk?.kind === "plan" && planChunk.item.callId).toBe(CALL_ID);
  });

  it("keeps stream lines free of plan rows (the chunk path owns the card)", () => {
    // 流行不认识 plan：这正是「计划卡必须由插入卡分块渲染」的约定 ——
    // 加一张计划卡不应该让主时间线多出任何一行。
    const withoutPlan = buildStreamLines([assistantItem("a1")], Date.now(), null, t, t);
    const withPlan = buildStreamLines([assistantItem("a1"), planItem()], Date.now(), null, t, t);
    expect(withPlan.length).toBe(withoutPlan.length);
  });
});
