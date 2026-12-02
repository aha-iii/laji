// DSH 客户端 cordis 服务的兼容层。
//
// DSH 的界面插件在 `apply(ctx)` 里拿到的 ctx 是 cordis 上下文，靠 ctx 上的服务
// 干活：`slots` 往宿主插槽里塞组件、`locale` 注册文案、`configForms` 提供设置表单
// 的取值与订阅、`connection` 收发会话事件、`remote` 走命令通道。
//
// 实测两个市场样本（whale-girl / dsh-pet）用到的面，逐个对齐：
//   slots.inject(slot, function* () { yield slots.register({ name, key, order }, C) })
//   locale.register(ns, dicts) / locale.bind(ns) -> (key, vars?) => string
//   configForms.get(ns) -> { getSnapshot(), subscribe(fn), set(patch) }
//   configForms.whileServed([ns], fn) -> off
//   ctx.provide(name, value) / ctx.get(name)
//
// 这个兼容层**不是**在假装服务都在：`connection` / `remote` / `commandUi` 生成的是
// 可观察的空壳（调用不抛、记进 `unsupported`），`slots` 则真把组件画出来 ——
// 「装了没反应」比「少一个按钮」更糟，所以插槽是唯一必须真正落地的一项。
import * as React from "react";
import { createRoot } from "react-dom/client";

import { registerPluginEntry } from "./plugin-entries";

export interface DshSlotHost {
  dispose(): void;
}

interface SlotRegistration {
  ownerId: string;
  slot: string;
  key: string;
  order: number;
  component: unknown;
  locale?: string;
}

/** 全进程共享的插槽表：插件注册，宿主在固定落点上渲染。 */
const registrations: SlotRegistration[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* 一个渲染器出错不该拖住其它插件 */
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 注册表变了就重画：插槽内容是插件给的组件，只能由注册表驱动。 */
function useRegistryVersion(): void {
  const [, force] = React.useState(0);
  React.useEffect(() => subscribe(() => force((n) => n + 1)), []);
}

function slotEntries(slot: string): SlotRegistration[] {
  return registrations
    .filter((r) => r.slot === slot)
    .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
}

/** 把插槽名分成「全局浮层」和「插件面板」两档。 */
function classifySlot(slot: string): "overlay" | "panel" {
  if (slot === "shell.overlay" || slot.endsWith(".overlay") || slot === "toast") return "overlay";
  return "panel";
}

function SlotComponent(props: { entry: SlotRegistration }): React.ReactElement {
  return React.createElement(
    "div",
    { "data-dsh-slot": props.entry.slot, "data-dsh-owner": props.entry.ownerId },
    React.createElement(props.entry.component as React.ComponentType<Record<string, never>>, {}),
  );
}

/** 一个具名插槽的内容；没有注册项时什么都不画。 */
function SlotView(props: { slot: string }): React.ReactElement | null {
  useRegistryVersion();
  const entries = slotEntries(props.slot);
  if (entries.length === 0) return null;
  return React.createElement(
    React.Fragment,
    null,
    ...entries.map((entry) => React.createElement(SlotComponent, { key: `${entry.ownerId}#${entry.key}`, entry })),
  );
}

/**
 * `shell.overlay` 这类全局插槽直接挂在 body 上：桌宠 / 挂件都在这一层。
 * 容器本身 `pointer-events:none`，只有插件自己的节点接事件 —— 否则一个全屏
 * 浮层会把整个界面盖死。
 */
function mountOverlay(slot: string): DshSlotHost {
  const host = document.createElement("div");
  host.dataset.dshSlotHost = slot;
  host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:60;display:contents";
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(
    React.createElement(
      "div",
      { style: { position: "fixed", inset: 0, pointerEvents: "none" } },
      React.createElement(SlotView, { slot }),
    ),
  );
  return {
    dispose() {
      root.unmount();
      host.remove();
    },
  };
}

/**
 * 非浮层插槽（`sidebar.right.pane.tab` / `plugins.bundle.config` …）在 Laji 里没有
 * 一一对应的位置，落到插件中心给这个插件的一块面板：看得见、能操作，但不假装它
 * 在侧栏里。用户点插件托盘上的入口就能打开。
 */
function PanelView(props: { ownerId: string }): React.ReactElement | null {
  useRegistryVersion();
  const mine = registrations.filter((r) => r.ownerId === props.ownerId && classifySlot(r.slot) === "panel");
  if (mine.length === 0) return null;
  const slots = [...new Set(mine.map((r) => r.slot))];
  return React.createElement(
    React.Fragment,
    null,
    ...slots.map((slot) =>
      React.createElement(
        "div",
        { key: slot, style: { display: "flex", flexDirection: "column", gap: 6 } },
        React.createElement("div", { style: { fontSize: 11, opacity: 0.6 } }, slot),
        React.createElement(SlotView, { slot }),
      ),
    ),
  );
}

function mountPanel(ownerId: string): () => void {
  const host = document.createElement("div");
  host.dataset.dshPanelHost = ownerId;
  host.style.cssText = "display:flex;flex-direction:column;gap:12px;padding:4px";
  const root = createRoot(host);
  root.render(React.createElement(PanelView, { ownerId }));
  const handle = registerPluginEntry(ownerId, {
    id: "dsh-slots",
    label: "插件面板",
    icon: "plug",
    open: () => {
      /* embed 面板由插件中心直接展开，open 只是兜底 */
    },
    mount(container: HTMLElement) {
      container.appendChild(host);
      return () => {
        host.remove();
      };
    },
  });
  return () => {
    handle.dispose();
    root.unmount();
    host.remove();
  };
}

/** 插件注册的本地化文案：`locale.register(ns, { zh, en })`。 */
const DICT: Record<string, Record<string, string>> = {};

function currentLang(): "zh" | "en" {
  const raw = (document.documentElement.lang || "zh").toLowerCase();
  return raw.startsWith("en") ? "en" : "zh";
}

function createLocale(): Record<string, unknown> {
  return {
    register(namespace: string, dicts: Record<string, Record<string, string>> = {}) {
      DICT[namespace] = { ...(DICT[namespace] ?? {}), ...(dicts[currentLang()] ?? dicts.zh ?? {}) };
      return () => {
        delete DICT[namespace];
      };
    },
    bind(namespace: string) {
      return (key: string, vars?: Record<string, unknown>) => {
        let text = DICT[namespace]?.[key] ?? key;
        if (vars !== undefined) {
          for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, String(v));
        }
        return text;
      };
    },
    t: (key: string) => key,
  };
}

