/**
 * 皮肤包吉祥物层：包在 skin.json 里声明 `mascots` 后，会话区两侧空白区出现
 * 互动小玩偶。待机漂浮/眨眼（CSS），点击随机触发反应动画 + 气泡台词 + 粒子。
 *
 * 摆位 fixed 定位在视口边缘，z-index 压在面板之下；窄窗口直接隐藏，不挡内容。
 * 层本身 pointer-events: none，只有玩偶本体可点 —— 空白区外的点击一律穿透。
 */

import { useEffect, useRef, useState } from "react";

import type { SkinPackCard, SkinPackMascot } from "../../shared/skin-pack";
import { loadSkinMascot, type SkinMascotPayload } from "../skin-packs-client";

/** 反应动画种类（每个动作对应一个 .nd-mascot--react-* CSS 类）。 */
type ReactKind =
  | "jump" | "spin" | "spinfast" | "wiggle" | "squish"
  | "dance" | "heart" | "nod" | "beckon" | "shake" | "floaty";

/** 一套点击反应：动作 + 动画时长（ms，用于清理状态）+ 粒子形状池。 */
interface Act {
  kind: ReactKind;
  dur: number;
  pt: Particle["shape"][];
}

const A = (kind: ReactKind, dur: number, pt: Act["pt"]): Act => ({ kind, dur, pt });
const HEART_STAR: Act["pt"] = ["heart", "star"];

/** 每只玩偶的专属动作（key = 文件名去扩展名），按角色人设定制。 */
const MASCOT_ACTS: Record<string, Act[]> = {
  // 经典泼彩裙 · 元气担当：全能六连
  "mascot-classic": [
    A("jump", 700, HEART_STAR), A("dance", 1250, HEART_STAR), A("spin", 900, ["star"]),
    A("heart", 1000, ["heart"]), A("wiggle", 750, HEART_STAR), A("squish", 700, ["star"]),
  ],
  // 招财转转 · 风车招财：招财手 / 风车快转 / 点头 / 金币粒子
  "mascot-caizhuan": [
    A("beckon", 1100, ["coin"]), A("spinfast", 800, ["coin", "star"]), A("nod", 800, ["coin"]),
    A("dance", 1250, ["coin", "heart"]), A("jump", 700, ["coin"]), A("squish", 700, ["star"]),
  ],
  // 蓝聆沙锤 · 音乐担当：摇沙锤 / 音符粒子
  "mascot-maraca": [
    A("shake", 900, ["note"]), A("dance", 1250, ["note", "heart"]), A("spin", 900, ["note"]),
    A("heart", 1000, ["heart"]), A("wiggle", 750, ["note", "star"]), A("jump", 700, ["note"]),
  ],
  // 白羽蒲蒲 · 治愈担当：飘飘（大幅漂浮）/ 慢节奏软动作 / 星星粒子
  "mascot-pupu": [
    A("floaty", 1600, ["star"]), A("spin", 900, ["star"]), A("nod", 800, ["heart"]),
    A("heart", 1000, ["heart"]), A("squish", 700, ["star"]), A("wiggle", 750, ["heart", "star"]),
  ],
  // ── 候选池（官网卡片批，2026-10）──
  // 火红蒲蒲 · 泡泡球元气担当
  "mascot-fire-pupu": [
    A("jump", 700, HEART_STAR), A("wiggle", 750, HEART_STAR), A("dance", 1250, HEART_STAR),
    A("spin", 900, ["star"]), A("heart", 1000, ["heart"]), A("squish", 700, ["star"]),
  ],
  // 绯红星星 · 星星杖魔法担当
  "mascot-crimson-star": [
    A("spinfast", 800, ["star"]), A("spin", 900, ["star"]), A("heart", 1000, ["star", "heart"]),
    A("nod", 800, ["star"]), A("jump", 700, ["star"]), A("wiggle", 750, ["star"]),
  ],
  // 绿茵转转 · 风车轻快担当
  "mascot-sprout-twirly": [
    A("spin", 900, ["star"]), A("dance", 1250, HEART_STAR), A("wiggle", 750, ["star"]),
    A("jump", 700, HEART_STAR), A("nod", 800, ["heart"]), A("squish", 700, ["star"]),
  ],
  // 蓝梦星星 · 梦境宁静担当
  "mascot-blue-dream-star": [
    A("floaty", 1600, ["star"]), A("spin", 900, ["star"]), A("nod", 800, ["star"]),
    A("heart", 1000, ["heart"]), A("wiggle", 750, ["star"]), A("squish", 700, ["star"]),
  ],
  // 橙光转转 · 暖光活力担当
  "mascot-orange-glow-twirly": [
    A("spinfast", 800, ["star"]), A("dance", 1250, HEART_STAR), A("jump", 700, ["star"]),
    A("nod", 800, ["heart"]), A("wiggle", 750, ["star"]), A("heart", 1000, ["heart"]),
  ],
  // 幻彩星星 · 彩斑裙人气担当
  "mascot-rainbow-star": [
    A("dance", 1250, HEART_STAR), A("spin", 900, ["star"]), A("jump", 700, HEART_STAR),
    A("heart", 1000, ["heart"]), A("wiggle", 750, ["star"]), A("floaty", 1600, ["star"]),
  ],
  // 招财转转 · 元宝招财担当
  "mascot-lucky-money-twirly": [
    A("beckon", 1100, ["coin"]), A("spinfast", 800, ["coin", "star"]), A("nod", 800, ["coin"]),
    A("dance", 1250, ["coin", "heart"]), A("jump", 700, ["coin"]), A("squish", 700, ["star"]),
  ],
  // 悠蓝星星 · 安静陪伴担当
  "mascot-serene-blue-star": [
    A("floaty", 1600, ["star"]), A("nod", 800, ["heart"]), A("heart", 1000, ["heart"]),
    A("spin", 900, ["star"]), A("squish", 700, ["star"]), A("wiggle", 750, ["star"]),
  ],
  // 胭红沙锤 · 节拍担当
  "mascot-rouge-maraca": [
    A("shake", 900, ["note"]), A("dance", 1250, ["note", "heart"]), A("spin", 900, ["note"]),
    A("heart", 1000, ["heart"]), A("wiggle", 750, ["note", "star"]), A("jump", 700, ["note"]),
  ],
  // 蜜桃沙锤 · 甜蜜旋律担当
  "mascot-peach-maraca": [
    A("shake", 900, ["note"]), A("dance", 1250, HEART_STAR), A("heart", 1000, ["heart"]),
    A("wiggle", 750, ["note"]), A("spin", 900, ["note", "star"]), A("nod", 800, ["heart"]),
  ],
  // 红魔转转 · 小恶魔捣蛋担当
  "mascot-red-devil-twirly": [
    A("spinfast", 800, ["star"]), A("dance", 1250, HEART_STAR), A("jump", 700, ["star"]),
    A("beckon", 1100, ["star"]), A("wiggle", 750, ["star"]), A("squish", 700, ["star"]),
  ],
  // 霓虹沙锤 · 派对闪耀担当
  "mascot-neon-maraca": [
    A("shake", 900, ["note"]), A("dance", 1250, HEART_STAR), A("spin", 900, ["note"]),
    A("heart", 1000, ["heart"]), A("floaty", 1600, ["note"]), A("wiggle", 750, ["note"]),
  ],
  // 备选角色
  "mascot-starwand": [
    A("spinfast", 800, ["star"]), A("heart", 1000, ["star", "heart"]), A("floaty", 1600, ["star"]),
    A("jump", 700, ["star"]), A("wiggle", 750, ["star"]), A("dance", 1250, ["star", "heart"]),
  ],
  "mascot-cloud-trio": [
    A("floaty", 1600, ["star", "heart"]), A("wiggle", 750, ["heart"]), A("jump", 700, HEART_STAR),
    A("spin", 900, ["star"]), A("nod", 800, ["heart"]), A("squish", 700, ["star"]),
  ],
  "mascot-fly-quad": [
    A("floaty", 1600, ["star"]), A("spin", 900, ["star"]), A("dance", 1250, HEART_STAR),
    A("heart", 1000, ["heart"]), A("jump", 700, ["star"]), A("wiggle", 750, ["heart"]),
  ],
};

