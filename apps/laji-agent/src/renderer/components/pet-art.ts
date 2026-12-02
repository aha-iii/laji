/**
 * 内置宠物形象（原创 SVG）。
 *
 * ── 宠物 ≠ 公仔（mascot） ─────────────────────────────────────────────
 * 公仔是**皮肤包的装饰件**：跟皮肤走，进 `skins/<id>/skin.json` 的
 * `mascots` / `mascotPool`，负责让皮肤有"人味"，无状态、不成长。
 * 宠物是**用户自己的**：跨皮肤常驻，有形象、闲话、行为、提醒与成长，
 * 不读皮肤包目录，也不出现在公仔候选池里。两套东西不要互相复用。
 *
 * 形象刻意不叫 Hello Kitty —— 那是三丽鸥的版权角色，不进内置库；
 * 这里的白猫是通用形象。
 */

import fatFishSheet from "../assets/pets/fat-fish.png";
import daFeiYuSheet from "../assets/pets/dafeiyu.png";
import deepseekSheet from "../assets/pets/deepseek.png";
import v1Dance from "../assets/pets/v1-dance.png";
import v1Eat from "../assets/pets/v1-eat.png";
import v1Idle from "../assets/pets/v1-idle.png";
import v1Jump from "../assets/pets/v1-jump.png";
import v1Sleep from "../assets/pets/v1-sleep.png";
import v1Sneak from "../assets/pets/v1-sneak.png";
import v1Turn from "../assets/pets/v1-turn.png";
import v1Walk from "../assets/pets/v1-walk.png";
import v1Wave from "../assets/pets/v1-wave.png";

export interface PetArt {
  /** 形象 id，也是素材文件名语义（cry.svg / croissant.svg / cat.svg）。 */
  readonly id: string;
  /** 面板上显示的中文名。 */
  readonly label: string;
}

export const PET_ART_LIST: readonly PetArt[] = [
  { id: "whale", label: "大肥鱼 · 原版" },
  { id: "fatfish", label: "大肥鱼 · 经典" },
  { id: "motion", label: "大肥鱼 · 全动作" },
  { id: "dafeiyu", label: "大肥鱼 · 精绘" },
  { id: "dsh", label: "大肥鱼 · DSH" },
  { id: "cry", label: "哭娃" },
  { id: "croissant", label: "牛角包" },
  { id: "cat", label: "白猫" },
];

export const PET_ART_IDS: readonly string[] = PET_ART_LIST.map((p) => p.id);

export function petArtLabel(id: string): string {
  return PET_ART_LIST.find((p) => p.id === id)?.label ?? id;
}

const CRY = `<svg viewBox="0 0 120 130" xmlns="http://www.w3.org/2000/svg">
  <ellipse cx="60" cy="118" rx="24" ry="5" fill="#000" opacity=".06"/>
  <ellipse cx="60" cy="94" rx="27" ry="22" fill="#f5a8bf"/>
  <ellipse cx="60" cy="62" rx="32" ry="28" fill="#ffc2d4"/>
  <ellipse class="pet-eye" cx="49" cy="60" rx="6" ry="7" fill="#4a3540"/>
  <ellipse class="pet-eye" cx="71" cy="60" rx="6" ry="7" fill="#4a3540"/>
  <circle cx="51" cy="57" r="2" fill="#fff"/><circle cx="73" cy="57" r="2" fill="#fff"/>
  <path d="M53 78c4-3 10-3 14 0" fill="none" stroke="#8a5f6c" stroke-width="2.2" stroke-linecap="round"/>
  <path class="pet-tear" d="M40 68c-1 7 0 12 3 15" fill="none" stroke="#8fd6f7" stroke-width="3.6" stroke-linecap="round"/>
  <circle cx="35" cy="72" r="5" fill="#ff8fae" opacity=".45"/><circle cx="85" cy="72" r="5" fill="#ff8fae" opacity=".45"/>
</svg>`;

