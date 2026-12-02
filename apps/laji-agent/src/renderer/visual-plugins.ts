/**
 * DSH 风格「浏览器半侧插件」宿主（`laji-plugin://`）。
 *
 * DSH 的客户端插件是一段被宿主模块系统加载的 IIFE：包壳调
 * `window.__ModuleLoader__.load({ id, factory })`，factory 返回 `exports.apply`，
 * 由宿主调用 `apply()` 并保存它返回的卸载函数。这里把那套契约实现一遍，
 * 于是自包含型插件（零 `require`、只用 DOM/canvas）可以原样加载。
 *
 * 安全面：脚本由主进程的 `laji-plugin://` 协议提供（见 main/plugin-protocol.ts），
 * renderer 仍是 contextIsolation + sandbox，插件拿不到 Node；能碰的只有 DOM ——
 * 所以下面所有「还原」都必须由宿主做，不能指望插件自觉。
 */

import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as ReactJsxRuntime from "react/jsx-runtime";

import type { RunListEntry } from "../shared/run-list";
import type { VisualPluginDto, WebExtensionDto } from "../shared/desktop-messages";
import { invoke } from "./bridge";
import { createDshClientServices } from "./dsh-client-services";
import { dshUiPrimitives } from "./dsh-ui-primitives";
import { onPluginEvent, recentPluginEvents } from "./plugin-events";
import { dropPluginEntries, registerPluginEntry } from "./plugin-entries";
import { studioAttach, studioDispatch, studioDispatchReady } from "./studio-bridge";

/** 关掉全部视觉插件的逃生开关：`localStorage.laji.visualPlugins = "off"`。 */
const SAFETY_KEY = "laji.visualPlugins";
/**
 * Web 扩展（外部市场装的 UI 插件）的独立开关。默认开，但一次运行时故障就会
 * 由主进程写进注册表，从此不再加载——它们来自别的应用，出问题的代价是白屏。
 */
const WEB_SAFETY_KEY = "laji.webExtensions";
/** 插件被 import 后必须在这个时间内交出 `apply`，否则判为「不支持」。 */
const APPLY_TIMEOUT_MS = 5_000;
/**
 * 界面插件加载结论（含失败）广播用的 window 事件名。创意工坊靠它把
 * 「装了但没生效」补到卡片上。
 */
export const WEB_EXT_STATUS_EVENT = "laji:web-ext-status";
/** 挂上之后观察这么久，确认它没把应用自己的根节点搞掉。 */
const WHITE_SCREEN_WATCH_MS = 1_500;

/**
 * 插件读取并回写这 8 个 DSH 面板色。Laji 自己不认识它们，桥接层负责让
 * Laji 的表面色跟着这组变量走（见 bridgeStyleText）。
 */
const DSW_TOKENS = [
  "--dsw-alias-bg-base",
  "--dsw-alias-bg-layer-1",
  "--dsw-alias-bg-layer-2",
  "--dsw-alias-bg-layer-3",
  "--dsw-alias-bg-elevated",
  "--dsw-alias-bg-input",
  "--dsw-alias-bg-popover",
  "--dsw-alias-bg-sidebar",
] as const;

/** DSH token → Laji 表面色，桥接的双向对应表。 */
const SURFACE_MAP: ReadonlyArray<readonly [dsw: string, laji: string]> = [
  ["--dsw-alias-bg-base", "--laji-editor-background"],
  // 面板类表面色必须挂 layer-1：插件对 base 的 alpha 固定是 1.0（页面底不降透明），
  // 只有 layer-* 才跟着「面板不透明度」变 —— 挂 base 的卡片永远是一块实色白。
  ["--dsw-alias-bg-layer-1", "--laji-panel-background"],
  ["--dsw-alias-bg-layer-2", "--laji-input-background"],
  ["--dsw-alias-bg-layer-3", "--laji-dropdown-background"],
  ["--dsw-alias-bg-elevated", "--laji-terminal-background"],
  ["--dsw-alias-bg-input", "--laji-input-background"],
  ["--dsw-alias-bg-popover", "--laji-dropdown-background"],
  ["--dsw-alias-bg-sidebar", "--laji-panel-background"],
  // 插件真正回写的是 `--dsw-specific-sidebar-fill`（不是 `--dsw-alias-bg-sidebar`），
  // 而会话画布 `--nv-bg` 取的是 `--laji-sideBar-background` —— 这条链断了就会出现
  // 「壳层已经透出海、中间会话区还是一片实色白卡」（2026-10-30）。
  ["--dsw-specific-sidebar-fill", "--laji-sideBar-background"],
];

