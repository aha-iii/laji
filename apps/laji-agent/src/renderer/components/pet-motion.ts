/**
 * 大肥鱼桌宠动作采样器 —— 移植自 YunYueSama/codex-deepseek-pet 的 src/renderer/motion.js。
 *
 * 作者：YunYueSama
 * 仓库：https://github.com/YunYueSama/codex-deepseek-pet
 * 许可：大肥鱼项目署名许可 1.0（可商用，须署名并注明经过修改）
 * 本文件为移植改编版：改为 TypeScript、按可用的图集裁剪动作表、接入本项目的动作名。
 *
 * 设计要点（原实现的意图，移植后保持不变）：
 * - 采样是**纯函数**：给「动作名 + 已播放毫秒」，返回该时刻的图集/帧号/形变。
 *   掉帧不会堆积，也不会因为定时器抖动而回退成上一帧 —— 这是原版不抽的基础。
 * - 图集是唯一实像：每帧都是完整角色，不在同一帧里叠两张图，避免双轮廓。
 * - 待机形变只做千分之一级别的呼吸，不逐帧缩放实像。
 */

export interface MotionClip {
  atlas: string;
  frames: number[];
  times: number[];
  loop: boolean;
  hold: boolean;
  stages?: { name: string; start: number; end: number }[];
}

export interface MotionPose {
  atlas: string;
  frame: number;
  /** 同图集内插值的下一帧，供可选的双帧混合；本项目只用单帧实像。 */
  nextFrame?: number;
  columns: number;
  flip: boolean;
  walking: boolean;
  /** 0..1 的眨眼强度，仅 idle-front 使用。 */
  blink: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  index: number;
  duration: number;
}

const seq = (start: number, count = 8): number[] => Array.from({ length: count }, (_, i) => start + i);

const clip = (
  atlas: string,
  frames: number[],
  ms: number | number[],
  loop = false,
  hold = false,
): MotionClip => ({
  atlas,
  frames,
  times: Array.isArray(ms) ? ms : frames.map(() => ms),
  loop,
  hold,
});

function timeline(atlas: string, stages: [string, number[], number | number[]][], hold = false): MotionClip {
  const c = clip(atlas, [], [], false, hold);
  c.stages = [];
  let at = 0;
  for (const [name, frames, ms] of stages) {
    const times = Array.isArray(ms) ? ms : frames.map(() => ms);
    if (times.length !== frames.length) throw new Error("动作阶段时长不匹配");
    c.stages.push({ name, start: at, end: at + times.reduce((a, b) => a + b, 0) });
    at = c.stages[c.stages.length - 1]!.end;
    c.frames.push(...frames);
    c.times.push(...times);
  }
  return c;
}

const odds = (start: number, count: number): number[] => seq(start, count).map((i) => i * 2 + 1);