/** 未知角色的通用兜底动作。 */
const FALLBACK_ACTS: Act[] = [
  A("jump", 700, HEART_STAR), A("spin", 900, ["star"]), A("wiggle", 750, HEART_STAR),
  A("squish", 700, ["star"]), A("heart", 1000, ["heart"]), A("dance", 1250, HEART_STAR),
];

/** 每只玩偶的专属台词（6 句，随机）。 */
const MASCOT_LINES: Record<string, string[]> = {
  "mascot-classic": ["YOYO~", "举高高！", "今天也要加油哦！", "比心 ❤", "摸摸头 ✧", "休息一下下？"],
  "mascot-caizhuan": ["招财进宝～", "风车转转转 ✧", "好运来咯！", "财运满满！", "转出好运气", "金币哗啦啦"],
  "mascot-maraca": ["沙锤摇起来 ♪", "音乐响咯 ♫", "一起来跳舞！", "节奏跟我走 ♪", "叮铃沙铃~", "派对时间！"],
  "mascot-pupu": ["蒲公英飞呀飞~", "软软的抱抱", "风儿轻轻吹 ✧", "陪你休息一下", "做个好梦～", "毛茸茸的温暖"],
  "mascot-fire-pupu": ["看我泡泡球！", "噗噗噗 ✧", "火红登场！", "一起玩嘛～", "举高高！", "今天也元气满满"],
  "mascot-crimson-star": ["星星给你 ★", "绯红色的梦", "转个圈吧 ✧", "点亮一下？", "许个愿吧", "闪亮亮 ✧"],
  "mascot-sprout-twirly": ["风车转转 ✧", "绿茵茵的一天", "转出好运来", "嫩芽冒出来啦", "清风拂面～", "转圈圈！"],
  "mascot-blue-dream-star": ["梦里有星星", "蓝色的温柔", "飘呀飘～", "晚安好梦 ✧", "星光落下来", "慢慢来就好"],
  "mascot-orange-glow-twirly": ["橙色的光 ✧", "转了转了！", "暖洋洋～", "夕阳好美", "把好运转过来", "发光发热！"],
  "mascot-rainbow-star": ["七彩的我 ✧", "看我转圈！", "每种颜色都好", "彩虹糖要吗", "闪一下 ★", "心情彩虹"],
  "mascot-lucky-money-twirly": ["招财进宝～", "风车转转转 ✧", "元宝到账！", "财运满满", "转出好运气", "金币哗啦啦"],
  "mascot-serene-blue-star": ["安静地陪着你", "悠蓝的夜 ✧", "深呼吸～", "慢慢来", "星星在看呢", "歇一会儿吧"],
  "mascot-rouge-maraca": ["沙锤摇起来 ♪", "胭红的心跳", "节奏跟我走 ♪", "叮铃沙铃～", "跳舞吗？", "音乐不停 ♫"],
  "mascot-peach-maraca": ["蜜桃味的心情", "摇起来 ♪", "甜甜的节奏", "沙锤叮咚～", "来跳一支舞", "蜜桃气泡 ✧"],
  "mascot-red-devil-twirly": ["红魔登场！", "恶作剧时间 ✧", "风车转起来！", "别怕，我不咬人", "红色的我最好看", "偷偷捣个蛋"],
  "mascot-neon-maraca": ["派对开始啦 ♪", "霓虹闪起来 ✧", "叮当叮当～", "一起摇沙锤 ♪", "闪闪发光！", "今天也是派对日"],
  "mascot-starwand": ["星星给你 ★", "魔法，变！", "愿望收集中 ✧", "闪亮登场！", "许愿要趁早哦", "★˖°"],
  "mascot-cloud-trio": ["三个好朋友", "云朵软绵绵~", "一起飘呀飘", "你一个我一个", "排队排好 ✧", "挤挤更暖和"],
  "mascot-fly-quad": ["起飞咯！", "编队飞行 ✧", "跟紧我呀", "天空好大呀~", "目的地：开心", "呼——"],
};
const FALLBACK_LINES = ["YOYO~", "举万物！", "歪头杀 ✧", "举高高！", "要加油哦！", "陪伴你哦"];

