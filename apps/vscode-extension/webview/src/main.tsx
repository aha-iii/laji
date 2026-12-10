import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { configureHostBridge } from "@laji/ui/host-bridge";

import { App } from "./App";
import { onHostMessage, post } from "./vscode";
import type { WebviewToHost } from "../../src/shared/messages";

const root = document.getElementById("root");

function escapeHtml(raw: string): string {
  return raw.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"));
}

/**
 * 白屏自救 ①：把首屏抛错直接画到面板上。
 *
 * Code 的面板白屏时，Extension Host 控制台看不到 webview 内部的报错，webview devtools
 * 也不一定开得出来；这里把能捕获到的首屏错误（挂载期同步抛错 / window.error /
 * unhandledrejection）渲染成可见文本，白屏就从「零信息」变成「有信息」。
 */
function showFatal(where: string, err: unknown): void {
  const raw = err instanceof Error ? `${err.message}\n\n${err.stack ?? ""}` : String(err);
  // 一并写进宿主日志：webview 的报错默认只能在 webview devtools 里看到，落盘后可直接查。
  try {
    post({ type: "log", level: "error", message: "laji-fatal " + where + " :: " + raw.slice(0, 600) });
  } catch {
    /* 宿主不可用时忽略 */
  }
  const html =
    '<div style="font:12px/1.6 ui-monospace,Consolas,monospace;color:#a40e26;padding:14px 16px;white-space:pre-wrap">' +
    "<span style='font-weight:600'>Laji 面板启动失败（" +
    escapeHtml(where) +
    "）</span>\n" +
    escapeHtml(raw) +
    "</div>";
  const existing = document.getElementById("laji-fatal");
  if (existing) {
    existing.innerHTML = html;
    return;
  }
  const box = document.createElement("div");
  box.id = "laji-fatal";
  box.innerHTML = html;
  (root ?? document.body).appendChild(box);
}

/**
 * 白屏自救 ②：一条自检状态条。
 *
 * 白屏只有两种可能：宿主没回话，或者 app 挂上了但没渲染出内容。这条把两者分开写：
 * 「宿主消息=0」= 我发出去的握手没人应答（宿主侧）；「宿主消息>0 且 渲染=否」= app 侧。
 * #root 一旦真的渲染出内容，状态条自己消失，正常使用时看不见。
 */
const boot = document.createElement("div");
boot.id = "laji-boot";
boot.style.cssText =
  "position:fixed;z-index:99999;top:0;left:0;right:0;padding:4px 8px;" +
  "font:11px/1.6 ui-monospace,Consolas,monospace;color:#8a6d3b;background:#fffbe6;border-bottom:1px solid #ffe58f";
document.body.appendChild(boot);

const hasVsCodeApi = typeof (window as unknown as { acquireVsCodeApi?: unknown }).acquireVsCodeApi === "function";
let hostMsgs = 0;

/**
 * 面板可见性度量：自检条与宿主日志共用同一份数据。
 *
 * appW/appH 取的是 `#root` 的**第一个子元素**（.app）的实测盒子，不是 `#root` 自己 ——
 * 注入的 CSS 给 `#root` 写了 `flex: 1 1 0`，所以它**永远**等于面板高度；拿它判断
 * 「渲染出来了没有」必然误判（这正是白屏时自检条反而自己消失的原因）。
 */
/** 前两层子元素的「类名@宽x高」，用来判断某一层是否塌成 0 高（渲染了但看不见的典型形态）。 */
function kidsDesc(app: Element | null): string {
  if (!app) return "-";
  const out: string[] = [];
  const walk = (el: Element, depth: number): void => {
    if (depth > 1) return;
    for (const c of Array.from(el.children)) {
      const r = c.getBoundingClientRect();
      const cls = (typeof c.className === "string" && c.className ? c.className : c.tagName).split(" ")[0];
      out.push(cls + "@" + Math.round(r.width) + "x" + Math.round(r.height));
      walk(c, depth + 1);
    }
  };
  walk(app, 0);
  return out.slice(0, 10).join(",") || "-";
}

/** 排查用构建标记：一眼确认面板实际加载的是哪一次构建的 webview.js（避免「改了没生效」的误判）。 */
const BUILD_TAG = "boot-hold-1";

function metrics(tag: string): string {
  const app = root?.firstElementChild ?? null;
  const rect = app ? app.getBoundingClientRect() : null;
  const text = app ? (app.textContent ?? "").trim().length : -1;
  const el = app as HTMLElement | null;
  const vis = el ? (el.innerText ?? "").replace(/\s+/g, " ").trim() : "";
  const cs = app ? window.getComputedStyle(app) : null;
  return (
    tag +
    " build=" + BUILD_TAG +
    " api=" + (hasVsCodeApi ? "y" : "n") +
    " hostMsgs=" + hostMsgs +
    " rootN=" + (root ? root.childElementCount : -1) +
    " rootH=" + (root ? root.clientHeight : -1) +
    " appW=" + (rect ? Math.round(rect.width) : -1) +
    " appH=" + (rect ? Math.round(rect.height) : -1) +
    " textLen=" + text +
    " visLen=" + vis.length +
    " fg=" + (cs ? cs.color : "-") +
    " bg=" + (cs ? cs.backgroundColor : "-") +
    " sheets=" + document.styleSheets.length +
    " bodyW=" + document.body.clientWidth +
    " bodyH=" + document.body.clientHeight +
    " kids=[" + kidsDesc(app) + "]" +
    " head=" + JSON.stringify(vis.slice(0, 100))
  );
}

/** 把度量写进宿主日志（SessionController 的 `case "log"` → Laji 输出面板），白屏时不必开 devtools。 */
function report(tag: string): void {
  try {
    post({ type: "log", level: "info", message: "laji-boot " + metrics(tag) });
  } catch {
    /* 宿主不可用时忽略 */
  }
}

