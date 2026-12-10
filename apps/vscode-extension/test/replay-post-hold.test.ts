import { describe, expect, it } from "vitest";

import { ReplayPostHold } from "../src/panel/replay-post-hold";

/** 手动时钟：把 `setTimer` 收起来，测试自己决定什么时候到点。 */
function harness() {
  const released: boolean[] = [];
  let timer: (() => void) | null = null;
  let cleared = 0;
  const hold = new ReplayPostHold({
    onRelease: (dirty) => released.push(dirty),
    setTimer: (fn) => {
      timer = fn;
      return 1;
    },
    clearTimer: () => {
      cleared += 1;
    },
  });
  return {
    hold,
    released,
    cleared: () => cleared,
    fire: () => timer?.(),
    hasTimer: () => timer !== null,
  };
}

describe("ReplayPostHold", () => {
  it("suppresses held rows and remembers that one arrived", () => {
    const h = harness();
    h.hold.hold(["r1", "r2"]);
    expect(h.hold.noteHeld("r1")).toBe(true);
    expect(h.hold.noteHeld("r2")).toBe(true);
    // 未被按住的轮次照常逐条发。
    expect(h.hold.noteHeld("r3")).toBe(false);
  });

  it("releases when the last held run finishes and then asks for one snapshot", () => {
    const h = harness();
    h.hold.hold(["r1", "r2"]);
    expect(h.hold.noteHeld("r1")).toBe(true);
    h.hold.finish("r1");
    expect(h.hold.active).toBe(true);
    expect(h.released).toEqual([]);
    h.hold.finish("r2");
    expect(h.hold.active).toBe(false);
    expect(h.released).toEqual([true]);
    expect(h.hold.noteHeld("r1")).toBe(false);
    expect(h.cleared()).toBeGreaterThan(0);
  });

  it("does not ask for a snapshot when nothing was held back", () => {
    // 按住期间一条行都没压下：再发一份整对话只是白让渲染端重排一次。
    const h = harness();
    h.hold.hold(["r1"]);
    h.hold.finish("r1");
    expect(h.released).toEqual([]);
  });

  it("releases on the timer when a subscription never ends", () => {
    // 断线重连 / 取消 / 未终态的回放：没有这条兜底，之后的实时行永远不出现。
    const h = harness();
    h.hold.hold(["r1"]);
    h.hold.noteHeld("r1");
    expect(h.hasTimer()).toBe(true);
    h.fire();
    expect(h.hold.active).toBe(false);
    expect(h.released).toEqual([true]);
    expect(h.hold.noteHeld("r1")).toBe(false);
  });

  it("extends rather than restarts the batch on repeated holds", () => {
    const h = harness();
    h.hold.hold(["r1"]);
    h.hold.hold(["r2"]);
    expect(h.hold.holds("r1")).toBe(true);
    expect(h.hold.holds("r2")).toBe(true);
    // 第二次 hold 必须重排计时器（而不是提前释放），也必须是同一个批次。
    expect(h.cleared()).toBeGreaterThan(0);
    expect(h.released).toEqual([]);
  });

  it("ignores an empty batch and stays inert", () => {
    const h = harness();
    h.hold.hold([]);
    expect(h.hold.active).toBe(false);
    expect(h.hold.noteHeld("r1")).toBe(false);
    h.hold.finish("r1");
    expect(h.released).toEqual([]);
  });

  it("dispose clears the batch without a snapshot", () => {
    const h = harness();
    h.hold.hold(["r1"]);
    h.hold.noteHeld("r1");
    h.hold.dispose();
    expect(h.hold.active).toBe(false);
    expect(h.released).toEqual([]);
  });

  it("hands every suppressed row back in order instead of dropping it", () => {
    // 不丢行是这个模块的硬约束：VS Code 的快照走不可信合并，丢了没人补。
    const flushed: number[][] = [];
    const hold = new ReplayPostHold<number>({ onRelease: () => {}, onFlush: (items) => flushed.push([...items]) });
    hold.hold(["r1"]);
    for (const n of [1, 2, 3]) expect(hold.noteHeld("r1", n)).toBe(true);
    expect(hold.pending()).toBe(3);
    hold.release();
    expect(flushed).toEqual([[1, 2, 3]]);
    expect(hold.pending()).toBe(0);
  });

  it("flushes buffered rows before reporting dirty so the snapshot sees them", () => {
    const order: string[] = [];
    const hold = new ReplayPostHold<number>({
      onFlush: () => order.push("flush"),
      onRelease: () => order.push("snapshot"),
    });
    hold.hold(["r1"]);
    hold.noteHeld("r1", 1);
    hold.finish("r1");
    expect(order).toEqual(["flush", "snapshot"]);
  });

  it("drain hands rows over mid-hold without releasing the batch", () => {
    // 长回放靠这两条接口把内存开支分散：调用方超上限就先 drain 一批。
    const hold = new ReplayPostHold<number>({ onRelease: () => {} });
    hold.hold(["r1"]);
    hold.noteHeld("r1", 1);
    hold.noteHeld("r1", 2);
    expect(hold.drain()).toEqual([1, 2]);
    expect(hold.pending()).toBe(0);
    expect(hold.active).toBe(true);
    hold.noteHeld("r1", 3);
    hold.finish("r1");
    expect(hold.pending()).toBe(0, "释放后缓冲不再残留");
  });

  it("does not flush when nothing was suppressed", () => {
    const flushed: number[][] = [];
    const hold = new ReplayPostHold<number>({ onRelease: () => {}, onFlush: (items) => flushed.push([...items]) });
    hold.hold(["r1"]);
    expect(hold.noteHeld("r2", 1)).toBe(false);
    hold.finish("r1");
    expect(flushed).toEqual([]);
  });
});