/** 动作表：键名与上游一致，PetLayer 侧按 ACTION_ALIAS 映射过来。 */
export const CLIPS: Record<string, MotionClip> & Record<"wave" | "sleep" | "jump", MotionClip> = {
  idle: clip("idle-front", [0], 1000, true),
  breathe: clip("idle-front", [0], 1100),
  "story-recover": clip("idle-front", [0], 100),

  shift: clip("dense-idle", [1, 3, 5, 7, 5, 3, 1], [75, 80, 90, 100, 90, 80, 100]),
  settle: clip("dense-idle", [1, 3, 5, 3, 1], [100, 110, 130, 110, 130]),
  stretch: clip("dense-idle", [1, 3, 5, 7, 5, 3, 1], [90, 100, 120, 160, 120, 100, 120]),

  right: clip("inbetween-walk", [0, 1, 3, 2, 4, 5, 6, 7, 8, 9, 11, 10, 12, 13, 14, 15], 60, true),
  left: clip("inbetween-walk", [0, 1, 3, 2, 4, 5, 6, 7, 8, 9, 11, 10, 12, 13, 14, 15], 60, true),
  "stop-right": clip("motion-turn", [6, 5, 4, 3, 2, 1, 0], 60),
  "stop-left": clip("motion-turn", [6, 5, 4, 3, 2, 1, 0], 60),

  wave: timeline("dense-wave", [
    ["raise", [1, 3, 5, 7], [80, 70, 65, 65]],
    ["greet", [9, 11, 13, 15, 17, 19], [70, 65, 65, 65, 65, 70]],
    ["lower", [21, 23, 25, 27, 29, 31], [65, 65, 70, 75, 80, 100]],
  ]),
  eat: timeline("dense-eat", [
    ["reach", [1, 3, 5], [90, 100, 100]],
    ["lift", [7, 9, 11, 13, 15], 85],
    ["taste", [17, 19, 21, 23, 25], [110, 100, 100, 100, 110]],
    ["put-away", [27, 29, 31], [110, 100, 150]],
  ]),
  satisfied: clip("dense-eat", [25, 27, 29, 31], [140, 110, 100, 160]),
  sneak: timeline("dense-sneak", [
    ["reach", [1, 3, 5, 7, 9], [100, 100, 90, 100, 100]],
    ["eat", [11, 15, 17, 19, 21, 23, 25, 27, 29, 13], [90, 80, 80, 80, 80, 80, 80, 80, 90, 100]],
    ["recover", [31], 150],
  ]),
  dance: timeline("dense-dance", [
    ["prepare", [1, 3, 5], 80],
    ["sway", odds(3, 10), 85],
    ["recover", [27, 29, 31], [90, 100, 140]],
  ]),
  sleep: timeline(
    "dense-sleep",
    [
      ["yawn", [1, 3, 5, 7], [130, 170, 170, 130]],
      ["sit", [9, 11, 13], [120, 130, 140]],
      ["lie-down", [17, 19], [150, 180]],
      ["close-eyes", [21, 23], [150, 180]],
      ["settle", [25, 27, 29, 31], [180, 180, 180, 220]],
    ],
    true,
  ),
  jump: timeline("inbetween-jump", [
    ["prepare", [0, 1, 3], [65, 85, 90]],
    ["airborne", [5, 7, 9, 11, 13, 15, 17, 19], [45, 45, 50, 65, 65, 50, 45, 45]],
    ["land", [21, 23], [65, 70]],
    ["recover", [25, 27, 29, 31], [60, 65, 70, 100]],
  ]),
  hum: timeline("story-hum", [
    ["prepare", seq(0, 7), 70],
    ["hum", seq(7, 13), 85],
    ["notice", seq(20, 4), 75],
    ["recover", seq(24, 8), 75],
  ]),
  "meal-break": timeline("story-meal", [
    ["prepare", seq(0, 8), 75],
    ["meal", seq(8, 16), 90],
    ["recover", seq(24, 8), 75],
  ]),
  "token-game": timeline("story-token", [
    ["prepare", seq(0, 12), 80],
    ["puzzle", seq(12, 12), 85],
    ["recover", seq(24, 8), 75],
  ]),
  "tail-sway": timeline("story-tail", [
    ["out", odds(0, 8), 70],
    ["return", odds(8, 8), 80],
  ]),
  think: clip("story-token", [0, 1, 2], [110, 130, 180], false, true),
};

CLIPS.happy = CLIPS.wave;
CLIPS.curl = CLIPS.sleep;

/** 跳跃阶段边界在补齐中间帧后需要按新时长重算，和上游保持一致。 */
export const JUMP_AIRBORNE = CLIPS.jump!.stages!.find((s) => s.name === "airborne")!;

/** 任意动作播完后回落的目标。 */
const FALLBACK = "idle";

/** 上游对每帧图集用的列数：idle-front 是眨眼双帧，其余都是 4 列。 */
export function columnsOf(atlas: string): number {
  return atlas === "idle-front" ? 2 : 4;
}

/** 不等长间隔，避免像节拍器一样眨眼；一次闭合/张开约 200ms。 */
export function blinkAt(elapsed: number): number {
  const intervals = [5200, 7100, 4300, 8600, 6100];
  const period = intervals.reduce((a, b) => a + b, 0);
  let t = Math.max(0, elapsed) % period;
  for (const span of intervals) {
    if (t < span) {
      const b = t - (span - 200);
      return b < 0 ? 0 : b < 65 ? b / 65 : b < 105 ? 1 : Math.max(0, 1 - (b - 105) / 95);
    }
    t -= span;
  }
  return 0;
}

export interface SampleOptions {
  /** 可用的图集名集合；缺图集的动作回落成 idle，避免取到不存在的帧。 */
  available?: ReadonlySet<string>;
  reduced?: boolean;
}

function usable(name: string, available?: ReadonlySet<string>): MotionClip | null {
  const c = CLIPS[name];
  if (!c) return null;
  if (available && !available.has(c.atlas)) return null;
  return c;
}

/**
 * 采样某一时刻的姿态。`elapsed` 是动作已播放的毫秒数。
 * 播放完的一次性动作会递归回落到 idle，和上游一致。
 */