/**
 * 设置表单的取值作用域。DSH 的 `configForms.get(ns)` 给的是「快照 + 订阅」，
 * 值存在渲染层 localStorage（键带插件 id）。放 localStorage 而不是内存：
 * 插件面板关掉再打开、窗口重开，用户填过的值应该还在。
 */
function createConfigForms(ownerId: string): Record<string, unknown> {
  const key = `laji.dsh.config.${ownerId}`;
  const read = (): Record<string, unknown> => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? {} : (JSON.parse(raw) as Record<string, unknown>);
    } catch {
      return {};
    }
  };
  const scopes = new Map<
    string,
    { getSnapshot: () => unknown; subscribe: (fn: () => void) => () => void; set: (patch: Record<string, unknown>) => void }
  >();
  return {
    get(namespace: string) {
      const existing = scopes.get(namespace);
      if (existing !== undefined) return existing;
      const watchers = new Set<() => void>();
      const scope = {
        getSnapshot: () => read()[namespace] ?? {},
        subscribe: (fn: () => void) => {
          watchers.add(fn);
          return () => {
            watchers.delete(fn);
          };
        },
        set: (patch: Record<string, unknown>) => {
          const doc = read();
          doc[namespace] = { ...((doc[namespace] as Record<string, unknown>) ?? {}), ...patch };
          try {
            localStorage.setItem(key, JSON.stringify(doc));
          } catch {
            /* 配额满了不该让设置面板崩掉 */
          }
          for (const fn of [...watchers]) {
            try {
              fn();
            } catch {
              /* 单个订阅者失败不影响其它 */
            }
          }
        },
      };
      scopes.set(namespace, scope);
      return scope;
    },
    /** 这个命名空间总被视为「已服务」：Laji 没有延迟加载的配置服务。 */
    whileServed(_namespaces: string[], fn: () => (() => void) | void) {
      const off = fn();
      return typeof off === "function" ? off : () => {};
    },
  };
}