/** 一颗点击粒子。 */
interface Particle {
  id: number;
  shape: "heart" | "star" | "note" | "coin";
  dx: number;
  dur: number;
}

let particleSeq = 0;

/* ── 自由拖放位置：localStorage 按包+文件记忆，槽位类只管初始摆放 ── */

interface MascotPos {
  x: number;
  y: number;
}
const POS_KEY = "laji.mascotPos.v1";

function loadPosMap(): Record<string, MascotPos> {
  try {
    const raw = window.localStorage.getItem(POS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, MascotPos>) : {};
  } catch {
    return {};
  }
}

function savePos(packId: string, file: string, pos: MascotPos): void {
  try {
    const map = loadPosMap();
    map[`${packId}/${file}`] = pos;
    window.localStorage.setItem(POS_KEY, JSON.stringify(map));
  } catch {
    /* 存不了就算了：本次会话内仍可拖 */
  }
}

/** 把位置夹回视口内（窗口缩小后拖出去的玩偶拉回来）。 */
function clampPos(pos: MascotPos, w: number, h: number): MascotPos {
  return {
    x: Math.min(Math.max(0, pos.x), Math.max(0, window.innerWidth - w)),
    y: Math.min(Math.max(0, pos.y), Math.max(0, window.innerHeight - h)),
  };
}

/** 清掉某只的位置记忆：让它回到皮肤包定义的槽位（无槽位则回自动摆位）。 */
function clearPos(packId: string, file: string): void {
  try {
    const map = loadPosMap();
    delete map[`${packId}/${file}`];
    window.localStorage.setItem(POS_KEY, JSON.stringify(map));
  } catch {
    /* 清不了就下次再说 */
  }
}

/** 读回上次记住的位置；没记录过返回 null（继续用槽位 / 初始位置）。 */
function loadPos(packId: string, file: string): MascotPos | null {
  const hit = loadPosMap()[`${packId}/${file}`];
  if (!hit || typeof hit.x !== "number" || typeof hit.y !== "number") return null;
  return hit;
}

const PICKED_KEY = "laji.mascotPicked.v1";

/** 工作台上的一只公仔：文件名 + 可选落点（从候选面板拖出来时接住指针位置）。 */
interface PickedItem {
  file: string;
  x?: number;
  y?: number;
}