const BRIDGE_STYLE_ID = "laji-visual-plugin-bridge";

interface PendingModule {
  id: string;
  exports: { apply?: (ctx: unknown) => (() => void) | void };
}

/** `load()` 的入参：DSH 的包壳给了 id 和 factory，factory 返回 exports。 */
interface LoadedBundle {
  id: string;
  factory: (require: (id: string) => unknown) => { apply?: (ctx: unknown) => (() => void) | void };
}

/** `__ModuleLoader__.load` 收到的东西；只用到这三个字段。 */
let pending: PendingModule | null = null;
let installed = false;
/**
 * 模块缓存版本号。
 *
 * 插件的 `apply` 是包壳顶层代码调 `__ModuleLoader__.load` 时才注入到 `pending` 的，
 * 同一个 URL 第二次 `import()` 直接命中模块缓存，顶层不再执行 → 拿不到 exports。
 * 热启用/热停用靠换一个 query（协议只认 pathname）重跑一遍包壳，等价于「重启那一下」。
 */
let generation = 0;
/**
 * 已激活的插件，按加载顺序保存；停止时倒序回滚。
 *
 * `park` 是正常停用（节点搬进隐藏回收桶），`drop` 是失败回滚（直接删）。
 * 分开是因为停用往往只是暂时的，节点还要原样搬回来。
 */
const activations: Array<{
  id: string;
  dispose: (() => void) | null;
  park: () => void;
  drop: () => void;
}> = [];

/**
 * 桥接样式必须写**实色快照**而不是 `var(--laji-*)`：两边互相 `var()` 会形成
 * 循环引用，CSS 会把两边都判为非法值，玻璃和海就一起消失。
 */
