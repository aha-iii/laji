import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 时间线选字冻结的开关行为。
 *
 * 真机症状是「运行中时间线上的文字选不上」：`.md-chunk` 每个流式批次整块换 innerHTML，
 * 选区端点节点一换浏览器就丢掉选区。修法是选字期间冻结正文，所以这里锁死的是冻结的
 * 进入/退出条件 —— 尤其不能因为一个残留选区把正文永久冻住，也不能让选中历史内容挡住
 * 正在生成的新内容。
 */

type Listener = (event: unknown) => void;

interface FakeNode {
  nodeType: number;
  isConnected: boolean;
  parentElement?: FakeNode | null;
  closest(selector: string): FakeNode | null;
}

function fakeEl(insideTranscript: boolean): FakeNode {
  const node: FakeNode = {
    nodeType: 1,
    isConnected: true,
    closest: (selector: string) =>
      insideTranscript && selector.includes(".conversation") ? node : null,
  };
  return node;
}

function fakeText(parent: FakeNode): FakeNode {
  // 真实 Text 节点从 parentElement 起算祖先；transcriptOf 走的就是这条。
  return { nodeType: 3, isConnected: true, parentElement: parent, closest: parent.closest };
}

function installDom() {
  const bus = new Map<string, Set<Listener>>();
  const add = (type: string, fn: Listener) => {
    const set = bus.get(type) ?? new Set<Listener>();
    set.add(fn);
    bus.set(type, set);
  };
  const fire = (type: string, event: unknown) => {
    for (const fn of [...(bus.get(type) ?? [])]) fn(event);
  };

  /** 正在流式重建的正文块，由 `live` 决定；选区与它相交才算需要冻结。 */
  let live: FakeNode[] = [];

  const selection = {
    isCollapsed: true,
    rangeCount: 0,
    startContainer: null as FakeNode | null,
    endContainer: null as FakeNode | null,
    getRangeAt: () => ({
      startContainer: selection.startContainer,
      endContainer: selection.endContainer,
      intersectsNode: (el: FakeNode) => live.includes(el),
    }),
  };

  const classes = new Set<string>();
  const win = {
    addEventListener: add,
    removeEventListener: (type: string, fn: Listener) => bus.get(type)?.delete(fn),
    getSelection: () => (selection.rangeCount === 0 ? null : selection),
  };
  const doc = {
    documentElement: {
      classList: {
        toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
        remove: (name: string) => classes.delete(name),
      },
    },
    addEventListener: add,
    removeEventListener: (type: string, fn: Listener) => bus.get(type)?.delete(fn),
    querySelectorAll: (selector: string) => (selector.includes(".md-streaming") ? live : []),
  };

  Object.assign(globalThis, { window: win, document: doc });

  return {
    classes,
    pointerDown(target: FakeNode) {
      fire("pointerdown", { button: 0, target });
    },
    pointerUp() {
      fire("pointerup", { button: 0 });
    },
    /** 造一个选区：端点落在 `node` 里，且是否与正在流式的块相交由 `intersectsLive` 决定。 */
    select(node: FakeNode, intersectsLive: boolean) {
      const chunk = fakeEl(false);
      live = intersectsLive ? [chunk] : [];
      selection.isCollapsed = false;
      selection.rangeCount = 1;
      selection.startContainer = fakeText(node);
      selection.endContainer = fakeText(node);
      fire("selectionchange", {});
    },
    collapseSelection() {
      selection.isCollapsed = true;
      selection.rangeCount = 0;
      selection.startContainer = null;
      selection.endContainer = null;
      fire("selectionchange", {});
    },
    detachSelectionNodes() {
      selection.isCollapsed = false;
      selection.rangeCount = 1;
      selection.startContainer = { ...fakeEl(true), isConnected: false };
      selection.endContainer = { ...fakeEl(true), isConnected: false };
      fire("selectionchange", {});
    },
  };
}

async function load() {
  vi.resetModules();
  const mod = await import("@laji/ui/selection-hold");
  // 真实界面里 Markdown 一挂载就订阅（即开始跟踪），用例同样先起跟踪再造事件。
  mod.isSelectionHeld();
  return mod;
}

describe("selection-hold", () => {
  let env: ReturnType<typeof installDom>;

  beforeEach(() => {
    env = installDom();
  });

  it("在时间线内按下鼠标就冻结，松手且没有选区后恢复", async () => {
    const hold = await load();
    expect(hold.isSelectionHeld()).toBe(false);

    env.pointerDown(fakeEl(true));
    expect(hold.isSelectionHeld()).toBe(true);
    expect(hold.isStreamingSelectionHeld()).toBe(true);
    expect(env.classes.has(hold.SELECTION_HOLD_CLASS)).toBe(true);

    env.pointerUp();
    expect(hold.isSelectionHeld()).toBe(false);
    expect(hold.isStreamingSelectionHeld()).toBe(false);
    expect(env.classes.has(hold.SELECTION_HOLD_CLASS)).toBe(false);
  });

  it("时间线外的按下（输入框、按钮、侧栏）不冻结正文", async () => {
    const hold = await load();
    env.pointerDown(fakeEl(false));
    expect(hold.isSelectionHeld()).toBe(false);
  });

  it("选区压住正在流式的正文：松手后继续冻结，直到选区被清掉", async () => {
    const hold = await load();
    const row = fakeEl(true);

    env.pointerDown(row);
    env.select(row, true);
    env.pointerUp();
    expect(hold.isSelectionHeld()).toBe(true);
    expect(hold.isStreamingSelectionHeld()).toBe(true);

    // 点了别处、选区消失，流式更新才放回来。
    env.collapseSelection();
    expect(hold.isSelectionHeld()).toBe(false);
  });

  it("只选中历史正文时保留选区，新内容照常刷新", async () => {
    const hold = await load();
    env.select(fakeEl(true), false);
    env.pointerUp();
    expect(hold.isSelectionHeld()).toBe(true);
    expect(hold.isStreamingSelectionHeld()).toBe(false);
    expect(env.classes.has(hold.SELECTION_HOLD_CLASS)).toBe(true);
    env.collapseSelection();
    expect(hold.isSelectionHeld()).toBe(false);
  });

  it("从流式正文反向拖回历史正文后，仅解除正文冻结", async () => {
    const hold = await load();
    const row = fakeEl(true);
    env.select(row, true);
    expect(hold.isStreamingSelectionHeld()).toBe(true);
    env.select(row, false);
    expect(hold.isSelectionHeld()).toBe(true);
    expect(hold.isStreamingSelectionHeld()).toBe(false);
  });

  it("端点节点已被移除的残留选区不会永久冻住正文", async () => {
    const hold = await load();
    env.detachSelectionNodes();
    expect(hold.isSelectionHeld()).toBe(false);
  });

  it("订阅者只在冻结状态翻转时收到通知", async () => {
    const hold = await load();
    const seen: boolean[] = [];
    const stop = hold.subscribeSelectionHold(() => seen.push(hold.isSelectionHeld()));

    env.pointerDown(fakeEl(true));
    env.pointerDown(fakeEl(true));
    env.pointerUp();

    expect(seen).toEqual([true, false]);
    stop();
  });
});
