// v1 mock + types for automated tasks UI until daemon ListScheduledJobs is wired.

import type { ConversationState, RunItem, RunMetrics, RunView, UiMode } from "@laji/client-core/shared/model";
import type { SendOptions } from "@laji/client-core/shared/messages";
import { formatNextTriggerLabel } from "../../shared/schedule-eval";
import {
  blankJobComposerPick,
  normalizeJobPick as normalizeJobPickShared,
  resolveScheduledJobModelId,
  resolveScheduledJobWorkspacePath as resolveScheduledJobWorkspacePathShared,
  scheduledJobPrompt,
  scheduledJobSendOptions as scheduledJobSendOptionsShared,
} from "../../shared/scheduled-job-run";

export { resolveScheduledJobModelId, scheduledJobPrompt };
import type { PersistedScheduledJob } from "../../shared/scheduled-jobs";
import type { MessageKey } from "../i18n";

export type AutomationView = "list" | "form" | "logs" | "run";

export type ScheduleFreq = "cron" | "interval" | "once";
export type ScheduleEvery = "day" | "weekday" | "week";

/** 表单里的日程。列表上的人话文案由 `buildSchedule` 生成。 */
export interface JobSchedule {
  freq: ScheduleFreq;
  every: ScheduleEvery;
  weekday: string;
  time: string;
  intervalN: string;
  intervalUnit: "hour" | "minute";
  once: string;
  from: string;
  until: string;
}

/** 表单输入条里勾选的模式、技能、连接器和专家。随任务保存，再编辑时还原。 */
export type JobComposerPick = import("../../shared/scheduled-job-run").JobComposerPick;

export interface JobDraft extends JobSchedule, JobComposerPick {
  title: string;
  prompt: string;
  /** 空字符串表示默认工作区（内置 Workbench）。 */
  workspacePath: string;
}

export type ScheduleBuildError = "dateOrder" | "onceRequired" | "intervalRequired" | "intervalMin";

export function blankSchedule(): JobSchedule {
  return {
    freq: "cron",
    every: "day",
    weekday: "1",
    time: "07:09",
    intervalN: "6",
    intervalUnit: "hour",
    once: "",
    from: "",
    until: "",
  };
}

export function blankPick(): JobComposerPick {
  return blankJobComposerPick();
}

/** 从 persisted `pick` 或旧任务行还原 composer 勾选。 */
export function normalizeJobPick(raw: unknown): JobComposerPick {
  return normalizeJobPickShared(raw) as JobComposerPick;
}

/** 空 `workspacePath` = 内置 Workbench，不用侧边栏当前文件夹。 */
export function resolveScheduledJobWorkspacePath(
  jobWorkspacePath: string,
  recent: ReadonlyArray<{ path: string; kind?: "workbench" | "folder" }>,
  currentPath?: string | null,
): string {
  const fromShared = resolveScheduledJobWorkspacePathShared(jobWorkspacePath, recent, "");
  return fromShared || currentPath?.trim() || "";
}

/** 定时任务 CreateRun 选项（skills / MCP / expert / schedule_job_id）。 */
export function scheduledJobSendOptions(
  pick: JobComposerPick,
  scheduleJobId: string,
  scheduleFireId?: string,
): SendOptions {
  return scheduledJobSendOptionsShared(pick, scheduleJobId, scheduleFireId);
}

export function blankDraft(): JobDraft {
  return { title: "", prompt: "", workspacePath: "", ...blankSchedule(), ...blankPick() };
}

export function scheduleOf(draft: JobDraft): JobSchedule {
  return {
    freq: draft.freq,
    every: draft.every,
    weekday: draft.weekday,
    time: draft.time,
    intervalN: draft.intervalN,
    intervalUnit: draft.intervalUnit,
    once: draft.once,
    from: draft.from,
    until: draft.until,
  };
}

export interface ScheduledJobRow {
  id: string;
  title: string;
  workspace: string;
  schedule: string;
  cron: string;
  tz: string;
  mode: string;
  next: string;
  last: string;
  enabled: boolean;
  /** Creation time (ms); 0 = unknown (legacy mock id). */
  createdAtMs: number;
  prompt: string;
  /** 空字符串表示默认工作区（内置 Workbench）。 */
  workspacePath: string;
  sched: JobSchedule;
  pick: JobComposerPick;
}