export interface DshClientServices {
  slots: Record<string, unknown>;
  locale: Record<string, unknown>;
  configForms: Record<string, unknown>;
  connection: Record<string, unknown>;
  remote: Record<string, unknown>;
  commandUi: Record<string, unknown>;
  transient: Record<string, unknown>;
  provide(name: string, value: unknown): void;
  get(name: string): unknown;
  /** 降级清单：卡片上据此说明「哪一项没接」。 */
  unsupported: string[];
  dispose(): void;
}

export function createDshClientServices(ownerId: string): DshClientServices {
  const unsupported: string[] = [];
  const disposers: Array<() => void> = [];
  const provided = new Map<string, unknown>();
  const overlayHosts = new Map<string, DshSlotHost>();
  let panelOff: (() => void) | null = null;

  const slots = {
    /**
     * `slots.inject(slot, gen)`：gen 是 generator，里面 `yield slots.register(...)`。
     * 直接把它跑完、把 yield 出来的 off 收下就行 —— generator 在 DSH 里只是表达
     * 「这个注册跟着插槽生命周期走」的写法，不需要真的调度器。
     */
    inject(slot: string, gen: () => Generator<unknown, unknown, unknown>) {
      const pending: Array<() => void> = [];
      try {
        const iterator = gen();
        for (let step = iterator.next(); step.done !== true; step = iterator.next()) {
          const value = step.value;
          if (typeof value === "function") pending.push(value as () => void);
          else if (Array.isArray(value)) {
            for (const item of value) if (typeof item === "function") pending.push(item as () => void);
          }
        }
      } catch (e) {
        unsupported.push(`slots.inject(${slot}) 失败：${e instanceof Error ? e.message : String(e)}`);
      }
      const off = () => {
        for (const fn of pending.reverse()) {
          try {
            fn();
          } catch {
            /* 卸载顺序错乱不值得抛 */
          }
        }
      };
      disposers.push(off);
      return off;
    },
    register(
      spec: { name?: string; key?: string; id?: string; order?: number; locale?: string },
      component: unknown,
    ) {
      const slot = typeof spec?.name === "string" ? spec.name : "shell.overlay";
      const entry: SlotRegistration = {
        ownerId,
        slot,
        key: spec.key ?? spec.id ?? `${ownerId}#${registrations.length}`,
        order: typeof spec.order === "number" ? spec.order : 0,
        component,
        locale: spec.locale,
      };
      registrations.push(entry);
      if (classifySlot(slot) === "overlay") {
        if (!overlayHosts.has(slot)) overlayHosts.set(slot, mountOverlay(slot));
      } else if (panelOff === null) {
        panelOff = mountPanel(ownerId);
      }
      notify();
      let live = true;
      return () => {
        if (!live) return;
        live = false;
        const at = registrations.indexOf(entry);
        if (at >= 0) registrations.splice(at, 1);
        notify();
      };
    },
    list: () => registrations.filter((r) => r.ownerId === ownerId).map((r) => r.slot),
  };

  /** 会话类服务：Laji 没有 DSH 的事件流，调用不抛但记账。 */
  const stubService = (name: string, methods: string[]): Record<string, unknown> => {
    const target: Record<string, unknown> = {};
    for (const method of methods) {
      target[method] = () => {
        if (!unsupported.includes(name)) unsupported.push(name);
        return undefined;
      };
    }
    return target;
  };

  return {
    slots,
    locale: createLocale(),
    configForms: createConfigForms(ownerId),
    connection: stubService("connection", ["on", "off", "once", "send", "request", "subscribe", "emit"]),
    remote: {
      ...stubService("remote", ["run", "execute", "invoke"]),
      commands: stubService("remote.commands", ["run", "execute", "invoke", "register"]),
    },
    commandUi: stubService("commandUi", ["register", "open", "close"]),
    transient: stubService("transient", ["run", "capture"]),
    provide(name: string, value: unknown) {
      provided.set(name, value);
    },
    get(name: string) {
      return provided.get(name);
    },
    unsupported,
    dispose() {
      for (const off of disposers.reverse()) {
        try {
          off();
        } catch {
          /* 同上 */
        }
      }
      for (const host of overlayHosts.values()) host.dispose();
      overlayHosts.clear();
      if (panelOff !== null) panelOff();
      panelOff = null;
      const keep = registrations.filter((r) => r.ownerId !== ownerId);
      registrations.length = 0;
      registrations.push(...keep);
      notify();
    },
  };
}
