import { describe, expect, it } from "vitest";
import { shotSec } from "../src/renderer/studio/format";

/**
 * 这组数字直接显示在设定屏的「合计 Ns」和分镜时间线上。老数据里 dur 缺省、
 * Agent 直接写库、外部导入都可能给出 0，相加就会得到「103 镜 · 合计 0s」。
 */
describe("分镜时长兜底", () => {
  it("正常秒数原样返回", () => {
    expect(shotSec(3)).toBe(3);
    expect(shotSec(8)).toBe(8);
  });

  it("0 / 负数 / undefined / NaN / 字符串都退回 5 秒", () => {
    expect(shotSec(0)).toBe(5);
    expect(shotSec(-2)).toBe(5);
    expect(shotSec(undefined)).toBe(5);
    expect(shotSec(NaN)).toBe(5);
    expect(shotSec(null)).toBe(5);
    expect(shotSec("3")).toBe(3);
  });

  it("一百多镜不会算出 0 秒", () => {
    const shots = Array.from({ length: 103 }, () => ({ dur: 0 }));
    const total = shots.reduce((sum, s) => sum + shotSec(s.dur), 0);
    expect(total).toBe(103 * 5);
  });
});
