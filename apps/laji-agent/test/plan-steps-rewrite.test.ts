// 需求：计划卡里的 todos 要能看到、也能改 —— 卡内可见走 parsePlanSteps（既有），可编辑
// 的关键是「编辑后的步骤写回计划 markdown 的 checkbox 块」，Build 用改后的正文执行。
// 这组断言钉住 replacePlanCheckboxSteps 的替换 / 追加 / 勾选不保留三条规则。
import { describe, expect, it } from "vitest";

import { parsePlanSteps, replacePlanCheckboxSteps } from "@laji/ui/run-activity";

const PLAN = `## Plan
# 黄山一日
一天内看完迎客松、西海大峡谷和宏村。
### 行程
早上出发，缆车上山。
### Verification
看日出与缆车末班时间。
- [ ] 06:30 出发去黄山
- [ ] 登光明顶
- [ ] 下山去宏村`;

describe("replacePlanCheckboxSteps", () => {
  it("rewrites the checkbox block in place, leaving prose untouched", () => {
    const next = replacePlanCheckboxSteps(PLAN, ["05:30 出发", "登光明顶看日出", "宏村写生"]);

    expect(next).toContain("早上出发，缆车上山。");
    expect(next).toContain("### Verification");
    expect(next).not.toContain("06:30 出发去黄山");
    // 步骤行仍在计划末尾（todos last 的约定）
    const tail = next.slice(next.indexOf("- [ ]"));
    expect(tail).toBe("- [ ] 05:30 出发\n- [ ] 登光明顶看日出\n- [ ] 宏村写生");
    expect(parsePlanSteps(next)).toEqual(["05:30 出发", "登光明顶看日出", "宏村写生"]);
  });

  it("appends a checklist when the plan has none", () => {
    const next = replacePlanCheckboxSteps("## Plan\n# 标题\n正文。", ["第一步"]);

    expect(next.endsWith("\n\n- [ ] 第一步")).toBe(true);
  });

  it("drops removed steps and keeps a single remaining step", () => {
    const next = replacePlanCheckboxSteps(PLAN, ["只留这一步"]);

    expect(parsePlanSteps(next)).toEqual(["只留这一步"]);
  });

  it("does not keep the checked state of an approved plan", () => {
    const approved = PLAN.replace("- [ ] 登光明顶", "- [x] 登光明顶");
    const next = replacePlanCheckboxSteps(approved, ["重新排"]);

    expect(next).not.toContain("[x]");
  });

  it("round-trips through parsePlanSteps", () => {
    const steps = ["a", "b", "c"];
    expect(parsePlanSteps(replacePlanCheckboxSteps(PLAN, steps))).toEqual(steps);
  });
});