function bridgeStyleText(snapshot: Map<string, string>): string {
  const decls: string[] = [];
  for (const [dsw, laji] of SURFACE_MAP) {
    const value = snapshot.get(laji);
    if (!value) continue;
    // 插件从 body 上读这组值，所以先给一份实色兜底；随后 Laji 表面色反过来
    // 消费它 —— 插件把 `--dsw-alias-*` 改成半透明，面板就真的变半透明。
    decls.push(`${dsw}: ${value};`);
    decls.push(`${laji}: var(${dsw}, ${value});`);
  }
  const canvas = snapshot.get("--laji-sideBar-background") ?? snapshot.get("--laji-editor-background");
  if (canvas) decls.push(`--nv-bg: var(--laji-sideBar-background, ${canvas});`);
  // `--nv-*` 全部定义在 :root（packages/laji-ui/src/styles.css），也在 :root 求值。
  // 不在这里重算一遍，聊天画布 / 卡片 / 悬浮面板拿到的仍是 :root 那份实色 ——
  // 「壳层透出海、中间还是一块白卡」就是这么来的。
  const card = snapshot.get("--laji-panel-background") ?? snapshot.get("--laji-editor-background");
  const input = snapshot.get("--laji-input-background") ?? card;
  // 浮层（右键菜单 / 下拉 / 弹层）必须走皮肤声明的「近不透明」档，不能跟着卡片的
  // 玻璃色走：鲸池把 `--laji-panel-background` 映射成 `--wp-glass`（0.42），拿它算
  // `--nv-panel-bg` 会让 `.file-path-context-menu` 这类浮层只剩 0.41 —— 菜单底下
  // 的正文透进菜单里，选项和正文叠成一团。`--laji-editorWidget-background` 才是
  // 浮层档（`--wp-glass-solid` 0.96），也是 :root 那份 `--nv-panel-bg` 原本取的色。
  const elevated =
    snapshot.get("--laji-editorWidget-background") ?? snapshot.get("--laji-dropdown-background") ?? card;
  if (card) {
    decls.push(`--nv-card: var(--laji-panel-background, ${card});`);
    decls.push(`--nv-surface: color-mix(in srgb, var(--nv-card) 90%, var(--laji-foreground) 3%);`);
  }
  if (elevated) {
    decls.push(
      `--nv-panel-bg: color-mix(in srgb, var(--laji-editorWidget-background, ${elevated}) 98%, var(--laji-foreground) 2%);`,
    );
  }
  if (input) decls.push(`--nv-input: var(--laji-input-background, ${input});`);
  // 必须落在 body 上：插件把半透明值 inline!important 写在 body，自定义属性在
  // 声明处求值 —— 挂 :root 时 `var(--dsw-*)` 取到的仍是 body 改不到的那份实色。
  // 又因为改写后 Laji 表面色整体变半透，不能让默认皮肤也吃这个副作用：
  // 只在 whale-pond 皮肤下生效（没选这个皮肤 = 完全无影响）。
  return `:root[data-workbench-skin="whale-pond"][data-visual-plugin] body {\n  ${decls.join("\n  ")}\n}`;
}

/**
 * 给插件的宿主能力面。
 *
 * 只放「只读 + 事件」：插件要往外发通知，网络出口在它自己的
 * `[[contributions.apps]]` 服务里（`laji-plugin://<id>/__proxy/...`），
 * 渲染层不替它开更宽的口子。
 */
function createPluginContext(id: string): unknown {
  const dsh = createDshClientServices(id);
  const base: Record<string, unknown> = {
    id,
    events: {
      on: onPluginEvent,
      recent: recentPluginEvents,
    },
    /**
     * 入口：插件声明一颗图标和一个 `open()`，宿主把它画在右缘栏的插件托盘里。
     * 插件不再自己往 body 里插固定定位的浮钮——位置、层级、拖动都归宿主，
     * 也就不再需要在 app.css 里按 id 给它们打拖动区与层级补丁。
     */
    entries: {
      register: (input: {
        id: string;
        label: string;
        icon?: string;
        open(): void;
        mount?(container: HTMLElement): void | (() => void);
      }) => registerPluginEntry(id, input),
    },
    /**
     * 只读任务面：转发到主进程已有的 `runs:list` / `runs:open` / `runs:dismiss`
     * （`apps/laji-agent/src/main/ipc.ts:1133`）。插件不自己连 daemon、不持凭据；
     * `open` / `dismiss` 与点侧栏等价，没有比界面本身更宽的口子。
     */
    runs: {
      list: (): Promise<RunListEntry[]> => invoke("runs:list", {}),
      open: (p: { runId: string; workspaceRoot: string }) =>
        invoke("runs:open", { runId: p.runId, workspaceRoot: p.workspaceRoot }),
      dismiss: (p: { workspaceRoot: string; sessionRootRunId: string }) =>
        invoke("runs:dismiss", {
          workspaceRoot: p.workspaceRoot,
          sessionRootRunId: p.sessionRootRunId,
        }),
    },
    /**
     * 执行嘴：工作台的「生成」交回用户自己的会话跑。
     * 语义等于在输入框敲下同一段话——过发送门控、用当前档位与模型、要花配额、
     * 要用户配好工具。插件因此既摸不到凭据，也没法伪造一次「生成成功」。
     */
    studio: {
      available: () => studioDispatchReady(),
      attach: (files: File[]) => studioAttach(files),
      dispatch: (input: { text: string; mediaPaths?: string[] }) => studioDispatch(input),
    },
  };
  return {
    ...base,
    // DSH 客户端服务面（见 dsh-client-services.ts）。插件按 cordis 的 inject 声明
    // 拿这些：slots 把组件真画出来，locale/configForms 给它文案与设置取值；
    // 会话类（connection / remote / commandUi）是记账的空壳 —— 调用不抛，但没有
    // 真实的 DSH 事件流。降级清单在 `dsh.unsupported`，卡片可据此说明哪项没接。
    slots: dsh.slots,
    locale: dsh.locale,
    configForms: dsh.configForms,
    connection: dsh.connection,
    remote: dsh.remote,
    commandUi: dsh.commandUi,
    transient: dsh.transient,
    provide: (name: string, value: unknown) => dsh.provide(name, value),
    get: (name: string) => dsh.get(name) ?? base[name],
    effect: (fn: () => unknown) => {
      try {
        const off = fn();
        if (typeof off === "function") return off as () => void;
      } catch (e) {
        console.warn(`[visual-plugin] ${id} ctx.effect 抛错`, e);
      }
      return () => {};
    },
    /** 内部：卸载时收掉宿主替插件画的插槽宿主与入口。 */
    __lajiDshDispose: () => dsh.dispose(),
  };
}