export interface ScheduledFireRow {
  id: string;
  at: string;
  status: "success" | "skip" | "fail" | "running";
  label: string;
  duration: string;
  note: string;
  /** Daemon run. Empty until CreateRun returns. Hidden from the workspace sidebar. */
  runId: string;
}

export interface JobTemplate {
  id: string;
  category: string;
  titleKey: MessageKey;
  blurbKey: MessageKey;
  promptKey: MessageKey;
  freq: "cron" | "interval" | "once";
  every?: ScheduleEvery;
  weekday?: string;
  time?: string;
  intervalN?: string;
  intervalUnit?: "hour" | "minute";
  once?: string;
  mode: UiMode;
}

export const TEMPLATE_CATEGORIES = [
  { id: "all", labelKey: "automation.templates.cat.all" as const },
  { id: "dev", labelKey: "automation.templates.cat.dev" as const },
  { id: "office", labelKey: "automation.templates.cat.office" as const },
  { id: "market", labelKey: "automation.templates.cat.market" as const },
  { id: "learn", labelKey: "automation.templates.cat.learn" as const },
  { id: "life", labelKey: "automation.templates.cat.life" as const },
  { id: "leisure", labelKey: "automation.templates.cat.leisure" as const },
];

export const JOB_TEMPLATES: JobTemplate[] = [
  {
    id: "repo",
    category: "dev",
    titleKey: "automation.template.repo.title",
    blurbKey: "automation.template.repo.blurb",
    promptKey: "automation.template.repo.prompt",
    freq: "cron",
    every: "weekday",
    time: "09:00",
    mode: "readonly",
  },
  {
    id: "deps",
    category: "dev",
    titleKey: "automation.template.deps.title",
    blurbKey: "automation.template.deps.blurb",
    promptKey: "automation.template.deps.prompt",
    freq: "cron",
    every: "day",
    time: "08:30",
    mode: "readonly",
  },
  {
    id: "weekly",
    category: "office",
    titleKey: "automation.template.weekly.title",
    blurbKey: "automation.template.weekly.blurb",
    promptKey: "automation.template.weekly.prompt",
    freq: "cron",
    every: "week",
    weekday: "5",
    time: "17:00",
    mode: "readonly",
  },
  {
    id: "news",
    category: "market",
    titleKey: "automation.template.news.title",
    blurbKey: "automation.template.news.blurb",
    promptKey: "automation.template.news.prompt",
    freq: "cron",
    every: "day",
    time: "07:09",
    mode: "readonly",
  },
  {
    id: "stock",
    category: "market",
    titleKey: "automation.template.stock.title",
    blurbKey: "automation.template.stock.blurb",
    promptKey: "automation.template.stock.prompt",
    freq: "cron",
    every: "weekday",
    time: "09:15",
    mode: "readonly",
  },
];

