import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 时间线选区的「放回去」机制。
 *
 * 真机症状是拖选中蓝色高亮反复消失：一次运行里会有若干条路径整块换掉正文节点
 * （历史行落位、chunk 重排、链接体检改标……），节点一换浏览器就把选区折叠掉。
 * 这里锁死三条：同一份文本被换掉后选区要放回去、内容真变了不许乱搬、读者重新按下后旧快照作废。
 */

interface FakeText {
  nodeType: 3;
  data: string;
  isConnected: boolean;
  parentElement: FakeEl | null;
}

interface FakeEl {
  nodeType: 1;
  isConnected: boolean;
  closest(selector: string): FakeEl | null;
}

type Listener = (event: unknown) => void;

function makeState(parts: string[]) {
  const root = {
    nodeType: 1 as const,
    isConnected: true,
    closest: (selector: string) => (selector.includes(".conversation") ? root : null),
    contains: (node: Node) => texts.includes(node as unknown as FakeText),
  } as FakeEl & { contains(node: unknown): boolean };

  let texts: FakeText[] = [];

  const build = (next: string[]): FakeText[] =>
    next.map((data) => {
      const inner = {
        nodeType: 1 as const,
        isConnected: true,
        closest: (selector: string) => root.closest(selector),
        parentElement: null as FakeEl | null,
      };
      const text: FakeText = { nodeType: 3, data, isConnected: true, parentElement: inner };
      return text;
    });

  texts = build(parts);
  root.contains = (node: unknown) => texts.includes(node as FakeText);

  return {
    root,
    get texts() {
      return texts;
    },
    /** 模拟 innerHTML 整块重写：旧节点被摘掉（isConnected=false），换成一批新节点。 */
    replace(next: string[]) {
      for (const old of texts) old.isConnected = false;
      texts = build(next);
    },
    plain() {
      return texts.map((t) => t.data).join("");
    },
  };
}

