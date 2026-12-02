/**
 * 宠物主动提醒的纯逻辑：只算「该不该提」，不碰 DOM、不碰计时器。
 *
 * 语义用「累计活跃毫秒」而不是墙钟时间：窗口不可见时不累计，
 * 所以午饭挂机两小时回来不会被立刻催着起身。
 */

/** 提醒类别：起身活动 / 眼睛休息 / AI 动向。 */
export type PetReminderKind = "stretch" | "eyes" | "ai";

export interface PetReminderOptions {
  /** 连续活跃多久催一次起身（ms），默认 45min。 */
  stretchMs: number;
  /** 多久提一次 AI 动向（ms），默认 3h。 */
  aiMs: number;
  /** 弹过之后的免打扰窗口（ms），默认 10min。 */
  snoozeMs: number;
}

export const PET_REMINDER_DEFAULTS: PetReminderOptions = {
  stretchMs: 45 * 60_000,
  aiMs: 180 * 60_000,
  snoozeMs: 10 * 60_000,
};

export interface PetReminderClock {
  /** 累计活跃毫秒（窗口可见才算）。 */
  activeMs: number;
  /** 上次起身/眼睛提醒或确认时的活跃毫秒。 */
  stretchAt: number;
  /** 上次 AI 动向提醒或确认时的活跃毫秒。 */
  aiAt: number;
  /** 上次弹提醒的活跃毫秒；null = 还没弹过。 */
  shownAt: number | null;
}

export function createReminderClock(): PetReminderClock {
  return { activeMs: 0, stretchAt: 0, aiAt: 0, shownAt: null };
}

/** 推进活跃时钟；窗口不可见时传 visible=false，不累计。 */
export function tickClock(
  clock: PetReminderClock,
  deltaMs: number,
  visible = true,
): PetReminderClock {
  if (!visible || deltaMs <= 0) return clock;
  return { ...clock, activeMs: clock.activeMs + deltaMs };
}

/**
 * 现在该弹哪一条。长周期（AI）优先，避免两条挤在一起时把 AI 永久饿死。
 * 返回 null = 安静待着。
 */
export function dueReminder(
  clock: PetReminderClock,
  opts: PetReminderOptions = PET_REMINDER_DEFAULTS,
): PetReminderKind | null {
  if (clock.shownAt !== null && clock.activeMs - clock.shownAt < opts.snoozeMs) return null;
  if (clock.activeMs - clock.aiAt >= opts.aiMs) return "ai";
  if (clock.activeMs - clock.stretchAt >= opts.stretchMs) {
    // 起身和眼睛交替：顺位 0 催起来动，下一轮催远眺，别重复同一句。
    const round = Math.floor((clock.activeMs - clock.stretchAt) / opts.stretchMs) - 1;
    return round % 2 === 1 ? "eyes" : "stretch";
  }
  return null;
}

/** 记一次弹出：进入免打扰窗口。 */
export function markShown(clock: PetReminderClock): PetReminderClock {
  return { ...clock, shownAt: clock.activeMs };
}

/** 用户理会了（起身回来 / 点掉气泡）：重置对应节奏，同时解除免打扰。 */
export function acknowledgeReminder(
  clock: PetReminderClock,
  kind: PetReminderKind,
): PetReminderClock {
  const base: PetReminderClock = { ...clock, shownAt: null };
  if (kind === "ai") return { ...base, aiAt: clock.activeMs };
  // 起身回来顺手把两条节奏都归零：刚动过，不该马上再被 AI 动向追。
  return { ...base, stretchAt: clock.activeMs };
}

const LINES: Record<PetReminderKind, readonly string[]> = {
  stretch: [
    "坐太久啦，站起来走两步嘛～",
    "伸个懒腰！我陪你一起 ✧",
    "喝口水吧，杯子空了吧？",
    "腰要抗议了，起来晃两分钟～",
  ],
  eyes: [
    "眼睛歇一下，看看窗外远处 ~",
    "闭眼 20 秒，我帮你数着 ✧",
    "盯屏幕太久咯，眨眨眼？",
    "望向 6 米外，20 秒就好",
  ],
  ai: [
    "要不要看看今天的 AI 新动向？",
    "AI 圈子又有新东西了，要我说说吗？",
    "该刷一下最新 AI 进展啦 ✧",
    "有新模型/新论文？我可以帮你问",
  ],
};

/** 按轮次取文案：同一条提醒连续弹两次不会撞句。 */
export function reminderText(kind: PetReminderKind, round: number): string {
  const pool = LINES[kind];
  const i = Math.abs(Math.trunc(round)) % pool.length;
  return pool[i]!;
}

/** 提醒对应的宠物动作（复用 SkinMascots 的 ReactKind 词表，缺省降级到 nod）。 */
export function reminderAct(kind: PetReminderKind): "jump" | "nod" | "floaty" {
  if (kind === "stretch") return "jump";
  if (kind === "eyes") return "nod";
  return "floaty";
}

/** 提醒该挂多久：AI 动向是「要不要聊」，挂久一点；起身两秒就够看见。 */
export function reminderHoldMs(kind: PetReminderKind): number {
  return kind === "ai" ? 6000 : 4200;
}