/** 已从候选池放进工作台的公仔（按包 id 分组）。旧格式是纯文件名数组，仍能读。 */
function loadPicked(packId: string): PickedItem[] {
  try {
    const raw = window.localStorage.getItem(PICKED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    if (!parsed || typeof parsed !== "object") return [];
    const list = (parsed as Record<string, unknown>)[packId];
    if (!Array.isArray(list)) return [];
    const out: PickedItem[] = [];
    const seen = new Set<string>();
    for (const v of list) {
      if (typeof v === "string") {
        if (seen.has(v)) continue;
        seen.add(v);
        out.push({ file: v });
        continue;
      }
      if (!v || typeof v !== "object") continue;
      const o = v as { file?: unknown; x?: unknown; y?: unknown };
      if (typeof o.file !== "string" || seen.has(o.file)) continue;
      seen.add(o.file);
      out.push(
        typeof o.x === "number" && typeof o.y === "number"
          ? { file: o.file, x: o.x, y: o.y }
          : { file: o.file },
      );
    }
    return out;
  } catch {
    return [];
  }
}

function savePicked(packId: string, items: PickedItem[]): void {
  try {
    const raw = window.localStorage.getItem(PICKED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    const map = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    map[packId] = items;
    window.localStorage.setItem(PICKED_KEY, JSON.stringify(map));
  } catch {
    /* 存不了就算了：本次会话内仍可摆 */
  }
}

const FAB_KEY = "laji.mascotFabPos.v1";

/** 工作条上那只公仔的位置（拖过才记，默认位写在 CSS 里）。 */
function loadFabPos(): MascotPos | null {
  try {
    const raw = window.localStorage.getItem(FAB_KEY);
    const p = raw ? (JSON.parse(raw) as unknown) : null;
    if (!p || typeof p !== "object") return null;
    const o = p as { x?: unknown; y?: unknown };
    if (typeof o.x !== "number" || typeof o.y !== "number") return null;
    return clampPos({ x: o.x, y: o.y }, 44, 44);
  } catch {
    return null;
  }
}

function saveFabPos(pos: MascotPos): void {
  try {
    window.localStorage.setItem(FAB_KEY, JSON.stringify(pos));
  } catch {
    /* 存不了就算了：本次会话内仍可拖 */
  }
}

/** 指针是否落在矩形里（拖回候选面板的判定）。 */
function insideRect(r: DOMRect | null | undefined, x: number, y: number): boolean {
  if (!r) return false;
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

/** 候选面板的当前矩形：公仔拖回它就回家。 */
function trayPanelRect(): DOMRect | null {
  return document.querySelector<HTMLElement>(".nd-mascot-tray__panel")?.getBoundingClientRect() ?? null;
}

/** 候选池里某一格的矩形：公仔从这里出去，回家也飞回这里。 */
function trayCellRect(file: string): DOMRect | null {
  return document.querySelector<HTMLElement>(`[data-mascot-cell="${window.CSS.escape(file)}"]`)?.getBoundingClientRect() ?? null;
}

/** 从候选池放上去的第一只没有槽位：给个右下角往外铺的初始位，之后照常拖。 */
function pickInitialPos(index: number): MascotPos {
  const cell = 96;
  const perRow = Math.max(1, Math.floor((window.innerHeight * 0.4) / cell));
  const col = Math.floor(index / perRow);
  const row = index % perRow;
  return clampPos(
    { x: window.innerWidth - 24 - (col + 1) * cell, y: window.innerHeight - 130 - (row + 1) * cell },
    cell,
    cell,
  );
}

/** 玩偶规格：槽位可缺（候选池里的没有摆位，靠拖动定位）。 */
type MascotSpec = { file: string; size?: number; slot?: SkinPackMascot["slot"] };

/** 单只玩偶：加载 svg、维持反应状态；可拖到任意位置（localStorage 记忆）。 */
function Mascot({
  pack,
  m,
  rev,
  initial,
  dropAt,
  pop,
  homeTick,
  onReturn,
}: {
  pack: SkinPackCard;
  m: MascotSpec;
  rev: number;
  initial?: MascotPos;
  /** 从候选面板拖出来的落点（优先于记忆位置）。 */
  dropAt?: MascotPos;
  /** 刚放上工作台：弹一下再落定。 */
  pop?: boolean;
  /** 父组件点「回家」：自增一次就全飞回去。 */
  homeTick?: number;
  /** 飞回格子结束，父组件才卸载它。 */
  onReturn?: () => void;
}) {
  const [payload, setPayload] = useState<SkinMascotPayload | null>(null);
  const [react, setReact] = useState<ReactKind | null>(null);
  const [bubble, setBubble] = useState<string | null>(null);
  const [particles, setParticles] = useState<Particle[]>([]);
  const timers = useRef<number[]>([]);
  /** 上一次触发的动作：避免连点重复同一个。 */
  const lastKind = useRef<ReactKind | null>(null);
  /** 拖动后的自由位置；null = 还在槽位上。 */
  const [pos, setPos] = useState<MascotPos | null>(() => {
    const size = m.size ?? 84;
    return dropAt ? clampPos(dropAt, size, size) : (loadPos(pack.id, m.file) ?? initial ?? null);
  });
  const [dragging, setDragging] = useState(false);
  /** 正在飞回候选格子：期间不响应指针，等 onReturn 卸载。 */
  const [goingHome, setGoingHome] = useState(false);
  const dragRef = useRef<{ px: number; py: number; ox: number; oy: number; moved: boolean } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const homeTimer = useRef(0);
  /** 漫游的下一脚定时器 / 手动摆完后的静默期。 */
  const walkTimer = useRef(0);
  const wanderPause = useRef(0);
  /** 长按摸头的判定：按住不动 800ms = 摸头，不是点击。 */
  const holdTimer = useRef(0);
  const held = useRef(false);
  const [walking, setWalking] = useState(false);
  const width = m.size ?? 84;

  useEffect(() => {
    let alive = true;
    void loadSkinMascot(pack.id, m.file, rev).then((p) => {
      if (alive) setPayload(p);
    });
    return () => {
      alive = false;
    };
  }, [pack.id, m.file, rev]);

  // 窗口缩放时把已拖出的玩偶夹回视口。
  useEffect(() => {
    if (!pos) return;
    const onResize = () => setPos((p) => (p ? clampPos(p, width, width) : p));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [pos, width]);

  const posRef = useRef(pos);
  posRef.current = pos;

  // 自主漫游：从候选池放到工作台的公仔会自己溜达。皮肤固定槽位不动，免得打乱版式。
  // 每次只走 80–240px，速度约 90px/s，是「溜达」不是「瞬移」。
  useEffect(() => {
    if (m.slot) return;
    let cancelled = false;
    const plan = () => {
      walkTimer.current = window.setTimeout(() => {
        if (cancelled) return;
        const from = posRef.current;
        if (document.hidden || dragRef.current || goingHome || !from || Date.now() < wanderPause.current) {
          plan();
          return;
        }
        const step = () => (80 + Math.random() * 160) * (Math.random() < 0.5 ? -1 : 1);
        const next = clampPos({ x: from.x + step(), y: from.y + step() * 0.5 }, width, width);
        const dur = Math.max(400, Math.round((Math.hypot(next.x - from.x, next.y - from.y) / 90) * 1000));
        rootRef.current?.style.setProperty("--nd-mascot-walk-ms", `${dur}ms`);
        setWalking(true);
        setPos(next);
        timers.current.push(window.setTimeout(() => setWalking(false), dur));
        plan();
      }, 4500 + Math.random() * 6500);
    };
    plan();
    return () => {
      cancelled = true;
      window.clearTimeout(walkTimer.current);
    };
  }, [m.slot, width, goingHome]);

  // 卸载时清掉所有反应定时器。
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of pending) window.clearTimeout(t);
      window.clearTimeout(homeTimer.current);
      window.clearTimeout(walkTimer.current);
      window.clearTimeout(holdTimer.current);
    };
  }, []);

  /** 点击反应（拖动结束时 moved=true 则不触发）。force 用于长按摸头这类指定动作。 */
  const trigger = (force?: ReactKind) => {
    for (const t of timers.current) window.clearTimeout(t);
    timers.current = [];
    // 每只玩偶专属动作池（文件名去扩展名查表），且不连续重复上一次动作。
    const key = m.file.replace(/\.[a-z0-9]+$/i, "");
    const acts = MASCOT_ACTS[key] ?? FALLBACK_ACTS;
    const pool = lastKind.current === null ? acts : acts.filter((a) => a.kind !== lastKind.current);
    const act = (pool.length > 0 ? pool : acts)[Math.floor(Math.random() * (pool.length > 0 ? pool.length : acts.length))]!;
    lastKind.current = act.kind;
    const lines = MASCOT_LINES[key] ?? FALLBACK_LINES;
    setReact(force ?? act.kind);
    setBubble(lines[Math.floor(Math.random() * lines.length)]!);
    const fresh: Particle[] = Array.from({ length: 5 }, () => ({
      id: particleSeq++,
      shape: act.pt[Math.floor(Math.random() * act.pt.length)]!,
      dx: Math.round(Math.random() * 56 - 28),
      dur: 0.7 + Math.random() * 0.5,
    }));
    setParticles(fresh);
    timers.current.push(
      window.setTimeout(() => setReact(null), act.dur),
      window.setTimeout(() => setBubble(null), 1600),
      window.setTimeout(() => setParticles([]), 1400),
    );
  };

  /** 回家：候选池放上去的飞回自己的格子，皮肤包固定位上的回到原位。 */
  const goHome = () => {
    if (goingHome) return;
    if (m.slot) {
      // 固定位公仔的「家」就是 skin.json 里那个槽位：清掉拖动记忆即回原位。
      clearPos(pack.id, m.file);
      setPos(null);
      return;
    }
    if (!onReturn) return;
    setGoingHome(true);
    window.clearTimeout(homeTimer.current);
    const cell = trayCellRect(m.file);
    // 兑底：240ms 后如果父组件没把它摘掉（picked 里已没这一只等），别让它永久透明+不可点。
    homeTimer.current = window.setTimeout(
      () => {
        onReturn();
        setGoingHome(false);
      },
      cell ? 240 : 0,
    );
    if (cell) {
      const target = { x: cell.left + cell.width / 2 - width / 2, y: cell.top + cell.height / 2 - width / 2 };
      // 先让 --home 的 transition 就位，下一帧再改坐标，飞行才看得见。
      window.requestAnimationFrame(() => setPos(target));
    }
  };

  // 父组件点「回家」：homeTick 自增一次，台上每只都飞回自己的格子。
  const homeSeen = useRef(homeTick ?? 0);
  useEffect(() => {
    if (homeTick === undefined || homeTick === homeSeen.current) return;
    homeSeen.current = homeTick;
    goHome();
  }, [homeTick]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const rect = rootRef.current?.getBoundingClientRect();
    // 槽位玩偶第一次拖动：以当前渲染位置为起点，转成自由位置。
    const ox = pos?.x ?? rect?.left ?? 0;
    const oy = pos?.y ?? rect?.top ?? 0;
    dragRef.current = { px: e.clientX, py: e.clientY, ox, oy, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
    // 长按 800ms 没动 = 摸头（爱心），与单击的随机反应区分开。
    held.current = false;
    window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => {
      const d = dragRef.current;
      if (!d || d.moved) return;
      held.current = true;
      trigger("heart");
    }, 800);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.px;
    const dy = e.clientY - d.py;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    if (!d.moved) {
      d.moved = true;
      window.clearTimeout(holdTimer.current);
      setDragging(true);
    }
    setPos(clampPos({ x: d.ox + dx, y: d.oy + dy }, width, width));
    // 拖到候选面板上方：面板亮成回收区，松手就回家。
    const panel = document.querySelector<HTMLElement>(".nd-mascot-tray__panel");
    if (panel) {
      panel.classList.toggle("is-dropzone", !!onReturn && insideRect(panel.getBoundingClientRect(), e.clientX, e.clientY));
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* capture 可能已释放 */
    }
    document.querySelector(".nd-mascot-tray__panel")?.classList.remove("is-dropzone");
    if (!d) return;
    if (!d.moved) {
      window.clearTimeout(holdTimer.current);
      if (!held.current) trigger();
      held.current = false;
      return;
    }
    // 拖回候选面板：松手就飞回家，不再记在这个位置。
    if (onReturn && insideRect(trayPanelRect(), e.clientX, e.clientY)) {
      goHome();
      return;
    }
    setPos((p) => {
      if (p) savePos(pack.id, m.file, p);
      return p;
    });
    // 手动摆定的位置先安静 12 秒，别一放下就走开。
    wanderPause.current = Date.now() + 12000;
  };

  const cls = [
    "nd-mascot",
    m.slot ? `nd-mascot--${m.slot}` : "",
    react ? `nd-mascot--react-${react}` : "",
    dragging ? "nd-mascot--drag" : "",
    pop ? "nd-mascot--pop" : "",
    goingHome ? "nd-mascot--home" : "",
    walking ? "nd-mascot--walk" : "",
  ].filter(Boolean).join(" ");
  return (
    <div
      ref={rootRef}
      className={cls}
      style={{
        width,
        ...(pos ? { left: pos.x, top: pos.y, right: "auto", bottom: "auto" } : null),
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      role="button"
      aria-label="吉祥物"
    >
      {bubble ? <div className="nd-mascot__bubble">{bubble}</div> : null}
      <div className="nd-mascot__art">
        {payload?.kind === "svg" ? <span className="nd-mascot__inline" dangerouslySetInnerHTML={{ __html: payload.text }} /> : null}
        {payload?.kind === "img" ? <img src={payload.url} alt="" draggable={false} /> : null}
      </div>
      {particles.map((p) => (
        <span
          key={p.id}
          className={`nd-mascot__pt nd-mascot__pt--${p.shape}`}
          style={{ ["--nd-mascot-pt-dx" as string]: `${p.dx}px`, animationDuration: `${p.dur}s` }}
        />
      ))}
    </div>
  );
}

/** 候选池里的一格：点一下放上去，也可以直接按住拖到工作台任意位置。 */
function TrayItem({
  pack,
  file,
  rev,
  on,
  size,
  lifting,
  onPick,
  onGrab,
  onDragEnd,
}: {
  pack: SkinPackCard;
  file: string;
  rev: number;
  on: boolean;
  size: number;
  lifting: boolean;
  onPick: () => void;
  onGrab: (url: string, x: number, y: number) => void;
  onDragEnd: (url: string, x: number, y: number) => void;
}) {
  const [payload, setPayload] = useState<SkinMascotPayload | null>(null);
  /** 按住后是否已拖出阈值；松手时据此决定「放上去」还是「拖出去」。 */
  const press = useRef<{ px: number; py: number; moved: boolean } | null>(null);
  /** 拖过之后的 click 要吞掉（否则拖完又触发一次点击放上）。 */
  const swallowClick = useRef(false);
  useEffect(() => {
    let alive = true;
    void loadSkinMascot(pack.id, file, rev).then((p) => {
      if (alive) setPayload(p);
    });
    return () => {
      alive = false;
    };
  }, [pack.id, file, rev]);
  const url = payload?.kind === "img" ? payload.url : "";

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    swallowClick.current = false;
    if (e.button !== 0 || !url) return;
    press.current = { px: e.clientX, py: e.clientY, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = press.current;
    if (!d) return;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.px) + Math.abs(e.clientY - d.py) < 4) return;
      d.moved = true;
    }
    onGrab(url, e.clientX, e.clientY);
  };

  const finish = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = press.current;
    press.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* capture 可能已释放 */
    }
    if (!d || !d.moved) return;
    swallowClick.current = true;
    onDragEnd(url, e.clientX, e.clientY);
  };

  return (
    <button
      type="button"
      data-mascot-cell={file}
      className={`nd-mascot-tray__item${on ? " is-on" : ""}${lifting ? " is-lifting" : ""}`}
      onClick={() => {
        if (swallowClick.current) {
          swallowClick.current = false;
          return;
        }
        onPick();
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={finish}
      title={on ? "从工作台收起" : "放到工作台（或直接拖到任意位置）"}
      aria-pressed={on}
      aria-label={`公仔 ${size}px`}
    >
      {payload?.kind === "img" ? <img src={payload.url} alt="" draggable={false} /> : null}
      {payload?.kind === "svg" ? (
        <span className="nd-mascot__inline" dangerouslySetInnerHTML={{ __html: payload.text }} />
      ) : null}
    </button>
  );
}

/** 工作条上那只公仔：点一下展开候选面板，拖走面板跟着走，双击回默认位。 */
function MascotTray({
  pack,
  rev,
  picked,
  onToggle,
  onDropAt,
  onReturnAll,
}: {
  pack: SkinPackCard;
  rev: number;
  picked: PickedItem[];
  onToggle: (file: string) => void;
  onDropAt: (file: string, x: number, y: number) => void;
  onReturnAll: () => void;
}) {
  const pool = pack.mascotPool ?? [];
  const [open, setOpen] = useState(false);
  const [fabPos, setFabPos] = useState<MascotPos | null>(() => loadFabPos());
  const [panelPos, setPanelPos] = useState<{ left: number; top: number } | null>(null);
  /** 从格子里拖出来的幽灵贴图（跟随指针）。 */
  const [ghost, setGhost] = useState<{ url: string; x: number; y: number; size: number } | null>(null);
  /** 正被拖出去的那一格。 */
  const [lifting, setLifting] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const trayRef = useRef<HTMLDivElement | null>(null);
  const fabDrag = useRef<{ px: number; py: number; ox: number; oy: number; moved: boolean } | null>(null);

  // 工作条上挂哪一只：优先套装里那只黄发蓝衣（拿星星）的默认图，否则池里第一只。
  const defaultFile = pool.find((p) => p.file === "mascot-blue-dream-star.png")?.file ?? pool[0]?.file;
  const [fabArt, setFabArt] = useState<SkinMascotPayload | null>(null);
  useEffect(() => {
    if (!defaultFile) return;
    let alive = true;
    void loadSkinMascot(pack.id, defaultFile, rev).then((p) => {
      if (alive) setFabArt(p);
    });
    return () => {
      alive = false;
    };
  }, [pack.id, defaultFile, rev]);

  /** 面板贴在公仔旁边；挡不下就翻到另一侧，并且不出视口。 */
  const placePanel = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const W = 304;
    const H = Math.min(window.innerHeight * 0.46, 340);
    let left = r.left - W - 12;
    if (left < 8) left = Math.min(r.left + r.width + 12, window.innerWidth - W - 8);
    const top = Math.min(Math.max(8, r.top + r.height / 2 - H / 2), Math.max(8, window.innerHeight - H - 8));
    setPanelPos({ left: Math.max(8, left), top });
  };
  useEffect(() => {
    if (open) placePanel();
  }, [open, fabPos]);
  useEffect(() => {
    if (!open) return;
    const onResize = () => placePanel();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      // 点托盘自己（FAB、面板）不算“点外面”。
      if (t && trayRef.current?.contains(t as Node)) return;
      // 桌面上的公仔也不能算：拖一只回面板里回收，要求面板在拖动全程都开着。
      if (t?.closest?.(".nd-mascot, .nd-mascot-tray__ghost")) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const onFabDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    fabDrag.current = { px: e.clientX, py: e.clientY, ox: r.left, oy: r.top, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onFabMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = fabDrag.current;
    if (!d) return;
    const dx = e.clientX - d.px;
    const dy = e.clientY - d.py;
    if (!d.moved) {
      if (Math.abs(dx) + Math.abs(dy) < 4) return;
      d.moved = true;
    }
    setFabPos(clampPos({ x: d.ox + dx, y: d.oy + dy }, 44, 44));
  };

  /** 松手：拖过就记位，没拖过就是单击展开/收起。 */
  const onFabUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = fabDrag.current;
    fabDrag.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* capture 可能已释放 */
    }
    if (!d) return;
    if (d.moved) {
      setFabPos((p) => {
        if (p) saveFabPos(p);
        return p;
      });
    } else {
      setOpen((o) => !o);
    }
  };

  /** 拖到一半被打断（切窗口 / Esc）：只落位，不当作点击。 */
  const onFabCancel = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = fabDrag.current;
    fabDrag.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* capture 可能已释放 */
    }
    if (d?.moved) setFabPos((p) => {
      if (p) saveFabPos(p);
      return p;
    });
  };

  /** 双击回默认位（工作条右下角）。 */
  const resetFab = () => {
    setFabPos(null);
    try {
      window.localStorage.removeItem(FAB_KEY);
    } catch {
      /* 清不了不影响本次归位 */
    }
  };

  if (pool.length === 0) return null;

  return (
    <div className="nd-mascot-tray" ref={trayRef}>
      {open ? (
        <div
          className="nd-mascot-tray__panel"
          role="dialog"
          aria-label="公仔"
          style={panelPos ? { left: panelPos.left, top: panelPos.top } : { visibility: "hidden" }}
        >
          <div className="nd-mascot-tray__head">
            <button type="button" className="nd-mascot-tray__home" onClick={onReturnAll} title="台上公仔全部回原位">
              回家
            </button>
          </div>
          <div className="nd-mascot-tray__grid">
            {pool.map((it) => (
              <TrayItem
                key={it.file}
                pack={pack}
                file={it.file}
                rev={rev}
                on={picked.some((p) => p.file === it.file)}
                size={it.size ?? 84}
                lifting={lifting === it.file}
                onPick={() => onToggle(it.file)}
                onGrab={(url, x, y) => {
                  setLifting(it.file);
                  setGhost({ url, x, y, size: it.size ?? 84 });
                }}
                onDragEnd={(url, x, y) => {
                  setGhost(null);
                  setLifting(null);
                  // 又放回面板里：当作没发生。
                  if (!insideRect(trayPanelRect(), x, y)) onDropAt(it.file, x, y);
                }}
              />
            ))}
          </div>
        </div>
      ) : null}
      {ghost ? (
        <div
          className="nd-mascot-tray__ghost"
          style={{
            left: ghost.x - ghost.size / 2,
            top: ghost.y - ghost.size / 2,
            width: ghost.size,
            height: ghost.size,
          }}
        >
          <img src={ghost.url} alt="" draggable={false} />
        </div>
      ) : null}
      <button
        ref={btnRef}
        type="button"
        className={`nd-mascot-tray__btn${open ? " is-open" : ""}`}
        style={fabPos ? { position: "fixed", left: fabPos.x, top: fabPos.y, right: "auto", bottom: "auto" } : undefined}
        onPointerDown={onFabDown}
        onPointerMove={onFabMove}
        onPointerUp={onFabUp}
        onPointerCancel={onFabCancel}
        onDoubleClick={resetFab}
        onDragStart={(e) => e.preventDefault()}
        aria-expanded={open}
        aria-label="公仔（点开候选，可拖，双击归位）"
      >
        {fabArt?.kind === "img" ? <img src={fabArt.url} alt="" draggable={false} /> : null}
        {fabArt?.kind === "svg" ? (
          <span className="nd-mascot__inline" dangerouslySetInnerHTML={{ __html: fabArt.text }} />
        ) : null}
      </button>
    </div>
  );
}