function snapshotSurfaces(): Map<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const out = new Map<string, string>();
  for (const [, laji] of SURFACE_MAP) {
    const v = cs.getPropertyValue(laji).trim();
    if (v !== "") out.set(laji, v);
  }
  return out;
}

function applyBridge(): void {
  document.getElementById(BRIDGE_STYLE_ID)?.remove();
  const style = document.createElement("style");
  style.id = BRIDGE_STYLE_ID;
  style.textContent = bridgeStyleText(snapshotSurfaces());
  document.head.appendChild(style);
  document.documentElement.setAttribute("data-visual-plugin", "");
}

function removeBridge(): void {
  document.getElementById(BRIDGE_STYLE_ID)?.remove();
  document.documentElement.removeAttribute("data-visual-plugin");
}

/** 停用插件的节点暂存区：`data` 上记归属，用来在重新启用时原样搬回。 */
const PARKED_ATTR = "data-laji-parked-plugin";
/**
 * 从回收桶搬回 body 的节点：它们是插件产出，但已经进了这一代 apply 之前的基线。
 *
 * 没有这份账，`sweep()` 就把它们当成“宿主原有的节点”放过：插件的第二次 apply
 * 通常不再造新节点（whale-widget 有单实例闸门，直接 return），于是再停用时什么都
 * 收不到 —— 开关一次之后挂件就再也关不掉，必须重启应用（2026-11-02 记账挂件实测）。
 */
const parkedBack = new Map<string, Set<Node>>();

function ownedNodes(ownerId: string): Set<Node> {
  let set = parkedBack.get(ownerId);
  if (set === undefined) {
    set = new Set<Node>();
    parkedBack.set(ownerId, set);
  }
  return set;
}

function parkedBucket(ownerId: string): HTMLElement {
  const sel = `[${PARKED_ATTR}="${ownerId}"]`;
  const found = document.querySelector<HTMLElement>(sel);
  if (found !== null) return found;
  const bucket = document.createElement("div");
  bucket.setAttribute(PARKED_ATTR, ownerId);
  bucket.setAttribute("aria-hidden", "true");
  // `display:none` 而不是移出文档：MutationObserver 看的是「节点还在不在」
  // （whale-widget 的 dshwRootGuard 就是根节点一掉线立刻挂回 body），
  // 节点仍 connected 它就不会动，而用户已经看不到了。
  bucket.style.display = "none";
  document.body.appendChild(bucket);
  return bucket;
}