export function sample(action: string, elapsed: number, opts: SampleOptions = {}): MotionPose {
  const { available, reduced = false } = opts;
  const walking = action === "left" || action === "right";
  /* 起步先由正面完整转向 600ms，再进入步态；转向期间身体不位移。 */
  if (walking && !reduced && elapsed < 600 && available?.has("motion-turn")) {
    const frame = Math.min(7, Math.floor(Math.max(0, elapsed) / 75));
    return {
      atlas: "motion-turn",
      frame,
      columns: 4,
      flip: action === "left" && frame > 0,
      walking: false,
      blink: 0,
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      index: frame,
      duration: 600,
    };
  }
  if (walking && !reduced) elapsed = Math.max(0, elapsed - 600);

  const c = usable(action, available) ?? usable(FALLBACK, available)!;
  const duration = c.times.reduce((a, b) => a + b, 0);
  let t = Math.max(0, Number.isFinite(elapsed) ? elapsed : 0);
  if (!c.loop && !c.hold && t >= duration) {
    return sample(FALLBACK, t - duration, { available, reduced });
  }
  if (reduced) t = 0;
  else if (c.loop) t %= duration;
  else t = Math.min(t, duration - 1);

  let index = 0;
  while (index < c.times.length - 1 && t >= c.times[index]!) {
    t -= c.times[index]!;
    index++;
  }

  const frame = c.frames[index] ?? 0;
  const phase = elapsed / 1000;
  /* 静止待机保持原尺寸：逐帧微缩放会让细线在相邻像素间变软。 */
  const breathing = reduced || action === "idle" ? 0 : Math.sin((phase * Math.PI * 2) / (action === "sleep" ? 3.4 : 2.8));
  const spring = reduced ? 0 : Math.exp(-phase * 5) * Math.cos(phase * 22);
  const squash = action === "land" ? 0.18 * spring : 0;
  const jumpPhase = Math.max(0, Math.min(1, (elapsed - JUMP_AIRBORNE.start) / (JUMP_AIRBORNE.end - JUMP_AIRBORNE.start)));
  const micro =
    !reduced && ["shift", "settle", "breathe"].includes(action)
      ? Math.sin(Math.PI * Math.min(1, Math.max(0, elapsed / duration))) ** 2
      : 0;

  return {
    atlas: c.atlas,
    frame,
    columns: columnsOf(c.atlas),
    flip: action === "left" || (action === "stop-left" && frame > 0),
    walking,
    blink: !reduced && c.atlas === "idle-front" ? blinkAt(elapsed) : 0,
    x: 0,
    y: reduced
      ? 0
      : action === "jump"
        ? jumpPhase > 0 && jumpPhase < 1
          ? -Math.sin(jumpPhase * Math.PI) * 42
          : 0
        : walking
          ? -Math.abs(Math.sin((elapsed / duration) * Math.PI * 2)) * 1.5
          : 0,
    scaleX: 1 + squash + (action === "breathe" ? -0.008 * micro : 0),
    scaleY:
      1 +
      breathing * 0.0025 -
      squash +
      (action === "breathe" ? 0.016 : action === "settle" ? -0.014 : 0) * micro,
    rotation: action === "shift" ? Math.sin((phase * Math.PI * 2) / 3.2) * micro * 0.018 : 0,
    index,
    duration,
  };
}

/** 动作切换时只过渡重心、倾角与形变；实像不交叉淡化，避免双轮廓。 */
export function transition(from: MotionPose | null, to: MotionPose, elapsed: number, duration = 180): MotionPose {
  if (!from || elapsed >= duration) return to;
  const t = Math.max(0, elapsed / duration);
  const weight = t * t * (3 - 2 * t);
  const result = { ...to };
  for (const key of ["x", "y", "scaleX", "scaleY", "rotation"] as const) {
    result[key] = from[key] + (to[key] - from[key]) * weight;
  }
  return result;
}

/** 本项目动作名 → 上游片段名。认不出的动作用 idle。 */
export const ACTION_ALIAS: Record<string, string> = {
  idle: "idle",
  walk: "right",
  jump: "jump",
  sleep: "sleep",
  wave: "wave",
  eat: "eat",
  dance: "dance",
  sneak: "sneak",
  turn: "stop-right",
  stretch: "stretch",
  think: "think",
};

export function resolveActionName(action: string, facing: 1 | -1): string {
  if (action === "walk") return facing < 0 ? "left" : "right";
  return ACTION_ALIAS[action] ?? action;
}