/** Localised display for list column; unknown time shows em dash. */
export function formatJobCreatedAt(ms: number): string {
  if (ms <= 0) return "—";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 列表「下次触发」列：绝对日期时间（任务时区），非「下次 HH:mm」。 */
function fireAtMs(fire: Pick<ScheduledFireRow, "id" | "at">): number {
  const m = /^f-(\d+)$/.exec(fire.id.trim());
  if (m) return Number(m[1]);
  const parsed = Date.parse(fire.at.trim().replace(" ", "T"));
  return Number.isFinite(parsed) ? parsed : 0;
}

function pickLatestFire(
  fires: readonly Pick<ScheduledFireRow, "id" | "at">[] | undefined,
): Pick<ScheduledFireRow, "id" | "at"> | null {
  if (!fires?.length) return null;
  let best = fires[0]!;
  let bestMs = fireAtMs(best);
  for (const f of fires) {
    const ms = fireAtMs(f);
    if (ms >= bestMs) {
      best = f;
      bestMs = ms;
    }
  }
  return best;
}

export function latestFireAt(
  fires: readonly Pick<ScheduledFireRow, "id" | "at">[] | undefined,
): string {
  return pickLatestFire(fires)?.at.trim() ?? "";
}

/** 列表「上次执行」：优先最近一条 fire 的 `at`（含秒），不用「今天 xx 已完成」。 */
export function lastExecutionDisplay(
  fires: readonly Pick<ScheduledFireRow, "id" | "at">[] | undefined,
  fallbackLast: string,
  neverLabel: string,
): string {
  const latest = pickLatestFire(fires);
  if (latest?.at.trim()) return latest.at.trim();
  const fb = fallbackLast.trim();
  if (!fb || fb === "—" || fb === neverLabel || fb === "未运行" || fb === "Never run") return neverLabel;
  const abs = fb.split("·")[0]?.trim() ?? fb;
  if (/^\d{4}-\d{2}-\d{2}\s\d/.test(abs)) return abs;
  return neverLabel;
}

export function lastExecutionSortMs(
  fires: readonly Pick<ScheduledFireRow, "id" | "at">[] | undefined,
  fallbackLast: string,
): number {
  const latest = pickLatestFire(fires);
  if (latest) return fireAtMs(latest);
  const fb = fallbackLast.trim();
  if (/^\d{4}-\d{2}-\d{2}\s/.test(fb)) {
    const parsed = Date.parse(fb.replace(" ", "T"));
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function nextTriggerLabel(
  job: Pick<ScheduledJobRow, "id" | "cron" | "tz" | "sched" | "createdAtMs"> & {
    fires?: PersistedScheduledJob["fires"];
  },
): string {
  const row: PersistedScheduledJob = {
    id: job.id ?? "job",
    title: "",
    workspace: "",
    workspacePath: "",
    schedule: "",
    cron: job.cron,
    tz: job.tz || "Asia/Shanghai",
    mode: "",
    next: "",
    last: "",
    enabled: true,
    prompt: "",
    createdAtMs: job.createdAtMs,
    sched: job.sched,
    pick: {},
    fires: (job.fires as PersistedScheduledJob["fires"]) ?? [],
  };
  return formatNextTriggerLabel(row);
}

export function jobCreatedAtMs(job: Pick<ScheduledJobRow, "id" | "createdAtMs">): number {
  if (job.createdAtMs > 0) return job.createdAtMs;
  const m = /^job-(\d{10,})$/.exec(job.id.trim());
  if (m) return Number(m[1]);
  return 0;
}

/** Demo rows only when no `scheduled-jobs.json`; prefer empty list + templates. */
export function mockInitialJobs(): ScheduledJobRow[] {
  return [];
}

export const MOCK_FIRE_LOGS: Record<string, ScheduledFireRow[]> = {
  mem: [
    { id: "f-m3", at: "2026-09-28 07:09:02", status: "success", label: "成功", duration: "13 秒", note: "—", runId: "" },
    { id: "f-m2", at: "2026-09-27 07:09:01", status: "success", label: "成功", duration: "11 秒", note: "—", runId: "" },
    { id: "f-m1", at: "2026-09-26 07:09:03", status: "skip", label: "跳过", duration: "—", note: "上一轮仍在运行", runId: "" },
  ],
  repo: [
    { id: "f-r2", at: "2026-09-27 09:00:00", status: "success", label: "成功", duration: "28 秒", note: "—", runId: "" },
  ],
  notes: [],
};

function wallMsOf(duration: string): number {
  const n = Number.parseInt(duration, 10);
  return Number.isFinite(n) && n > 0 ? n * 1000 : 0;
}

function startedAtMs(at: string): number {
  const ms = Date.parse(at.replace(" ", "T") + "+08:00");
  return Number.isFinite(ms) ? ms : 0;
}

function toolItem(id: string, toolName: string, argumentsJson: string, output: string, durationMs: number, startedAtMs: number): RunItem {
  return {
    kind: "tool",
    id,
    callId: id,
    toolName,
    argumentsJson,
    state: "ok",
    output,
    outputBytes: output.length,
    durationMs,
    startedAtMs,
  };
}

/** 成功的 fire 各有一份已结束的 Run，详情页用和普通会话相同的时间线回放。 */
const FIRE_TRANSCRIPTS: Record<string, RunItem[]> = {
  "f-m3": [
    {
      kind: "reasoning",
      id: "f-m3-think",
      text: "先检索过去 24 小时 DRAM / NAND 的公开动态，再按对产能和价格的影响筛 5–8 条。",
      startedAtMs: startedAtMs("2026-09-28 07:09:02"),
    },
    toolItem(
      "f-m3-search",
      "builtin:web_search",
      JSON.stringify({ query: "DRAM NAND 存储 过去24小时 产能 价格" }),
      "6 条公开来源：TrendForce、三星电子、SK 海力士、美光、铠侠、西部数据。",
      4200,
      startedAtMs("2026-09-28 07:09:02") + 800,
    ),
    {
      kind: "assistant",
      id: "f-m3-answer",
      text: [
        "过去 24 小时筛出 6 条公开动态，按重要性排列，每条都标了来源。",
        "",
        "1. **三星平泽 P4 DRAM 产能上修** — 公司公告，预计下季位元出货增加。",
        "2. **SK 海力士 HBM 订单排至明年** — TrendForce，服务器存储继续挤占常规 DRAM。",
        "3. **美光下调消费级 NAND 报价指引** — 公司简报，手机端库存仍高。",
        "4. **铠侠四日市工厂短暂停电** — 公司声明，影响小时级，未改季度指引。",
        "5. **西部数据企业级 SSD 交期延长** — 渠道报价，企业 NAND 仍紧。",
        "6. **现货 DRAM 合约价周环比持平** — 行业报价汇总，未见新一轮下跌。",
      ].join("\n"),
    },
  ],
  "f-m2": [
    toolItem(
      "f-m2-search",
      "builtin:web_search",
      JSON.stringify({ query: "DRAM NAND news 2026-09-27" }),
      "5 条公开来源。",
      3100,
      startedAtMs("2026-09-27 07:09:01") + 600,
    ),
    {
      kind: "assistant",
      id: "f-m2-answer",
      text: "过去 24 小时筛出 5 条。头部是美光财报电话会里对 HBM 出货的上修，其余为现货报价和两家模组厂的库存评论。每条都注明了来源。",
    },
  ],
  "f-r2": [
    toolItem(
      "f-r2-grep",
      "builtin:grep",
      JSON.stringify({ pattern: "TODO|FIXME", path: "." }),
      "未提交改动 3 个文件；未发现会阻断构建的标记。",
      1800,
      startedAtMs("2026-09-27 09:00:00") + 400,
    ),
    toolItem(
      "f-r2-read",
      "builtin:read_file",
      JSON.stringify({ path: "README.md" }),
      "已读工作区说明，未改文件。",
      900,
      startedAtMs("2026-09-27 09:00:00") + 2400,
    ),
    {
      kind: "assistant",
      id: "f-r2-answer",
      text: "只读看过工作区。未提交改动集中在 3 个文件，没有会阻断构建的 TODO / FIXME。这次没有改任何文件。",
    },
  ],
};

function metricsOf(items: RunItem[], wallMs: number): RunMetrics {
  const toolCalls = items.filter((item) => item.kind === "tool").length;
  return {
    inputTokens: 1800 + toolCalls * 900,
    outputTokens: 420 + toolCalls * 80,
    toolCalls,
    wallMs,
    costUsdMicros: 0,
    cacheReadTokens: 0,
    cached: false,
    profile: "",
    modelCalls: 1,
  };
}

/** 把一次成功触发还原成已结束的 Run。没有对应会话的记录不编造回复。 */
export function replayOf(prompt: string, fire: ScheduledFireRow): ConversationState | null {
  if (fire.status !== "success") return null;
  const items = FIRE_TRANSCRIPTS[fire.id];
  if (!items) return null;
  const createdAtMs = startedAtMs(fire.at);
  const wallMs = wallMsOf(fire.duration);
  const run: RunView = {
    runId: fire.id,
    prompt,
    parentRunId: null,
    mode: "readonly",
    modelId: null,
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs,
    replay: true,
    status: "completed",
    items,
    metrics: metricsOf(items, wallMs),
    error: null,
    lastSeq: items.length,
    endedAtMs: createdAtMs + wallMs,
    streamError: null,
    contextBreakdown: null,
    queryRefined: null,
    lastCompaction: null,
    changes: null,
    restored: null,
    todos: [],
  };
  return { runs: [run] };
}