/** 把某个插件上一轮被停用的节点原样搬回 body（重新启用时调用）。 */
function unparkHost(ownerId: string): void {
  const bucket = document.querySelector<HTMLElement>(`[${PARKED_ATTR}="${ownerId}"]`);
  if (bucket === null) return;
  const owned = ownedNodes(ownerId);
  for (const node of Array.from(bucket.childNodes)) {
    document.body.insertBefore(node, bucket);
    // 从这一刻起它就在基线里了，归属得自己记着（见 parkedBack 的注释）。
    owned.add(node);
  }
  bucket.remove();
}

interface HostRollback {
  /** 正常停用：节点搬进隐藏回收桶，守护看不出来，重新启用能原样搬回。 */
  park: () => void;
  /** 失败回滚：直接删掉，不留垃圾。 */
  drop: () => void;
}

/** 记录 apply 之前的宿主状态，用来在停止时把插件动过的东西收干净。 */
function captureHostState(ownerId: string): HostRollback {
  const body = document.body;
  const inlineBefore = new Set<string>();
  for (let i = 0; i < body.style.length; i += 1) inlineBefore.add(body.style[i]!);
  const nodesBefore = new Set<Node>(Array.from(body.childNodes));
  const htmlAttrsBefore = new Set(Array.from(document.documentElement.attributes, (a) => a.name));

  /** 撤销插件写过的内联样式与 html 属性，并给出“它新增的 body 子节点”。 */
  const sweep = (): ChildNode[] => {
    // 插件自己会写 `background: transparent !important` —— 必须由宿主逐个撤销，
    // 否则停用后界面永远是透的。
    const added: string[] = [];
    for (let i = 0; i < body.style.length; i += 1) {
      const prop = body.style[i]!;
      if (!inlineBefore.has(prop)) added.push(prop);
    }
    for (const prop of added) body.style.removeProperty(prop);

    const owned = ownedNodes(ownerId);
    // 被插件自己撤掉/换掉的旧节点不必再记（回收桶在 body 里，桶里的仍然算在）。
    for (const node of Array.from(owned)) {
      if (!body.contains(node)) owned.delete(node);
    }
    const out: ChildNode[] = [];
    for (const node of Array.from(body.childNodes)) {
      // 基线之后新增的，以及我们亲手从回收桶搬回来的（基线里有，但归属仍是插件）。
      if (nodesBefore.has(node) && !owned.has(node)) continue;
      // 回收桶自己不是插件产出。
      if (node instanceof Element && node.hasAttribute(PARKED_ATTR)) continue;
      // 兜底：应用自己的根节点及其内容永远不归插件，绝不能被回滚带走。
      if (node instanceof Element && (node.id === "root" || node.querySelector("#root"))) continue;
      out.push(node);
    }
    for (const attr of Array.from(document.documentElement.attributes)) {
      if (!htmlAttrsBefore.has(attr.name)) document.documentElement.removeAttribute(attr.name);
    }
    return out;
  };

  return {
    park() {
      const nodes = sweep();
      if (nodes.length === 0) return;
      parkedBucket(ownerId).append(...nodes);
    },
    drop() {
      const owned = ownedNodes(ownerId);
      for (const node of sweep()) {
        node.remove();
        owned.delete(node);
      }
    },
  };
}

function installModuleLoader(): void {
  const w = window as unknown as { __ModuleLoader__?: unknown };
  if (w.__ModuleLoader__) return;
  w.__ModuleLoader__ = {
    load(mod: LoadedBundle) {
      try {
        const exports = mod.factory(requireStub);
        if (exports && typeof exports === "object") pending = { id: mod.id, exports };
      } catch (err) {
        // factory 里就 require 的插件（依赖 DSH 组件库）在这里被挡住。
        pending = null;
        throw err;
      }
    },
  };
}

