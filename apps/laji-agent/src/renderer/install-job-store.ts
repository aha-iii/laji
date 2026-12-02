// 安装任务的全局 store：右下角进度卡片要跨菜单常驻。
//
// 原来任务状态（job / jobOpen）只挂在创意工坊组件里，切到别的菜单时整个视图
// 被卸载，卡片跟着消失——但主进程的安装还在跑，用户会以为装挂了。这里把
// 任务状态提升到模块级，工坊和 App 级常驻的浮层都从同一份状态读。
//
// 多个插件可以同时装：状态是**任务列表**而不是单个槽位，每条按插件 id 认领自己
// 的事件。弹框一次只show一个（openId），其余在右下角堆叠成一组卡片。
//
// 事件订阅也在模块级注册一次（懒触发：第一个订阅者出现时才连桌面事件），
// 不随视图卸载。

import { useSyncExternalStore } from "react";

import type { InstallJob, InstallOp } from "../shared/plugin-install-job";
import { newInstallJob, reduceInstallJobs } from "../shared/plugin-install-job";
import { onDesktopEvent } from "./bridge";

let jobs: InstallJob[] = [];
/** 弹框展开的是哪一条任务；null = 全部收起，走右下角卡片。 */
let openId: string | null = null;

/**
 * 用户按 `✕` 关掉的任务 id。
 *
 * 关掉不等于没发生：主进程后面还会推 `done` / `failed`，那是同一个任务的下半截，
 * 不该把弹框又拉回来。名单在下次点安装（`start`）时清掉。
 */
const silenced = new Set<string>();

interface Snapshot {
  jobs: InstallJob[];
  openId: string | null;
}

let snapshot: Snapshot = { jobs: [], openId: null };
const listeners = new Set<() => void>();
let unsubscribeEvents: (() => void) | null = null;

function publish(): void {
  // 缓存对象，保证 React `getSnapshot` 引用稳定。
  if (snapshot.jobs !== jobs || snapshot.openId !== openId) snapshot = { jobs, openId };
  for (const listener of listeners) listener();
}

function findJob(id: string): InstallJob | null {
  return jobs.find((j) => j.id === id) ?? null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (unsubscribeEvents === null) {
    unsubscribeEvents = onDesktopEvent((ev) => {
      if (ev.type !== "pluginInstall") return;
      // 同一个插件再装一次（`start`）就不再是他关掉的那个任务了。
      if (ev.phase === "start") silenced.delete(ev.id);
      jobs = reduceInstallJobs(jobs, ev);
      if (silenced.has(ev.id)) {
        // 他关掉的那个任务：后续事件（装完了 / 失败了）只当收尾，别把卡片放回来。
        jobs = jobs.filter((j) => j.id !== ev.id);
        if (openId === ev.id) openId = null;
      } else {
        // 要装依赖（step）或失败时把弹框拉出来；已经有别的任务占着弹框时不抢，
        // 那条留在右下角卡片里。`✕` 过的不再打扰，用户手动收起的窗也不被后续
        // step 再弹开。
        const job = findJob(ev.id);
        if (
          openId === null &&
          job !== null &&
          !job.dismissed &&
          !job.minimized &&
          (ev.phase === "step" || ev.phase === "failed")
        ) {
          openId = ev.id;
        }
      }
      publish();
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && unsubscribeEvents !== null) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
  };
}

/** 点「＋」开装时立任务：名字由点按钮这一侧带上，主进程事件里只有 id。 */
export function startInstallJob(id: string, name: string, op: InstallOp = "install"): void {
  silenced.delete(id);
  // 同一插件重复点只保留最新那条，排在末尾（新任务出现在卡片组最下面）。
  jobs = [...jobs.filter((j) => j.id !== id), newInstallJob(id, name, op)];
  publish();
}

export function expandInstallJob(id: string): void {
  const job = findJob(id);
  if (job === null) return;
  // 用户明确要看进度：撤销之前 ✕ 的 dismissed（否则关过一次的永远弹不回来）。
  silenced.delete(id);
  if (job.dismissed) jobs = jobs.map((j) => (j.id === id ? { ...j, dismissed: false } : j));
  openId = id;
  publish();
}

export function minimizeInstallJob(id: string): void {
  if (findJob(id) === null) return;
  jobs = jobs.map((j) => (j.id === id ? { ...j, minimized: true } : j));
  if (openId === id) openId = null;
  publish();
}

export function dismissInstallJob(id: string): void {
  if (findJob(id) === null) return;
  // 直接从列表拿掉：卡片/弹框都消失，主进程后续的同 id 事件也不再把它放回来。
  silenced.add(id);
  jobs = jobs.filter((j) => j.id !== id);
  if (openId === id) openId = null;
  publish();
}

/** 还有没有别的安装任务在跑（`exceptId` 之外）：装完一个不该把用户从市场页踢走。 */
export function hasRunningInstallJob(exceptId?: string): boolean {
  return jobs.some((j) => j.phase === "running" && !j.dismissed && j.id !== exceptId);
}

/** 某个插件是不是正装到一半：工坊用它点亮卡片上的转圈图标。 */
export function isInstallingId(id: string): boolean {
  return jobs.some((j) => j.id === id && j.phase === "running");
}

/** 常驻浮层（弹框 + 右下角卡片）挂载点用的 hook。 */
export function useInstallJob(): Snapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}
