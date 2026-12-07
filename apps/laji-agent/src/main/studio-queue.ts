// 生成队列：串行、持久化、按实测标定 ETA。
//
// 两件事非做不可：
// 1. 串行。本地引擎是同一块显存，两个 job 一起跑就是一起 OOM。
// 2. 落盘。一轮批量十来分钟，切页/刷新/重开窗口都不该让它「不知道跑到哪」。
//
// ETA 用实测「毫秒/帧」的中位数，不用条数凑百分比：本地出片动就是几分钟，
// 假的百分比比不给还难受。

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export type QueueKind = "image" | "video";
export type QueueStatus = "queued" | "running" | "done" | "failed" | "canceled";

export interface QueueItem {
  jobId: string;
  kind: QueueKind;
  /** 这一单的预计帧数：视频按 framesFor 算，图片记 1（标定单位是「一次」） */
  frames: number;
  status: QueueStatus;
  enqueuedAt: number;
  startedAt?: number;
  elapsedMs?: number;
  error?: string;
}

export interface QueueSnapshot {
  /** 正在跑的那单 */
  running?: string;
  /** 还排在后面等着的 */
  queued: string[];
  /** 全部跑完还要多久；没有可估算的量时为 null */
  etaMs: number | null;
  /** 已经按住不往下发单了：正在跑的那单还会跑完，后面的等着。 */
  paused?: boolean;
}

interface QueueFile {
  items: QueueItem[];
  /** 已完成任务的「毫秒/帧」样本，用来算 ETA */
  samples: number[];
}

/** 历史上留多少条已结束的单：够界面回看，又不至于把文件撑大。 */
const KEEP_FINISHED = 40;
const KEEP_SAMPLES = 20;
/** 还没标定过时的兜底：480P turbo 实测约 1.48 秒/帧。 */
const DEFAULT_MS_PER_FRAME = 1480;

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const a = sorted[mid - 1] ?? 0;
  const b = sorted[mid] ?? 0;
  return (a + b) / 2;
}

export class StudioQueue {
  private items: QueueItem[] = [];
  private samples: number[] = [];
  /** 串行执行用的尾巴：新任务接在它后面，谁也别想插队并发。 */
  private tail: Promise<unknown> = Promise.resolve();
  private writeChain: Promise<void> = Promise.resolve();
  /** 取消排队单时的即时应答：让 run() 不等前面几单跑完就返回。 */
  private cancelWaiters = new Map<string, () => void>();
  /** 暂停：不再开新单。正在跑那单不会被打断，显存没有可抢占的余地。 */
  private paused = false;
  private gateWaiters: (() => void)[] = [];

  private constructor(private readonly file: string) {}

  /** 打开（或首次创建）一份队列。上次退出时还挂着的 running 会被标成中断。 */
  static async open(workspace: string): Promise<StudioQueue> {
    const file = path.join(workspace, ".laji", "studio-queue.json");
    const queue = new StudioQueue(file);
    await queue.load();
    return queue;
  }

  private async load(): Promise<void> {
    const raw = await readFile(this.file, "utf8").catch(() => "");
    if (raw.trim() === "") return;
    try {
      const parsed = JSON.parse(raw) as Partial<QueueFile>;
      this.items = Array.isArray(parsed.items) ? parsed.items : [];
      this.samples = Array.isArray(parsed.samples)
        ? parsed.samples.filter((n): n is number => typeof n === "number" && n > 0)
        : [];
    } catch {
      // 文件坏了就重来：队列不是账本，丢一次无所谓，卡在「读不出来」才是真麻烦。
      this.items = [];
      this.samples = [];
    }
    // 进程已经重启过，这些「在跑」其实早就断了。说清楚比留个假进度强。
    for (const item of this.items) {
      if (item.status === "running") {
        item.status = "failed";
        item.error = "应用退出时这单被打断了，重跑一次即可";
        item.elapsedMs = item.startedAt === undefined ? undefined : Date.now() - item.startedAt;
      }
    }
  }

