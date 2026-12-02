import { describe, expect, it } from "vitest";

import { newInstallJob, reduceInstallJob, reduceInstallJobs } from "../src/shared/plugin-install-job";

const start = (id = "pet", op: "install" | "enable" = "install") => ({
  type: "pluginInstall" as const,
  id,
  phase: "start" as const,
  op,
});

const step = (dep: string, phase: "detect" | "install" | "verify" | "ready" | "failed", detail?: string) => ({
  type: "pluginInstall" as const,
  id: "pet",
  phase: "step" as const,
  op: "install" as const,
  dep: { id: dep, label: dep, phase, ...(detail !== undefined ? { detail } : {}) },
});

describe("reduceInstallJobs", () => {
  it("keeps two concurrent installs on separate entries", () => {
    // 同时装两个插件：各自的依赖进度不能混到对方那条上。
    let jobs = [newInstallJob("pet", "伙伴的手"), newInstallJob("ssh", "远程终端")];
    jobs = reduceInstallJobs(jobs, { ...step("node", "install", "装 node"), id: "pet" });
    jobs = reduceInstallJobs(jobs, { ...step("cua-driver", "detect"), id: "ssh" });

    expect(jobs.map((j) => j.id)).toEqual(["pet", "ssh"]);
    expect(jobs[0]?.deps.map((d) => d.id)).toEqual(["node"]);
    expect(jobs[1]?.deps.map((d) => d.id)).toEqual(["cua-driver"]);
    expect(jobs.every((j) => j.phase === "running")).toBe(true);
  });

  it("appends a job for an id it has never seen without touching the others", () => {
    // 界面重挂（换皮肤、重开面板）时只收到后半截事件，也得把任务建起来。
    const first = reduceInstallJobs([newInstallJob("pet", "伙伴的手")], { ...step("node", "ready"), id: "pet" });
    const both = reduceInstallJobs(first, { ...step("node", "install"), id: "ssh" });
    expect(both.map((j) => j.phase)).toEqual(["running", "running"]);
    expect(both[0]?.deps[0]?.phase).toBe("ready");
  });

  it("finishes one job while the other keeps running", () => {
    let jobs = [newInstallJob("pet", "伙伴的手"), newInstallJob("ssh", "远程终端")];
    jobs = reduceInstallJobs(jobs, { type: "pluginInstall", id: "pet", phase: "done" });
    expect(jobs[0]?.phase).toBe("done");
    expect(jobs[1]?.phase).toBe("running");
  });
});

describe("reduceInstallJob", () => {
  it("keeps the caller-supplied plugin name across the start event", () => {
    // 主进程的事件只带 id；名字是点按钮那一侧塞进来的，start 不能把它冲掉。
    const seeded = newInstallJob("pet", "伙伴的手");
    const job = reduceInstallJob(seeded, start());
    expect(job?.name).toBe("伙伴的手");
    expect(job?.phase).toBe("running");
  });

  it("builds a job from a lone event when the renderer remounted mid-install", () => {
    const job = reduceInstallJob(null, step("cua-driver", "install", "下载驱动包…"));
    expect(job?.id).toBe("pet");
    expect(job?.deps).toHaveLength(1);
    expect(job?.deps[0]?.phase).toBe("install");
    expect(job?.deps[0]?.detail).toBe("下载驱动包…");
  });

  it("updates a dependency in place and keeps first-seen order", () => {
    let job = reduceInstallJob(null, step("cua-driver", "detect"));
    job = reduceInstallJob(job, step("node", "detect"));
    job = reduceInstallJob(job, step("cua-driver", "install", "Installing driver (1/3)"));
    job = reduceInstallJob(job, step("cua-driver", "ready"));

    expect(job?.deps.map((d) => d.id)).toEqual(["cua-driver", "node"]);
    expect(job?.deps[0]?.phase).toBe("ready");
    // ready 之后不该再留着半路的安装器输出。
    expect(job?.deps[0]?.detail).toBeUndefined();
    expect(job?.deps[1]?.phase).toBe("detect");
  });

  it("collapses the dialog on success but keeps the restart hint", () => {
    const job = reduceInstallJob(newInstallJob("pet", "伙伴的手"), {
      type: "pluginInstall",
      id: "pet",
      phase: "done",
      needsRestart: true,
    });
    expect(job?.phase).toBe("done");
    expect(job?.minimized).toBe(true);
    expect(job?.needsRestart).toBe(true);
  });

  it("keeps a job the user closed with ✕ quiet when it fails", () => {
    const dismissed = { ...newInstallJob("pet", "伙伴的手"), dismissed: true };
    const job = reduceInstallJob(dismissed, { type: "pluginInstall", id: "pet", phase: "failed", error: "boom" });
    expect(job?.phase).toBe("failed");
    expect(job?.dismissed).toBe(true);
    expect(job?.minimized).toBe(true);
    expect(job?.error).toBe("boom");
  });

  it("pulls a minimized job back on screen when it fails", () => {
    // `—` 只是收起来；真正的失败要有人读到错误，所以弹框得自己回来。
    const minimized = { ...newInstallJob("pet", "伙伴的手"), minimized: true };
    const job = reduceInstallJob(minimized, { type: "pluginInstall", id: "pet", phase: "failed", error: "boom" });
    expect(job?.dismissed).toBe(false);
    expect(job?.minimized).toBe(false);
  });

  it("carries the enable operation so re-enabling does not claim a fresh install", () => {
    const job = reduceInstallJob(null, { ...start("pet", "enable") });
    expect(job?.op).toBe("enable");
    const installed = reduceInstallJob(job, start("pet", "install"));
    expect(installed?.op).toBe("install");
  });
});
