// 显存预算的回归锁。
//
// 锁的是这台机器上四个真实的报错/成功样本：一旦有人改了系数，这里会红，
// 而不是等用户点一次生成、等十几分钟，换来一句「失败」。

import { describe, expect, it } from "vitest";

import {
  availableGb,
  estimateVideoGb,
  fitCanvas,
  forgetAvailableGb,
  noteAvailableGb,
  readAvailableGb,
  readNeededGb,
} from "../src/main/studio-budget";

/** 引擎自己报出来的需求量（GB）。数字化之后就是我们的拟合目标。 */
const SAMPLES = [
  { name: "1280x736 x 124（带 attention cache）", w: 1280, h: 736, frames: 124, cached: true, gb: 30.9 + 16.6 },
  { name: "1728x736 x 124（turbo）", w: 1728, h: 736, frames: 124, cached: false, gb: 35.8 },
  { name: "1120x480 x 243（带 attention cache）", w: 1120, h: 480, frames: 243, cached: true, gb: 51.6 },
  { name: "832x480 x 73（实测成功）", w: 832, h: 480, frames: 73, cached: false, gb: 20.6 },
];

describe("estimateVideoGb", () => {
  for (const s of SAMPLES) {
    it(`对得上引擎报的 ${s.name}`, () => {
      const got = estimateVideoGb({ width: s.w, height: s.h, frames: s.frames, cached: s.cached }).gb;
      const err = Math.abs(got - s.gb) / s.gb;
      expect(err, `${got} vs ${s.gb}`).toBeLessThan(0.15);
    });
  }

  it("同帧数下画幅越宽越贵（21:9 比 16:9 吃显存）", () => {
    const wide = estimateVideoGb({ width: 1120, height: 480, frames: 73 }).gb;
    const normal = estimateVideoGb({ width: 832, height: 480, frames: 73 }).gb;
    expect(wide).toBeGreaterThan(normal);
  });
});

describe("readAvailableGb / readNeededGb", () => {
  it("从引擎原文里抽出两个数", () => {
    const text =
      "1728x736 x 124 frames needs ~35.8 GB (17.4 GB DiT + 18.4 GB for 47610 sequence rows) but 25.5 GB is available: use a smaller canvas";
    expect(readNeededGb(text)).toBe(35.8);
    expect(readAvailableGb(text)).toBe(25.5);
  });

  it("格式对不上就返回 null，不瞎猜", () => {
    expect(readAvailableGb("something else entirely")).toBeNull();
    expect(readNeededGb("no numbers here")).toBeNull();
  });
});

describe("noteAvailableGb", () => {
  it("只认更小的实测值，不让一次抖动把预算抬回去", () => {
    forgetAvailableGb();
    expect(availableGb()).toBe(25);
    noteAvailableGb(28.4);
    expect(availableGb()).toBe(28.4);
    noteAvailableGb(22.1);
    noteAvailableGb(30);
    expect(availableGb()).toBe(22.1);
    forgetAvailableGb();
    expect(availableGb()).toBe(25);
  });
});

describe("fitCanvas", () => {
  const candidates = [
    { resolution: "720p", width: 1280, height: 736, frames: 124 },
    { resolution: "720p", width: 1280, height: 736, frames: 73 },
    { resolution: "480p", width: 832, height: 480, frames: 124 },
    { resolution: "480p", width: 832, height: 480, frames: 73 },
  ];

  it("显存紧的时候退到装得下的那一档", () => {
    const got = fitCanvas(candidates, 25);
    expect(got?.resolution).toBe("480p");
    expect(got?.gb).toBeLessThanOrEqual(25);
  });

  it("宽裕的时候不白降", () => {
    const got = fitCanvas(candidates, 200);
    expect(got?.resolution).toBe("720p");
    expect(got?.frames).toBe(124);
  });

  it("连最小一档都装不下就返回 null，让调用方直接报错而不是白撞 400", () => {
    expect(fitCanvas(candidates, 4)).toBeNull();
  });
});