  private persist(): void {
    const payload: QueueFile = { items: this.items, samples: this.samples };
    this.writeChain = this.writeChain
      .then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
        await rename(tmp, this.file);
      })
      .catch(() => undefined);
  }

  /**
   * 排队执行一个任务。同一份队列里严格串行：前一个没结束，后一个不会开跑。
   *
   * 前一单失败不影响下一单：串行是顺序保证，不是失败传播。被取消的单直接跳过。
   */
  run<T>(jobId: string, kind: QueueKind, frames: number, job: () => Promise<T>): Promise<T | undefined> {
    this.items.push({ jobId, kind, frames, status: "queued", enqueuedAt: Date.now() });
    this.persist();

    const exec = async (): Promise<T | undefined> => {
      const item = this.items.find((i) => i.jobId === jobId);
      if (item?.status === "canceled") return undefined;
      /* 暂停就挂在这里：等的是「下一单还能不能开」，不是把正在跑的那单拽下来。 */
      await this.gate();
      const still = this.items.find((i) => i.jobId === jobId);
      if (still?.status === "canceled") return undefined;
      if (still !== undefined) {
        still.status = "running";
        still.startedAt = Date.now();
      }
      this.persist();
      const started = Date.now();
      try {
        const out = await job();
        this.finish(jobId, "done", Date.now() - started, frames);
        return out;
      } catch (e: unknown) {
        this.finish(jobId, "failed", Date.now() - started, frames, e instanceof Error ? e.message : String(e));
        throw e;
      }
    };

    // 成功、失败都接着跑下一单：只关心「前一个结束了」。
    const next = this.tail.then(exec, exec);
    this.tail = next.catch(() => undefined);

    /* 取消排队单要立刻有答复：exec 排在队尾，前面几单没跑完就轮不到它看 canceled 状态，
       界面于是长时间停在「排队中」，点停止像没反应。 */
    const canceled = new Promise<undefined>((resolve) => {
      this.cancelWaiters.set(jobId, () => resolve(undefined));
    });
    const raced = Promise.race([next, canceled]);
    void raced
      .finally(() => this.cancelWaiters.delete(jobId))
      .catch(() => undefined);
    return raced;
  }

  /** 把一单标记完成（或取消），顺手记一条标定样本。 */
  finish(jobId: string, status: QueueStatus, elapsedMs?: number, frames?: number, error?: string): void {
    const item = this.items.find((i) => i.jobId === jobId);
    if (item === undefined) return;
    item.status = status;
    if (elapsedMs !== undefined) item.elapsedMs = elapsedMs;
    if (error !== undefined) item.error = error;
    const span = elapsedMs ?? (item.startedAt === undefined ? undefined : Date.now() - item.startedAt);
    const count = frames ?? item.frames;
    if (status === "done" && span !== undefined && span > 0 && count > 0) {
      this.samples.push(span / count);
      if (this.samples.length > KEEP_SAMPLES) this.samples.splice(0, this.samples.length - KEEP_SAMPLES);
    }
    this.trim();
    this.persist();
  }

  /** 取消一个还在排队或正在跑的条目。跑着的请求由 IPC 层 abort。 */
  cancel(jobId: string): void {
    const item = this.items.find((i) => i.jobId === jobId);
    if (item === undefined || item.status === "done" || item.status === "failed") return;
    item.status = "canceled";
    this.persist();
    this.cancelWaiters.get(jobId)?.();
  }

  /** 当前「毫秒/帧」。没人标定过就用兜底值。 */
  msPerFrame(): number {
    return median(this.samples) ?? DEFAULT_MS_PER_FRAME;
  }

  snapshot(): QueueSnapshot {
    const running = this.items.find((i) => i.status === "running");
    const queued = this.items.filter((i) => i.status === "queued");
    const perFrame = this.msPerFrame();

    let etaMs: number | null = null;
    if (running !== undefined || queued.length > 0) {
      const runningLeft =
        running === undefined
          ? 0
          : Math.max(0, perFrame * running.frames - (running.startedAt === undefined ? 0 : Date.now() - running.startedAt));
      const queuedTotal = queued.reduce((sum, i) => sum + perFrame * i.frames, 0);
      etaMs = Math.round(runningLeft + queuedTotal);
    }

    return {
      ...(running === undefined ? {} : { running: running.jobId }),
      queued: queued.map((i) => i.jobId),
      etaMs,
      ...(this.paused ? { paused: true } : {}),
    };
  }

  /** 按住队列：正在跑的那单跑完之前不会开下一单。 */
  pause(): void {
    this.paused = true;
  }

  /** 放开队列：挂着的 exec 继续往下走。 */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    const waiters = this.gateWaiters;
    this.gateWaiters = [];
    for (const wake of waiters) wake();
  }

  isPaused(): boolean {
    return this.paused;
  }

  private async gate(): Promise<void> {
    while (this.paused) {
      await new Promise<void>((resolve) => this.gateWaiters.push(resolve));
    }
  }

  /** 已结束的单留最近的若干条，没结束的一条都不能丢。 */
  private trim(): void {
    const finished = this.items.filter((i) => i.status !== "queued" && i.status !== "running");
    if (finished.length <= KEEP_FINISHED) return;
    const drop = new Set(finished.slice(0, finished.length - KEEP_FINISHED).map((i) => i.jobId));
    this.items = this.items.filter((i) => !drop.has(i.jobId));
  }
}