/**
 * `require` 桩。
 *
 * 自包含插件一次都不会调它。真调了，先看是不是**共享给宿主的通用库**——
 * DSH 的客户端插件普遍 `require('react')` 拿宿主的 React 实例（渲染进同一个树、
 * 同一套 context 才不冲突），这一条正好是 Laji 能提供的：renderer 自己就用这份。
 *
 * 其余（`@deepseek-ai/dsh-client-*`、`conversation`、`sessions` …）是 DSH 的私有
 * 模块系统，这条通道给不了，直接抛出可读原因（对外表现为「不支持该插件」）。
 */
const requireStub = (id: string): unknown => {
  const shared = SHARED_MODULES[id];
  if (shared !== undefined) return shared;
  throw new Error(`插件依赖 DSH 模块 "${id}"，Laji 的插件通道不支持 DSH 模块系统`);
};

/** 停掉所有插件。`drop` 用于失败回滚/救场：节点直接删，不进回收桶。 */
function stopActive(drop = false): void {
  while (activations.length > 0) {
    const entry = activations.pop()!;
    try {
      entry.dispose?.();
    } catch {
      /* 插件卸载函数自身出错不能挡住回滚 */
    }
    if (drop) entry.drop();
    else entry.park();
    // 入口是插件交出来的，插件一停就不能再挂在栏上（否则点它是个死面板）。
    dropPluginEntries(entry.id);
  }
}

/** 当前生效的皮肤 id（App 在 layout 阶段挂到根节点 dataset 上）。 */
export function currentWorkbenchSkin(): string {
  return document.documentElement.dataset.workbenchSkin ?? "";
}

/**
 * What `require()` resolves to for plugins. Only libraries the renderer already
 * runs are offered — handing out our own React means the plugin's components
 * render into the same tree with the same hooks dispatcher, which is the whole
 * reason DSH plugins ask for it instead of bundling their own.
 */
const SHARED_MODULES: Record<string, unknown> = {
  react: React,
  "react-dom": ReactDOM,
  "react-dom/client": ReactDOMClient,
  // JSX 自动运行时的编译产物：`jsx()` 造出来的元素必须来自宿主那个 React 实例，
  // 否则插件渲染进同一个树时会被判成「旧版 React 元素」而报错（背景插件 2026-10-31）。
  "react/jsx-runtime": ReactJsxRuntime,
  // DSH 的基础控件库：市场里的界面插件都从它 require（实测 whale-girl / dsh-pet）。
  // 不给这个，`factory(require)` 在第一个 require 就抛，插件一个都跑不起来。
  "@deepseek-ai/dsh-client-ui-primitives": dshUiPrimitives,
};

interface Loadable {
  id: string;
  url: string;
  /** `classic` = a self-executing script: importing it *is* running it. */
  loader: "moduleLoader" | "classic";
  /** Skin this plugin was authorised under; null = any skin. */
  skin?: string | null;
}

type LoadMode = "visual" | "web";

/**
 * Load and start one plugin. Returns a failure reason, or null when it took.
 *
 * The two loaders differ in *when* the DOM changes, and that decides when the
 * rollback snapshot has to be taken: a `moduleLoader` bundle only registers a
 * factory at import time (DOM changes in `apply`, so snapshot after import),
 * while a `classic` IIFE paints during import (so the snapshot has to come first,
 * or it would record the plugin's own nodes as part of the app).
 */
