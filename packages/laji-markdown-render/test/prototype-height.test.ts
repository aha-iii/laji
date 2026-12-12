import { describe, expect, it } from "vitest";

import {
  MAX_PREVIEW_HEIGHT,
  PrototypeHeightGate,
  recallPreviewHeight,
  rememberPreviewHeight,
} from "../src/legacy/prototype-height";

describe("PrototypeHeightGate", () => {
  it("首次上报直接接受", () => {
    const gate = new PrototypeHeightGate();
    expect(gate.accept(540)).toBe(540);
  });

  it("吃掉 100vh / scrollHeight 的每帧 +2 回授", () => {
    const gate = new PrototypeHeightGate();
    gate.accept(540);
    // 页面把 iframe 视口当内容：540 → 542 → 544 → …
    expect(gate.accept(542)).toBeUndefined();
    expect(gate.accept(544)).toBeUndefined();
    expect(gate.accept(546)).toBeUndefined();
  });

  it("真实增长照收", () => {
    const gate = new PrototypeHeightGate();
    gate.accept(540);
    expect(gate.accept(760)).toBe(760);
  });

  it("缩小照收", () => {
    const gate = new PrototypeHeightGate();
    gate.accept(760);
    expect(gate.accept(410)).toBe(410);
  });

  it("动画缓慢撑高：同一个目标值第二次出现就认", () => {
    const gate = new PrototypeHeightGate();
    gate.accept(540);
    expect(gate.accept(542)).toBeUndefined();
    expect(gate.accept(542)).toBe(542);
  });

  it("换内容后闸门归零", () => {
    const gate = new PrototypeHeightGate();
    gate.accept(540);
    gate.accept(542);
    gate.reset();
    expect(gate.accept(300)).toBe(300);
    expect(MAX_PREVIEW_HEIGHT).toBe(1200);
  });
});

/* 高度记忆在 node 环境里没有 localStorage：读写都必须安静地退场，不能把预览于弄挂。 */
describe("高度记忆", () => {
  it("没有 localStorage 时读不到，写不抛", () => {
    expect(recallPreviewHeight("docs/prototypes/a.html")).toBeUndefined();
    expect(() => rememberPreviewHeight("docs/prototypes/a.html", 640)).not.toThrow();
  });
});
