// 会话线程（thread）：一次创作 = 一条会话，同一会话里每跑一次 = 一条版本。
//
// 为什么要有这一层：侧栏「本工作台对话」、会话线程条、右侧「版本」原来都按
// job 条数画，于是同一句话跑第二次就凭空多出一条同名会话（一条出片、一条失败），
// 看着像同一次创作被记了两遍。
//
// 归属只由提交那一刻的入口决定，绝不按提示词猜：
//   · 创作页/输入卡新写一句、按生成 → 新的一条会话，threadId 就用这一版的 job id；
//   · 「再生成一版」「重试」「在对话里改参数重发」 → 沿用那条会话的 threadId；
//   · 分镜的一镜 → `shot:<shotId>`，同一镜的每一次跑都是它的版本。
// 两份文案一模一样的独立创作不会被并到一起，重跑也不会各自新开一条。
//
// 老数据没有 threadId：迁移时按「同页 + 同对话属性 + 同提示词 + 同参数，且与
// 上一条相隔不超过 LEGACY_MERGE_WINDOW_MS」收拢，等于把它们本来该有的样子补回来
// （那本来就是一次创作加一次重试）。超出窗口的一律各自成条——宁可留两条，
// 也不把两周前的作品并进今天这条。

/** 老数据收拢的时间窗：同内容的两次跑，超过这个间隔就当两次独立创作。 */
export const LEGACY_MERGE_WINDOW_MS = 10 * 60 * 1000;

/** 任何带 id / 时间的记录都能挂到会话上，这里不依赖 store 的具体类型。 */
export interface ThreadedJob {
  readonly id: string;
  readonly threadId?: string;
  readonly createdAt: number;
  /** 下面两个只有聚合时要看产物才有用，可缺。 */
  readonly status?: string;
  readonly relPath?: string;
}

/** 一条会话。 */
export interface StudioThread<T extends ThreadedJob = ThreadedJob> {
  /** 会话 id = 它第一条版本的 threadId。 */
  readonly id: string;
  /** 这个会话里的版本，新的在前。 */
  readonly jobs: readonly T[];
  /** 最新一版：侧栏标题都取它。 */
  readonly latest: T;
  /**
   * 点开这条会话时该给人看哪一版：最新一版有产物就是它，否则退到最近一次
   * 真出了东西的版本。失败/中断那几版只留在版本列表里，不挡在主位——
   * 否则「先出片、后重试失败」会让人以为整条会话都没出片。
   */
  readonly pick: T;
  /** 最新一版的创建时间，用来给会话排序。 */
  readonly updatedAt: number;
}

/**
 * 一条记录属于哪条会话。没有 threadId 的老记录自成一条会话：
 * 这样「缺字段」永远不会把两条互不相干的记录粘到一起。
 */
export function threadOf(job: ThreadedJob): string {
  const id = job.threadId;
  return id === undefined || id === "" ? job.id : id;
}

/** 这条会话里所有的版本（按传入顺序，调用方给的就是「新的在前」）。 */
export function jobsOfThread<T extends ThreadedJob>(jobs: readonly T[], threadId: string): T[] {
  return jobs.filter((job) => threadOf(job) === threadId);
}

/** 会话里现在这一版的状态：以最新一条为准。 */
export function latestOf<T extends ThreadedJob>(jobs: readonly T[]): T | undefined {
  let latest: T | undefined;
  for (const job of jobs) {
    if (latest === undefined || job.createdAt > latest.createdAt) latest = job;
  }
  return latest;
}

/** 这一版算不算真出了东西：跑完且落了盘。 */
export function hasArtifact(job: Pick<ThreadedJob, "status" | "relPath">): boolean {
  return job.status === "done" && job.relPath !== undefined && job.relPath !== "";
}

/** 会话里点开时给哪一版：见 StudioThread.pick。 */
export function pickOf<T extends ThreadedJob>(jobs: readonly T[], latest: T): T {
  if (hasArtifact(latest)) return latest;
  for (const job of jobs) {
    if (hasArtifact(job)) return job;
  }
  return latest;
}

/**
 * 把一条记录列表按会话归组，会话按最新版本的时间倒序。
 *
 * 入参乱序也不影响结果：版本内部按 createdAt 倒序、同刻按 id 定序，
 * 免得列表出现「刷新一下顺序就变」。
 */
export function groupThreads<T extends ThreadedJob>(jobs: readonly T[]): StudioThread<T>[] {
  const buckets = new Map<string, T[]>();
  for (const job of jobs) {
    const id = threadOf(job);
    const list = buckets.get(id);
    if (list === undefined) buckets.set(id, [job]);
    else list.push(job);
  }
  const out: StudioThread<T>[] = [];
  for (const [id, list] of buckets) {
    const sorted = [...list].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
    const latest = sorted[0];
    if (latest === undefined) continue;
    out.push({ id, jobs: sorted, latest, pick: pickOf(sorted, latest), updatedAt: latest.createdAt });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));
}

/**
 * 给读出来的记录补齐 threadId（只用于迁移，新记录在提交时就带着它）。
 *
 * 已经有 threadId 的原样保留；没有的按 `legacyKeyOf` 找上一条同内容的记录：
 * 落在时间窗内就挂到它那条会话上，否则自己开一条。`legacyKeyOf` 返回 null
 * 表示这条不参与收拢（比如内容不全，没法判断是不是同一次创作）。
 *
 * 输出保持入参顺序（侧栏是「新的在前」，这个顺序不能被迁移弄反），
 * 纯函数、幂等，也不改动入参。
 */
export function assignThreadIds<T extends ThreadedJob>(
  jobs: readonly T[],
  legacyKeyOf: (job: T) => string | null,
): Array<T & { threadId: string }> {
  const oldestFirst = [...jobs].sort(
    (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
  );
  const threads = new Map<string, { threadId: string; at: number }>();
  const assigned = new Map<T, string>();
  for (const job of oldestFirst) {
    const explicit = job.threadId;
    if (explicit !== undefined && explicit !== "") {
      assigned.set(job, explicit);
      continue;
    }
    const key = legacyKeyOf(job);
    const prev = key === null ? undefined : threads.get(key);
    const merge =
      prev !== undefined && job.createdAt - prev.at <= LEGACY_MERGE_WINDOW_MS;
    const threadId = merge && prev !== undefined ? prev.threadId : job.id;
    if (key !== null) threads.set(key, { threadId, at: job.createdAt });
    assigned.set(job, threadId);
  }
  return jobs.map((job) => ({ ...job, threadId: assigned.get(job) ?? job.id }));
}