/** 吉祥物层：槽位玩偶 + 用户从候选池放上去的（位置均按包 + 文件名记忆）。 */
export function SkinMascotsLayer({ pack, rev }: { pack: SkinPackCard | undefined; rev: number }) {
  const packId = pack?.id;
  const [picked, setPicked] = useState<PickedItem[]>(() => (packId ? loadPicked(packId) : []));
  /** 点「回家」时自增；台上每只据此刻飞到各自的格子。 */
  const [homeTick, setHomeTick] = useState(0);
  /** 刚放上工作台的那只（播一次入场弹跳）。 */
  const [fresh, setFresh] = useState<string | null>(null);
  useEffect(() => {
    setPicked(packId ? loadPicked(packId) : []);
  }, [packId]);
  useEffect(() => {
    if (!fresh) return;
    const t = window.setTimeout(() => setFresh(null), 320);
    return () => window.clearTimeout(t);
  }, [fresh]);
  if (!pack) return null;

  const pool = pack.mascotPool ?? [];
  const placed = picked.filter((it) => pool.some((p) => p.file === it.file));
  if (pack.mascots.length === 0 && pool.length === 0) return null;

  const sizeOf = (file: string) => pool.find((p) => p.file === file)?.size;

  /** 写操作一律走 updater：飞回是 8 只并发完成的，用渲染闭包的 picked 快照会互相覆盖。 */
  const commit = (update: (prev: PickedItem[]) => PickedItem[]) => {
    setPicked((prev) => {
      const next = update(prev);
      if (next === prev) return prev;
      if (pack.id) savePicked(pack.id, next);
      return next;
    });
  };

  /** 点一下某一格：已在台上就收起，不在就用记忆位置/自动摆位放上去。 */
  const toggle = (file: string) => {
    commit((prev) =>
      prev.some((p) => p.file === file) ? prev.filter((p) => p.file !== file) : [...prev, { file }],
    );
  };

  /** 从面板拖出来：公仔就落在松手处（夹在视口内）。 */
  const dropAt = (file: string, cx: number, cy: number) => {
    const size = sizeOf(file) ?? 84;
    const at = clampPos({ x: cx - size / 2, y: cy - size / 2 }, size, size);
    commit((prev) => (prev.some((p) => p.file === file) ? prev : [...prev, { file, x: at.x, y: at.y }]));
    setFresh(file);
  };

  const returnOne = (file: string) => {
    commit((prev) => (prev.some((p) => p.file === file) ? prev.filter((p) => p.file !== file) : prev));
  };

  return (
    <>
      <div className="nd-mascot-layer" aria-hidden={false}>
        {pack.mascots.map((m) => (
          <Mascot key={m.slot} pack={pack} m={m} rev={rev} homeTick={homeTick} />
        ))}
        {placed.map((it, i) => (
          <Mascot
            key={`pick:${it.file}`}
            pack={pack}
            m={{ file: it.file, size: sizeOf(it.file) }}
            rev={rev}
            initial={pickInitialPos(i)}
            dropAt={it.x !== undefined && it.y !== undefined ? { x: it.x, y: it.y } : undefined}
            pop={fresh === it.file}
            homeTick={homeTick}
            onReturn={() => returnOne(it.file)}
          />
        ))}
      </div>
      <MascotTray
        pack={pack}
        rev={rev}
        picked={placed}
        onToggle={toggle}
        onDropAt={dropAt}
        onReturnAll={() => setHomeTick((t) => t + 1)}
      />
    </>
  );
}