function installDom() {
  const state = makeState(["历史正文甲的", "第二段的内容", "流式正文"]);

  let texts = state.texts;
  const bus = new Map<string, Set<Listener>>();
  const add = (type: string, fn: Listener) => {
    const set = bus.get(type) ?? new Set<Listener>();
    set.add(fn);
    bus.set(type, set);
  };
  const fire = (type: string, event: unknown) => {
    for (const fn of [...(bus.get(type) ?? [])]) fn(event);
  };

  const absOf = (container: unknown, offset: number): number => {
    if (container === state.root) return offset;
    const index = texts.indexOf(container as FakeText);
    if (index < 0) throw new Error("range endpoint outside transcript");
    let total = 0;
    for (let i = 0; i < index; i += 1) total += texts[i]!.data.length;
    return total + offset;
  };

  type Range = {
    startContainer: FakeText | null;
    startOffset: number;
    endContainer: FakeText | null;
    endOffset: number;
    start: number;
    end: number;
    selectNodeContents(el: unknown): void;
    setStart(node: FakeText, offset: number): void;
    setEnd(node: FakeText, offset: number): void;
    toString(): string;
  };

  const createRange = (): Range => {
    const range: Range = {
      startContainer: null,
      startOffset: 0,
      endContainer: null,
      endOffset: 0,
      start: 0,
      end: 0,
      selectNodeContents(el) {
        expect(el).toBe(state.root);
        range.start = 0;
        range.end = state.plain().length;
      },
      setStart(node, offset) {
        range.startContainer = node;
        range.startOffset = offset;
        range.start = absOf(node, offset);
      },
      setEnd(node, offset) {
        range.endContainer = node;
        range.endOffset = offset;
        range.end = absOf(node, offset);
      },
      toString: () => state.plain().slice(range.start, range.end),
    };
    return range;
  };

  const selection: {
    isCollapsed: boolean;
    rangeCount: number;
    startContainer: FakeText | null;
    startOffset: number;
    endContainer: FakeText | null;
    endOffset: number;
    getRangeAt(): unknown;
    setBaseAndExtent(s: FakeText, so: number, e: FakeText, eo: number): void;
    text(): string;
  } = {
    isCollapsed: true,
    rangeCount: 0,
    startContainer: null,
    startOffset: 0,
    endContainer: null,
    endOffset: 0,
    getRangeAt: () => ({
      startContainer: selection.startContainer,
      startOffset: selection.startOffset,
      endContainer: selection.endContainer,
      endOffset: selection.endOffset,
      intersectsNode: () => false,
      toString: () => selection.text(),
    }),
    setBaseAndExtent(s, so, e, eo) {
      selection.isCollapsed = false;
      selection.rangeCount = 1;
      selection.startContainer = s;
      selection.startOffset = so;
      selection.endContainer = e;
      selection.endOffset = eo;
    },
    text() {
      if (selection.isCollapsed || !selection.startContainer || !selection.endContainer) return "";
      const from = absOf(selection.startContainer, selection.startOffset);
      const to = absOf(selection.endContainer, selection.endOffset);
      return state.plain().slice(Math.min(from, to), Math.max(from, to));
    },
  };

  const frames: Array<() => void> = [];
  const observers: Array<{ flush(): void; disconnect(): void }> = [];

  class FakeObserver {
    private target: unknown = null;
    constructor(private readonly callback: () => void) {
      observers.push(this);
    }
    observe(target: unknown) {
      this.target = target;
    }
    disconnect() {
      this.target = null;
    }
    flush() {
      if (this.target) this.callback();
    }
  }

  const doc = {
    addEventListener: add,
    removeEventListener: (type: string, fn: Listener) => bus.get(type)?.delete(fn),
    createRange,
    createTreeWalker: (target: unknown) => {
      let index = -1;
      return {
        nextNode: () => {
          expect(target).toBe(state.root);
          index += 1;
          return index < texts.length ? texts[index] : null;
        },
      };
    },
  };
  const win = {
    addEventListener: add,
    removeEventListener: (type: string, fn: Listener) => bus.get(type)?.delete(fn),
    getSelection: () => selection,
  };

  Object.assign(globalThis, {
    window: win,
    document: doc,
    MutationObserver: FakeObserver,
    NodeFilter: { SHOW_TEXT: 4 },
    requestAnimationFrame: (fn: () => void) => {
      frames.push(fn);
      return frames.length;
    },
    cancelAnimationFrame: (id: number) => {
      frames[id - 1] = () => {};
    },
  });

  return {
    selection,
    /** 选中时间线里的一段文字（返回实际选中的文本，便于断言）。 */
    select(from: number, to: number) {
      texts = state.texts;
      const at = (offset: number) => {
        let rest = offset;
        for (const text of texts) {
          if (rest <= text.data.length) return { node: text, offset: rest };
          rest -= text.data.length;
        }
        throw new Error("offset past transcript");
      };
      const first = at(from);
      const last = at(to);
      selection.setBaseAndExtent(first.node, first.offset, last.node, last.offset);
      fire("selectionchange", {});
      return selection.text();
    },
    /** 正文被整块重写：旧节点摘掉、选区被浏览器折叠，然后观察器收到通知。 */
    rewrite(next: string[]) {
      state.replace(next);
      texts = state.texts;
      selection.isCollapsed = true;
      selection.rangeCount = 0;
      selection.startContainer = null;
      selection.endContainer = null;
      fire("selectionchange", {});
    },
    pointerDown() {
      fire("pointerdown", { button: 0, target: texts[0] ?? state.root });
    },
    notifyMutation() {
      for (const observer of observers) observer.flush();
    },
    /** 走完这一帧：MutationObserver 之后才会请求动画帧。 */
    runFrame() {
      const pending = frames.splice(0, frames.length);
      for (const fn of pending) fn();
    },
  };
}

async function load() {
  vi.resetModules();
  const mod = await import("@laji/ui/selection-restore");
  mod.installSelectionRestore();
  return mod;
}

describe("selection-restore", () => {
  let env: ReturnType<typeof installDom>;

  beforeEach(() => {
    env = installDom();
  });

  it("正文被整块重写后，按字符偏移把选区放回同一段文字", async () => {
    await load();
    const picked = env.select(2, 9);
    expect(picked).toBe("正文甲的第二段");

    env.rewrite(["历史正文甲的", "第二段的内容", "流式正文"]);
    expect(env.selection.isCollapsed).toBe(true);

    env.notifyMutation();
    env.runFrame();

    expect(env.selection.isCollapsed).toBe(false);
    expect(env.selection.text()).toBe(picked);
  });

  it("重写后那一段文字真的变了就不搬选区，避免落到别的句子上", async () => {
    await load();
    env.select(2, 9);

    env.rewrite(["历史正文乙的", "别的段落内容", "流式正文"]);
    env.notifyMutation();
    env.runFrame();

    expect(env.selection.isCollapsed).toBe(true);
    expect(env.selection.text()).toBe("");
  });

  it("读者重新按下鼠标后，上一次的快照不再生效", async () => {
    await load();
    env.select(2, 9);
    env.pointerDown();

    env.rewrite(["历史正文甲的", "第二段的内容", "流式正文"]);
    env.notifyMutation();
    env.runFrame();

    expect(env.selection.isCollapsed).toBe(true);
  });

  it("反向拖选（终点在起点之前）同样按偏移放回", async () => {
    await load();
    const picked = env.select(9, 2);

    env.rewrite(["历史正文甲的", "第二段的内容", "流式正文"]);
    env.notifyMutation();
    env.runFrame();

    expect(env.selection.isCollapsed).toBe(false);
    expect(env.selection.text()).toBe(picked);
  });
});