const croissant = (u: string | number): string => `<svg viewBox="0 0 120 130" xmlns="http://www.w3.org/2000/svg">
  <defs><linearGradient id="pet-g-${u}" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#fbe0b4"/><stop offset="1" stop-color="#e8b676"/></linearGradient></defs>
  <ellipse cx="60" cy="112" rx="30" ry="5" fill="#000" opacity=".06"/>
  <path d="M18 92c-2-18 4-34 14-42 8-6 18-2 20 8 2 8-4 14-10 12" fill="none" stroke="#d9a05f" stroke-width="9" stroke-linecap="round"/>
  <path d="M102 92c2-18-4-34-14-42-8-6-18-2-20 8-2 8 4 14 10 12" fill="none" stroke="#d9a05f" stroke-width="9" stroke-linecap="round"/>
  <ellipse cx="60" cy="86" rx="36" ry="27" fill="url(#pet-g-${u})"/>
  <path d="M32 74c10 6 20 8 28 8s18-2 28-8" fill="none" stroke="#d9a05f" stroke-width="2.4"/>
  <ellipse class="pet-eye" cx="49" cy="82" rx="4.6" ry="5.4" fill="#4a3524"/>
  <ellipse class="pet-eye" cx="71" cy="82" rx="4.6" ry="5.4" fill="#4a3524"/>
  <circle cx="50" cy="80" r="1.6" fill="#fff"/><circle cx="72" cy="80" r="1.6" fill="#fff"/>
  <path d="M55 94c3 3 7 3 10 0" fill="none" stroke="#4a3524" stroke-width="2" stroke-linecap="round"/>
  <circle cx="36" cy="90" r="4.4" fill="#f08a6a" opacity=".4"/><circle cx="84" cy="90" r="4.4" fill="#f08a6a" opacity=".4"/>
</svg>`;

const CAT = `<svg viewBox="0 0 120 130" xmlns="http://www.w3.org/2000/svg">
  <ellipse cx="60" cy="118" rx="26" ry="5" fill="#000" opacity=".06"/>
  <path class="pet-tail" d="M86 100c12 3 15-6 9-13" fill="none" stroke="#f7f1ee" stroke-width="8" stroke-linecap="round"/>
  <ellipse cx="60" cy="94" rx="26" ry="21" fill="#fdf8f6"/>
  <path class="pet-ear" d="M34 48l-5-17 18 9zM86 48l5-17-18 9z" fill="#fdf8f6" stroke="#f0dfe0" stroke-width="1.6"/>
  <path d="M42 42l-2-8 6 4zM78 42l2-8-6 4z" fill="#ffb9c9"/>
  <ellipse cx="60" cy="64" rx="31" ry="27" fill="#fdf8f6" stroke="#f0dfe0" stroke-width="1.4"/>
  <path d="M32 60c-5-1-8 2-7 6M88 60c5-1 8 2 7 6" fill="none" stroke="#f0dfe0" stroke-width="2.2"/>
  <ellipse class="pet-eye" cx="48" cy="62" rx="4.4" ry="5.4" fill="#43312f"/>
  <ellipse class="pet-eye" cx="72" cy="62" rx="4.4" ry="5.4" fill="#43312f"/>
  <circle cx="49" cy="60" r="1.6" fill="#fff"/><circle cx="73" cy="60" r="1.6" fill="#fff"/>
  <ellipse cx="60" cy="72" rx="3.6" ry="2.6" fill="#ffc46b"/>
  <path d="M20 66h11M20 72l11 2M100 66H89M100 72l-11 2" stroke="#e2cfd0" stroke-width="1.8" stroke-linecap="round"/>
  <circle cx="38" cy="72" r="4.4" fill="#ff9db5" opacity=".5"/><circle cx="82" cy="72" r="4.4" fill="#ff9db5" opacity=".5"/>
</svg>`;