async function loadOne(p: Loadable, mode: LoadMode): Promise<string | null> {
  // 视觉插件是「装进某个皮肤」的：装的时候记的是哪个皮肤，就只在那个皮肤下生效。
  if (p.skin != null && p.skin !== currentWorkbenchSkin()) return null;

  // 这个插件上一轮停用时，注入的节点被搬进了隐藏回收桶（见 captureHostState）：
  // 先把它们原样搬回来，再让插件自己 apply —— 否则会把同一份界叠两遍。
  unparkHost(p.id);

  const snapshotFirst = p.loader === "classic";
  const earlyRestore = snapshotFirst ? captureHostState(p.id) : null;
  pending = null;
  const url = generation === 0 ? p.url : `${p.url}${p.url.includes("?") ? "&" : "?"}v=${generation}`;
  try {
    const r = await withTimeout(import(/* @vite-ignore */ url), APPLY_TIMEOUT_MS);
    if (r === "timeout") {
      earlyRestore?.drop();
      return `模块 ${APPLY_TIMEOUT_MS}ms 内没有加载完`;
    }
  } catch (err) {
    earlyRestore?.drop();
    return err instanceof Error ? err.message : String(err);
  }

  if (p.loader === "classic") {
    // 脚本自己已经跑完了，界面上的变化就是它的全部产出。
    activations.push({
      id: p.id,
      dispose: null,
      park: earlyRestore?.park ?? (() => {}),
      drop: earlyRestore?.drop ?? (() => {}),
    });
    return null;
  }

  const mod = pending as PendingModule | null;
  if (!mod || typeof mod.exports.apply !== "function") {
    // 没有 apply 不等于没有界面：`dsh-whale-widget` 这类包装器只把上游 bundle 交给
    // 自己的异步回调注入，宿主从头到尾调不到 apply，body 上却真的多了节点。这条只带
    // park/drop 的 activation 是它唯一的卸载线索——丢掉的话，禁用时 stopActive 遍历
    // 不到它，挂件会一直留在屏幕上（插件协议这时已经拒发资源，只剩一条条 403）。
    const rollback = captureHostState(p.id);
    activations.push({ id: p.id, dispose: null, park: rollback.park, drop: rollback.drop });
    console.warn(
      `[visual-plugin] ${p.id} ${
        mod === null ? "factory 没有交出模块" : "模块没有提供 apply()"
      }，已按副作用登记，可随开关卸载`,
    );
    return null;
  }

  const rollback = captureHostState(p.id);
  const entry = { id: p.id, dispose: null as (() => void) | null, park: rollback.park, drop: rollback.drop };
  activations.push(entry);
  // 只有视觉插件参与表面色桥接；外部 UI 插件不该改 Laji 的皮肤色。
  if (mode === "visual") applyBridge();
  try {
    const ctx = createPluginContext(p.id) as { __lajiDshDispose?: () => void };
    const applied = (mod.exports.apply(ctx) ?? null) as (() => void) | null;
    entry.dispose = () => {
      applied?.();
      // 插槽宿主与面板入口是宿主替插件画的，插件自己的 dispose 不会收它们：
      // 漏了这步，禁用后挂件仍留在屏幕上（和插件节点回收是同一笔账）。
      ctx.__lajiDshDispose?.();
    };
  } catch (err) {
    // 只回滚这一个；前面已经起来的插件不受影响。
    const idx = activations.indexOf(entry);
    if (idx >= 0) activations.splice(idx, 1);
    dropPluginEntries(p.id);
    rollback.drop();
    return err instanceof Error ? err.message : String(err);
  }
  return null;
}

/**
 * `apply()` 抛出来的 TypeError 里出现的服务名，翻成人话后写进卡片。
 * 实现在无依赖模块里（见 plugin-error-text.ts），这里只是沿用同一个入口。
 */
import { explainLoadError } from "./plugin-error-text";

export { explainLoadError };

/** `apply` 迟迟不交付就按「不支持」处理，不要让宿主界面等一个挂住的插件。 */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}


/** 读主进程的已信任插件清单并按序加载；任何失败都只影响该插件自身。 */
export async function installVisualPlugins(): Promise<void> {
  if (installed) return;
  installed = true;
  try {
    if (localStorage.getItem(SAFETY_KEY) === "off") return;
  } catch {
    /* localStorage 不可用时照常加载 */
  }
  installModuleLoader();

  let plugins: VisualPluginDto[] = [];
  try {
    plugins = await invoke("plugins:workbench", {});
  } catch {
    return; // 主进程旧版本 / 通道缺失：静默跳过，不影响界面
  }
  for (const dto of plugins) {
    const err = await loadOne({ id: dto.id, url: dto.url, loader: "moduleLoader", skin: dto.skin }, "visual");
    if (err !== null) console.warn(`[visual-plugin] ${dto.id} 跳过：${err}`);
  }
}

