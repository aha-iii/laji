// DSH 客户端兼容层的契约测试。
//
// 这里测的是「插件拿到的东西对不对」，不是渲染效果：真画出来由渲染层负责，
// 但 require 拿不到组件、slots 的 generator 契约读错、Switch 回调收错了类型，
// 都会表现为「装了没反应」——那是最难查的一类。
//
// 环境是 node（仓里没有 jsdom），所以 DOM 与 createRoot 都用最小替身：
// 插槽宿主的副作用（往 body 挂节点）在 mountOverlay 里，替身足以让逻辑跑通。

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-dom/client", () => ({
  createRoot: () => ({ render: () => {}, unmount: () => {} }),
}));

import { createDshClientServices } from "../src/renderer/dsh-client-services";
import { dshUiPrimitives } from "../src/renderer/dsh-ui-primitives";

interface FakeEl {
  dataset: Record<string, string>;
  style: { cssText: string };
  appendChild(): void;
  remove(): void;
}

function fakeEl(): FakeEl {
  return { dataset: {}, style: { cssText: "" }, appendChild: () => {}, remove: () => {} };
}

beforeEach(() => {
  const store = new Map<string, string>();
  (globalThis as unknown as { document: unknown }).document = {
    documentElement: { lang: "zh-CN" },
    body: { appendChild: () => {} },
    createElement: () => fakeEl(),
  };
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
});

describe("dsh-client-ui-primitives shim", () => {
  it("serves the components the market's client bundles require", () => {
    const lib = dshUiPrimitives as Record<string, unknown>;
    expect(typeof lib.Button).toBe("function");
    expect(typeof lib.Input).toBe("function");
    expect(typeof lib.Switch).toBe("function");
  });

  it("never hands back undefined for an unknown component", () => {
    // `<Dialog />` 拿到 undefined 会让 React 抛错、整个插件白屏，所以认不出的名字
    // 也要给一个能渲染的兜底组件。
    const lib = dshUiPrimitives as Record<string, unknown>;
    expect(typeof lib.Dialog).toBe("function");
    expect(typeof lib.SomeFutureWidget).toBe("function");
    expect(lib.$$typeof).toBeUndefined();
    expect(lib.__esModule).toBeUndefined();
  });
});

describe("dsh client services", () => {
  it("runs the slots.inject generator and collects what it yields", () => {
    const svc = createDshClientServices("demo.plugin");
    const disposed: string[] = [];
    const slots = svc.slots as {
      inject(slot: string, gen: () => Generator<unknown, unknown, unknown>): () => void;
      register(spec: { name: string; key: string }, component: unknown): () => void;
      list(): string[];
    };

    // dsh-pet / whale-girl 的实际写法：generator 里 yield 一次 register。
    slots.inject("shell.overlay", function* () {
      yield slots.register({ name: "shell.overlay", key: "pet" }, () => null);
      yield () => disposed.push("off");
      return undefined;
    });

    expect(slots.list()).toContain("shell.overlay");

    svc.dispose();
    expect(disposed).toEqual(["off"]);
  });

  it("register returns a disposer that removes just that registration", () => {
    const svc = createDshClientServices("demo.plugin");
    const slots = svc.slots as {
      register(spec: { name: string; key: string }, component: unknown): () => void;
      list(): string[];
    };
    const off = slots.register({ name: "shell.overlay", key: "a" }, () => null);
    slots.register({ name: "shell.overlay", key: "b" }, () => null);
    off();
    expect(slots.list().length).toBe(1);
    svc.dispose();
  });

  it("locale.register + bind resolves keys and substitutes vars", () => {
    const svc = createDshClientServices("demo.plugin");
    const locale = svc.locale as {
      register(ns: string, dicts: Record<string, Record<string, string>>): () => void;
      bind(ns: string): (key: string, vars?: Record<string, unknown>) => string;
    };
    locale.register("settings", { zh: { title: "设置", count: "共 {n} 项" } });
    const t = locale.bind("settings");
    expect(t("title")).toBe("设置");
    expect(t("count", { n: 3 })).toBe("共 3 项");
    expect(t("missing")).toBe("missing");
    svc.dispose();
  });

  it("configForms.get gives a snapshot/subscribe scope that persists", () => {
    const svc = createDshClientServices("demo.plugin");
    const forms = svc.configForms as {
      get(ns: string): {
        getSnapshot(): unknown;
        subscribe(fn: () => void): () => void;
        set(patch: Record<string, unknown>): void;
      };
      whileServed(namespaces: string[], fn: () => (() => void) | void): () => void;
    };
    const scope = forms.get("ui");
    let hits = 0;
    scope.subscribe(() => {
      hits += 1;
    });
    scope.set({ theme: "dark" });
    expect(scope.getSnapshot()).toEqual({ theme: "dark" });
    expect(hits).toBe(1);

    // whileServed 立刻执行并返回它给的 off —— 命名空间在 Laji 里总被视为已服务。
    let served = 0;
    const off = forms.whileServed(["ui"], () => {
      served += 1;
      return () => {};
    });
    expect(served).toBe(1);
    expect(typeof off).toBe("function");
    svc.dispose();
  });

  it("provide/get round-trips plugin services and records degraded ones", () => {
    const svc = createDshClientServices("demo.plugin");
    svc.provide("petApi7340", { call: () => 1 });
    expect((svc.get("petApi7340") as { call(): number }).call()).toBe(1);
    // 会话类服务调用不抛，但会进降级清单 —— 卡片据此说明哪一项没接。
    (svc.connection as { on(): void }).on();
    expect(svc.unsupported).toContain("connection");
    svc.dispose();
  });
});