/** 取形象内联 SVG。`uid` 只用于渐变 id 去重，同屏多只不会串色。 */
export function petArtSvg(id: string, uid: string | number = 0): string | null {
  if (id === "cry") return CRY;
  if (id === "croissant") return croissant(uid);
  if (id === "cat") return CAT;
  return null;
}

/**
 * Codex 图集规格（V2：8 列 × 11 行，单格 192×208）。
 *
 * 用图集而不是 GIF：漫游时要按朝向切行，GIF 只有一个方向。
 * 素材来自 `gmskywalker/deepseek-fat-fish-codex-pet`，仓库未声明许可证，
 * 只作本机自用；对外分发前必须换成有授权的素材。
 */
export interface PetAtlas {
  readonly src: string;
  readonly cols: number;
  readonly cellW: number;
  readonly cellH: number;
  /** 每行实际帧数（实测：空单元格已从图集中抠成透明）。 */
  readonly frames: readonly number[];
  /** 语义行（0 基）：站立 / 向左跑 / 向右跑。 */
  readonly rowIdle: number;
  readonly rowLeft: number;
  readonly rowRight: number;
  /** 可选：「开心」行（原画里头顶冒星星）。点击与收到提醒时播这一行。 */
  readonly rowHappy?: number;
}

const PET_ATLASES: Record<string, PetAtlas> = {
  fatfish: {
    src: fatFishSheet,
    cols: 8,
    cellW: 192,
    cellH: 208,
    /* 逐行实测非空帧数：row0 只有 7 帧，硬跑 8 帧就会闪出黑格。 */
    frames: [7, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8],
    rowIdle: 0,
    rowLeft: 1,
    rowRight: 2,
    rowHappy: 4,
  },
  /* YunYueSama/codex-deepseek-pet 的高完成度重绘图集。
   * 署名许可 1.0：作者 YunYueSama，仓库 github.com/YunYueSama/codex-deepseek-pet，
   * 已做修改（黑底抠透明、空帧剔除）。 */
  dafeiyu: {
    src: daFeiYuSheet,
    cols: 8,
    cellW: 192,
    cellH: 208,
    /* 实测 alpha 占比：row0 后两格 2.9%、row4 后三格 9.1%、row6 后两格 8.2%，
       均为低于同期正常帧（29~93%）的残留占位图，不能算动画帧。 */
    frames: [6, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8],
    rowIdle: 0,
    rowLeft: 1,
    rowRight: 2,
    rowHappy: 4,
  },
  /* RYANFFY/deepseek-dafeiyu-pet（DSH 联动增强版）的静态素材合成图集。
   * 原仓库 sprites/ 只有 正面/侧面/背面 三个姿态，每个再有 187/238/306 三个尺寸副本
   * （后缀是像素高度，不是旋转角度），没有任何动作帧。
   * 这里的 4 帧循环是 scripts/pet-static-to-atlas.mjs 合成的：
   * 站立行做漂浮呼吸（0/-2/-3/-2），行走行做蹦跶（0/-5/-7/-5），
   * 朝右行直接由朝左行像素翻转，保证两侧严格对称。 */
  dsh: {
    src: deepseekSheet,
    cols: 4,
    cellW: 192,
    cellH: 208,
    frames: [4, 4, 4],
    rowIdle: 0,
    rowLeft: 1,
    rowRight: 2,
  },
};

/** 取图集规格；不是图集形象时返回 null，调用方回落到内联 SVG。 */
export function petAtlas(id: string): PetAtlas | null {
  return PET_ATLASES[id] ?? null;
}