/**
 * 深层诊断：回答「DOM 有内容但屏幕全白」的分叉问题——
 * ① iframe 是否被工作台当作可见（visibilityState/hasFocus）；
 * ② 命中测试最顶层是谁（有没有透明覆盖层挡住）；
 * ③ 真实文字叶子的计算颜色（是不是白字白底）；
 * ④ 样式表到底注入了哪些、规则数多少。
 */
function deepReport(tag: string): void {
  const desc = (el: Element | null): string => {
    if (!el) return "-";
    const c = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const cls = (typeof el.className === "string" && el.className ? el.className : el.tagName).slice(0, 24);
    return (
      el.tagName + "." + cls + "@" + Math.round(r.width) + "x" + Math.round(r.height) +
      " color=" + c.color + " bg=" + c.backgroundColor +
      " opacity=" + c.opacity + " visibility=" + c.visibility + " display=" + c.display
    );
  };
  let leaf: Element | null = null;
  const appEl = root?.firstElementChild ?? null;
  if (appEl) {
    const walker = document.createTreeWalker(appEl, NodeFilter.SHOW_ELEMENT);
    let n: Node | null = walker.currentNode;
    while (n) {
      const e = n as HTMLElement;
      if ((e.textContent ?? "").trim().length > 0 && e.children.length === 0) { leaf = e; break; }
      n = walker.nextNode();
    }
  }
  const sheets: string[] = [];
  for (let i = 0; i < document.styleSheets.length; i++) {
    const s = document.styleSheets[i] as CSSStyleSheet;
    let rules = -2;
    try { rules = s.cssRules.length; } catch { /* 跨域不可读 */ }
    const owner = s.ownerNode as HTMLElement | null;
    sheets.push(i + ":" + (owner ? owner.tagName + "#" + (owner.id || "-") : "n/a") + "/rules=" + rules);
  }
  const kids: string[] = [];
  for (const c of Array.from(document.body.children)) {
    const r = c.getBoundingClientRect();
    kids.push(c.tagName + "#" + (c.id || "-") + "@" + Math.round(r.width) + "x" + Math.round(r.height));
  }
  const cx = Math.floor(window.innerWidth / 2);
  const cy = Math.floor(window.innerHeight / 2);
  const msg =
    tag +
    " visState=" + document.visibilityState +
    " hasFocus=" + document.hasFocus() +
    " dpr=" + window.devicePixelRatio +
    " vp=" + window.innerWidth + "x" + window.innerHeight +
    " htmlClass=" + JSON.stringify(document.documentElement.className) +
    " bodyClass=" + JSON.stringify(document.body.className) +
    " htmlBg=" + window.getComputedStyle(document.documentElement).backgroundColor +
    " bodyBg=" + window.getComputedStyle(document.body).backgroundColor +
    " sheets=[" + sheets.join(", ") + "]" +
    " bodyKids=[" + kids.join(", ") + "]" +
    " top=" + desc(document.elementFromPoint(cx, cy)) +
    " leaf=" + desc(leaf);
  try {
    post({ type: "log", level: "info", message: "laji-deep " + msg });
  } catch {
    /* 宿主不可用时忽略 */
  }
}

function paintBoot(): void {
  boot.textContent = "Laji 自检 ·" + metrics("");
}

/**
 * 只在「app 真有可见内容」时收起自检条：要求第一子元素有**实测盒子**（宽高都 > 40px）
 * 且**带文字**。只看 `#root` 的节点数/高度会把「React 挂上但什么都没画出来」当成正常，
 * 于是面板纯白、连自检条一起消失，排查时零信息。
 */
function maybeHideBoot(): void {
  const app = root?.firstElementChild;
  if (!app) return;
  const rect = app.getBoundingClientRect();
  if (rect.width > 40 && rect.height > 40 && (app.textContent ?? "").trim().length > 0) {
    observer?.disconnect();
    window.clearInterval(timer);
    boot.remove();
  }
}

const observer = root ? new MutationObserver(() => { paintBoot(); maybeHideBoot(); }) : null;
observer?.observe(root as HTMLElement, { childList: true, subtree: true });
const timer = window.setInterval(() => { paintBoot(); maybeHideBoot(); }, 1000);

window.addEventListener("message", (ev: MessageEvent<unknown>) => {
  if (ev.data !== null && typeof ev.data === "object") {
    hostMsgs += 1;
    paintBoot();
  }
});
window.addEventListener("error", (e) => showFatal("window.error", e.error ?? e.message));
window.addEventListener("unhandledrejection", (e) => showFatal("unhandledrejection", e.reason));

paintBoot();
// 启动后几个时间点各上报一次，落进宿主日志（Laji 输出面板）：
// 首帧、渲染后、以及「本该已经画完」的时刻，三个点一对比就能定位卡在哪一步。
for (const ms of [300, 1500, 3000, 6000]) {
  window.setTimeout(() => { paintBoot(); report("t" + ms); }, ms);
}
window.setTimeout(() => deepReport("t4000"), 4000);
// 可见性切换是「屏幕全白」的头号嫌疑：view 被切到后台/换标签时 iframe 会被隐藏，但 DOM 还活着。
document.addEventListener("visibilitychange", () => { deepReport("vischange->" + document.visibilityState); });
window.addEventListener("focus", () => deepReport("focus"));
window.addEventListener("blur", () => deepReport("blur"));

try {
  if (!root) {
    throw new Error("webview root element missing");
  }
  configureHostBridge((msg) => post(msg as WebviewToHost), onHostMessage);
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
} catch (err) {
  report("mount-failed");
  showFatal("mount", err);
}
