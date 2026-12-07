// 分段续拍的计划层回归。
//
// 只测纯函数：真跑 ffmpeg 太重，而「拆成几段、每段多少帧」才是容易算错的地方。

import { describe, expect, it } from "vitest";

import { framesFor, ladderOf } from "../src/main/studio-generate-mlx";
import { planByCapacity } from "../src/main/studio-generate-segment";
import { planSegments } from "../src/main/studio-segment";

const H3 = "MiniMax-H3-FL2VA-MLX-Serve-4bit";
const LTX = "LTX-2.5-MLX-Serve-4bit";

describe("planSegments（长时长拆段）", () => {
  it("单条上限内只出一段", () => {
    const ladder = ladderOf(H3);
    expect(planSegments(framesFor(5), ladder)).toHaveLength(1);
    expect(planSegments(framesFor(15), ladder).reduce((a, b) => a + b)).toBeLessThanOrEqual(ladder.max * 1);
  });

  it("超出上限时拆成多段，每段都落在梯子上", () => {
    const ladder = ladderOf(H3);
    const parts = planSegments(framesFor(30), ladder);
    expect(parts.length).toBe(2);
    for (const frames of parts) {
      expect(frames).toBeGreaterThanOrEqual(ladder.min);
      expect(frames).toBeLessThanOrEqual(ladder.max);
      expect((frames - ladder.min) % ladder.step).toBe(0);
    }
  });

  it("拼起来的总时长不会比要的短太多（差不超过一段）", () => {
    const ladder = ladderOf(LTX);
    const asked = framesFor(10);
    const parts = planSegments(asked, ladder);
    const total = parts.reduce((a, b) => a + b);
    expect(total).toBeGreaterThanOrEqual(asked);
    expect(total - asked).toBeLessThanOrEqual(ladder.step * 2);
  });

  it("一分钟的长片也能拆干净，不会丢帧", () => {
    const ladder = ladderOf(LTX);
    const asked = framesFor(60);
    const parts = planSegments(asked, ladder);
    expect(parts.length).toBe(Math.ceil(asked / ladder.max));
    expect(parts.reduce((a, b) => a + b)).toBeGreaterThanOrEqual(asked);
  });
});

describe("planByCapacity（按显存容量定段数）", () => {
  it("容量只有 3 秒时，20 秒就拆成足够多段，而不是把片子砍成 3 秒", () => {
    const ladder = ladderOf(H3);
    const asked = framesFor(20);
    const cap = framesFor(3);
    const parts = planByCapacity(asked, ladder, cap);
    expect(parts.length).toBeGreaterThanOrEqual(Math.ceil(asked / cap));
    for (const frames of parts) expect(frames).toBeLessThanOrEqual(cap);
    const total = parts.reduce((a, b) => a + b);
    // 时长要台阶上去，不能被降成一段
    expect(total).toBeGreaterThanOrEqual(asked);
    expect(total - asked).toBeLessThanOrEqual(ladder.step * 2);
  });

  it("容量和上限一样大时不拆", () => {
    const ladder = ladderOf(H3);
    const asked = framesFor(10);
    expect(planByCapacity(asked, ladder, ladder.max)).toHaveLength(1);
  });
});