/** 点击宠物时说的话。与提醒文案分开：这里是闲聊，提醒在 pet-reminders.ts。 */
export const PET_CHATTER: Record<string, readonly string[]> = {
  whale: ["嗯？你叫我？", "我不是大肥鱼，我只是有点圆", "饭要好好吃，问题要慢慢嚼"],
  fatfish: ["噗噜噗噜……", "今天也要好好喝水", "我是大肥鱼，不是胖"],
  motion: ["嗯？你叫我？", "看好了，我还会跳舞", "别摇，刚睡醒……"],
  dafeiyu: ["嗯？你叫我？", "饭要好好吃，问题要慢慢嚼", "才、才不是大肥鱼呢"],
  dsh: ["余额还够吗？", "今天烧了多少 token？", "盯——我在看账本"],
  cry: ["呜……你回来啦", "今天也一起加油吧", "我刚才哭了一小下"],
  croissant: ["我是可颂哦", "饿了……你饿吗", "烤箱味儿的梦"],
  cat: ["喵？（歪头）", "尾巴不是玩具", "我刚睡醒"],
};

/* ── 全动作库 ───────────────────────────────────────────────────────
 *
 * 上游 YunYueSama/codex-deepseek-pet 的 v1 素材是每个动作一张独立图集，
 * 而不是一张大图用行号索引。原始文件是 4 列 × 512px 格（2048×4096，单张 8 MB），
 * scripts/pet-v1-pack.mjs 已把它们压到 144×128 格、4 列，并做了三件事：
 *   1. 按 alpha 包围盒剔除占位格；
 *   2. 以**整个动作的并集包围盒**裁切，逐帧各自裁会让角色上下抖；
 *   3. 全动作统一缩放比、底部对齐，切动作时角色不会忽大忽小。
 *
 * 帧数实测：dense-* 系列每动作 32 帧（含上游补绘的中间帧），
 * walk 用 inbetween-walk 的 16 帧步态，turn 用 motion-turn 的 8 帧转身。
 */
export type PetActionName =
  | "idle"
  | "walk"
  | "wave"
  | "eat"
  | "dance"
  | "sleep"
  | "jump"
  | "sneak"
  | "turn";

export interface PetActionSheet {
  readonly src: string;
  readonly cols: number;
  readonly cellW: number;
  readonly cellH: number;
  readonly frames: number;
  /** 单帧停留毫秒。32 帧序列已含补帧，停留比上游 16 帧版本短一半。 */
  readonly ms: number;
  /** 首尾接缝跳变明显的动作（吃、睡、挥手）往返播放，回卷处不会抽一下。 */
  readonly pingpong?: boolean;
}

export interface PetActionSet {
  readonly sheets: Partial<Record<PetActionName, PetActionSheet>>;
  /** 预加载顺序：最常用的排前面，首屏不会等最后一张。 */
  readonly order: readonly PetActionName[];
}

const V1_COLS = 4;
const V1_CELL_W = 144;
const V1_CELL_H = 128;
const V1_MS = 45;

function v1(src: string, frames: number, ms = V1_MS, pingpong = false): PetActionSheet {
  return { src, cols: V1_COLS, cellW: V1_CELL_W, cellH: V1_CELL_H, frames, ms, pingpong };
}

const PET_ACTION_SETS: Record<string, PetActionSet> = {
  motion: {
    order: ["idle", "walk", "wave", "jump", "sleep", "dance", "eat", "sneak", "turn"],
    sheets: {
      idle: v1(v1Idle, 32),
      walk: v1(v1Walk, 16, 60),
      wave: v1(v1Wave, 32, V1_MS, true),
      jump: v1(v1Jump, 32, 38),
      sleep: v1(v1Sleep, 32, 95, true),
      dance: v1(v1Dance, 32),
      eat: v1(v1Eat, 32, V1_MS, true),
      sneak: v1(v1Sneak, 32),
      turn: v1(v1Turn, 8, 50),
    },
  },
};

/** 取全动作库；普通图集形象或 SVG 形象返回 null。 */
export function petActionSet(id: string): PetActionSet | null {
  return PET_ACTION_SETS[id] ?? null;
}

/** 待机时自己会做的小动作，与点击反应的 wave 区分开。 */
export const PET_IDLE_ACTS: readonly PetActionName[] = ["dance", "eat", "sneak", "wave"];
