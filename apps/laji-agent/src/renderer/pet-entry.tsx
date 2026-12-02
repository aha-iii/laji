/**
 * 桌面宠物窗口入口。
 *
 * 复用主窗的 `PetLayer`：它用 window.innerWidth/innerHeight 算地板和漫游范围，
 * 在这块铺满主屏工作区的窗里语义正好对上，所以漫游、拖拽、气泡、提醒都不重写。
 *
 * 穿透：整块窗默认 ignore，桌面点击照常落到别的应用。这里只负责命中检测 ——
 * 指针压在宠物（或气泡）上就请求真实命中区，移开立刻恢复。`forward: true` 让
 * mousemove 在 ignore 状态下也能到达渲染进程（Windows 行为）。
 */

import { createRoot } from "react-dom/client";

import { PetLayer } from "./components/PetLayer";
import "./pet.css";

declare global {
  interface Window {
    lajiPet?: {
      setInteractive: (on: boolean) => Promise<unknown>;
      onCursor?: (cb: (point: { x: number; y: number }) => void) => void;
    };
  }
}

/** 宠物自己会走，指针不动也可能从它身上滑开；慢轮询兜住陈旧 hover 状态。 */
const EVALUATE_MS = 250;

function hitPet(x: number, y: number): boolean {
  const el = document.elementFromPoint(x, y);
  // `.nd-pet-layer` 是 pointer-events:none，所以 elementFromPoint 天然跳过空白区。
  // 命中只认宠物本体与气泡：`.nd-pet` 那只 96×106 的盒子比皮肤大一圈，把盒子
  // 也算命中就等于在卡片按钮上方埋了一块看不见的拦截区。
  return el instanceof Element && el.closest(".nd-pet__art, .nd-pet__bubble") !== null;
}

let lastPoint: { x: number; y: number } | null = null;
let lastHit = false;
let frame = 0;

function evaluate(): void {
  if (!lastPoint) return;
  const hit = hitPet(lastPoint.x, lastPoint.y);
  if (hit === lastHit) return;
  lastHit = hit;
  void window.lajiPet?.setInteractive(hit);
}

function requestEvaluate(): void {
  if (frame) return;
  frame = window.requestAnimationFrame(() => {
    frame = 0;
    evaluate();
  });
}

window.addEventListener(
  "pointermove",
  (event) => {
    lastPoint = { x: event.clientX, y: event.clientY };
    requestEvaluate();
  },
  { passive: true },
);


/** OS 级 mousemove 转发在这台环境实测不到渲染进程，所以命中检测听主进程推过来的
    全局光标位置；屏幕坐标换成本窗客户区坐标后再做 DOM 命中。 */
window.lajiPet?.onCursor?.((point) => {
  lastPoint = { x: point.x - Math.round(window.screenX), y: point.y - Math.round(window.screenY) };
  requestEvaluate();
});

window.setInterval(evaluate, EVALUATE_MS);

/** 失焦/隐藏时绝不能留一块吃掉点击的窗。 */
function relinquish(): void {
  if (!lastHit) return;
  lastHit = false;
  void window.lajiPet?.setInteractive(false);
}

window.addEventListener("blur", relinquish);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) relinquish();
});

const root = document.getElementById("pet-root");
if (root) createRoot(root).render(<PetLayer enabled />);
