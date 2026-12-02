// 插件安装任务的渲染层状态机。
//
// 单独放 shared 而不是塞在组件里，是因为它没有任何 React 依赖：能直接在 vitest
// 里跑，也能被主 tsconfig 检查到（渲染层那份 tsconfig 目前解析不了 workspace 包）。

import type { DesktopEvent } from "./desktop-messages";

type InstallEvent = Extract<DesktopEvent, { type: "pluginInstall" }>;

/** `install` = 首次安装，`enable` = 重新启用（可能仍需装依赖）。 */
export type InstallOp = "install" | "enable";

export interface InstallDepState {
  id: string;
  label: string;
  phase: "detect" | "install" | "verify" | "ready" | "failed";
  detail?: string;
}

export interface InstallJob {
  id: string;
  /** 给人看的插件名；主进程只知道 id，名字由点按钮那一侧带进来。 */
  name: string;
  op: InstallOp;
  phase: "running" | "done" | "failed";
  startedAt: number;
  deps: InstallDepState[];
  error?: string;
  needsRestart?: boolean;
  /** `—` 收起弹框，安装继续。 */
  minimized: boolean;
  /** `✕` 关掉弹框，失败时也不再自动弹回来。 */
  dismissed: boolean;
}

export function newInstallJob(id: string, name: string, op: InstallOp = "install"): InstallJob {
  return { id, name, op, phase: "running", startedAt: Date.now(), deps: [], minimized: false, dismissed: false };
}

/**
 * 事件 → 任务状态。
 *
 * 不认识的 id 会当作新任务开始：主进程先发 `start` 是常态，但界面重挂（换皮肤、
 * 重开面板）时可能只收到后半截，那时也得把弹框建起来。
 */
/**
 * 事件 → 任务列表。
 *
 * 多个插件可以同时装（各跑各的依赖安装），所以状态不能再是一个槽位：按 id
 * 定位自己那条，只改它一个，别把别人的进度一起重算。
 */
export function reduceInstallJobs(jobs: InstallJob[], ev: InstallEvent): InstallJob[] {
  const at = jobs.findIndex((j) => j.id === ev.id);
  const next = reduceInstallJob(at >= 0 ? jobs[at]! : null, ev);
  if (next === null) return jobs;
  if (at < 0) return [...jobs, next];
  return jobs.map((j, i) => (i === at ? next : j));
}

export function reduceInstallJob(cur: InstallJob | null, ev: InstallEvent): InstallJob | null {
  const job = cur !== null && cur.id === ev.id ? cur : newInstallJob(ev.id, ev.id, ev.op ?? "install");

  if (ev.phase === "start") {
    if (cur !== null && cur.id === ev.id && cur.phase === "running" && cur.deps.length > 0) return cur;
    return {
      ...job,
      op: ev.op ?? job.op,
      phase: "running",
      startedAt: Date.now(),
      deps: [],
      minimized: false,
      dismissed: false,
      error: undefined,
      needsRestart: undefined,
    };
  }

  if (ev.phase === "step") {
    const dep = ev.dep;
    if (dep === undefined) return job;
    const next: InstallDepState = {
      id: dep.id,
      label: dep.label,
      phase: dep.phase,
      ...(dep.detail !== undefined ? { detail: dep.detail } : {}),
    };
    // 同一个依赖会推很多次（detect → install → 一行行安装器输出 → verify），
    // 按 id 原地替换，保持首次出现的顺序。
    const at = job.deps.findIndex((d) => d.id === dep.id);
    const deps = at >= 0 ? job.deps.map((d, i) => (i === at ? next : d)) : [...job.deps, next];
    return { ...job, phase: "running", deps };
  }

  if (ev.phase === "done") {
    // 装完不再占屏：收起来，改由右下角一张卡片报信。
    return { ...job, phase: "done", needsRestart: ev.needsRestart === true, minimized: true };
  }

  if (ev.phase === "failed") {
    // `✕` 过的任务失败时不再弹回：用户已经明确说不想看了。
    return {
      ...job,
      phase: "failed",
      ...(ev.error !== undefined ? { error: ev.error } : {}),
      minimized: job.dismissed,
    };
  }

  return job;
}