/** 一个扩展把应用根节点搞空就算事故：报给主进程，下次启动不再加载。 */
function watchForWhiteScreen(ext: WebExtensionDto, before: number): void {
  if (before === 0) return; // 基线本来就是空（启动还没提交）：无从判断，不误杀
  window.setTimeout(() => {
    const root = document.getElementById("root");
    if (root === null || root.childElementCount > 0) return;
    // 子节点数为 0 = React 的整棵树没了。留着它只会每次启动都白屏一次。
    console.error(`[web-extension] ${ext.id} 清空了界面根节点，已停用`);
    void invoke("plugins:webExtFailed", { id: ext.id, reason: "插件把界面根节点清空了（白屏）" }).catch(() => {
      /* 记不下来也只能这样 */
    });
  }, WHITE_SCREEN_WATCH_MS);
}

/**
 * 加载外部市场装来的 UI 插件（挂件 / 宠物 / 背景 / 面板）。
 *
 * 与视觉插件走同一套加载器，差别有三点：不参与皮肤色桥接、允许 `classic`
 * 自执行形态、失败要**记到主进程**（否则下次启动还会白屏一次）。它们来自别的
 * 应用，自身不对 Laji 负责，所以这里的每一步都按「会出事」来写。
 */
export async function installWebExtensions(): Promise<void> {
  try {
    if (localStorage.getItem(WEB_SAFETY_KEY) === "off") return;
  } catch {
    /* localStorage 不可用时照常加载 */
  }
  installModuleLoader();

  let exts: WebExtensionDto[] = [];
  try {
    exts = await invoke("plugins:webExtensions", {});
  } catch {
    return; // 通道缺失（旧主进程）：静默跳过
  }

  for (const ext of exts) {
    const before = document.getElementById("root")?.childElementCount ?? 0;
    const err = await loadOne({ id: ext.id, url: ext.url, loader: ext.loader }, "web");
    if (err === null) {
      watchForWhiteScreen(ext, before);
      continue;
    }
    console.warn(`[web-extension] ${ext.id} 未加载：${err}`);
    void invoke("plugins:webExtFailed", { id: ext.id, reason: explainLoadError(err) }).catch(() => {
      /* 记不下来也不能挡住其他扩展 */
    });
  }
  // 加载结论要到这一步才知道，而创意工坊可能早就画完了：通知它重读一次
  // 已安装清单，否则「未生效」只能等下次开窗才显示。
  window.dispatchEvent(new CustomEvent(WEB_EXT_STATUS_EVENT));
}

/** 逃生口：直接删掉当前视觉插件并回滚界面（下次启动仍会加载）。 */
export function stopVisualPlugins(): void {
  stopActive(true);
  removeBridge();
}

/**
 * 让授权/启停立即生效，不必重启应用：先把现有插件卸干净并回滚界面，再按
 * 主进程最新的已信任清单重新加载一轮。
 */
export async function reloadVisualPlugins(): Promise<void> {
  // 停用而不是删除：插件注入的节点会被搬进隐藏回收桶——上游挂件普遍带
  // MutationObserver 守护（whale-widget 的 dshwRootGuard 一发现 root 掉线就立刻
  // 挂回 body），删了只会被它挂回来；搬进桶里节点仍然 connected，守护看不出异常，
  // 用户眼前却真的干净了。也正因为不整窗重载，启停插件不会再“桌面像重启一样”。
  stopActive();
  removeBridge();
  generation += 1;
  installed = false;
  await installVisualPlugins();
  // 外部装的界面插件也按最新清单重挂：卸载/禁用要当场从界面上消失，而不是留到
  // 下次启动才不见。
  await installWebExtensions();
}
