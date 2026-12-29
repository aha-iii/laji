/**
 * 宠物层：用户自己的宠物。
 *
 * ── 与公仔（SkinMascots）的区别 ───────────────────────────────────────
 * 公仔 = 皮肤包的装饰件，跟皮肤走，进 `skins/<id>/skin.json`，无状态。
 * 宠物 = 用户的东西，跟用户走，形象来自 `pet-art.ts`（内置）或用户的素材，
 *        有行为与提醒，不读皮肤包目录，也不出现在公仔候选池里。
 * 两层各自独立挂载，互不引用。
 */

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { PET_ART_IDS, PET_CHATTER, PET_IDLE_ACTS, petActionSet, petArtSvg, petAtlas, type PetActionName } from "./pet-art";
import { drawWhale, loadWhale } from "./pet-whale";
import { PET_ART_EVENT, PET_ART_KEY, readPetArt } from "./pet-art-pref";
import {
  acknowledgeReminder,
  createReminderClock,
  dueReminder,
  markShown,
  reminderHoldMs,
  reminderText,
  tickClock,
  type PetReminderKind,
} from "./pet-reminders";

const PET_W = 96;
const PET_H = 106;
/** 图集单格显示尺寸：192×208 按 0.375 缩放。 */
const ATLAS_W = 72;
const ATLAS_H = 78;
const ATLAS_MS = 110;
/* 全动作库的源格 144×128，按 0.6 显示成 86×77，与 72×78 的旧图集形象基本等高。 */
const ACT_SHOW = 0.6;
/* 大肥鱼「原版」形象：canvas 逐帧绘制，与 DOM 图集两条路径互斥。 */
const WHALE_ART = "whale";
/* 图集元素上一次写入的格子，避免每帧重写同一个 transform。 */
const atlasCell = new WeakMap<HTMLElement, string>();

/* 最近一次鼠标位置。模块级即可：主窗和桌宠窗各是独立渲染上下文，互不干扰。 */
const pointerPos = { x: 0, y: 0, t: 0 };
const BOTTOM_GAP = 12;
const STORE_KEY = "laji.petLayer.v1";
const HEARTBEAT_MS = 15_000;

/** style 里带 CSS 自定义属性时需要放宽类型。 */
type CSSPropertiesWithVars = CSSProperties & Record<`--${string}`, string>;

interface PetInst {
  idleSince: number;
  key: string;
  artId: string;
  x: number;
  y: number;
  mode: "idle" | "walk";
  /** 前进方向，图集按这个选向左/向右跑的帧行。 */
  facing: 1 | -1;
  tx: number;
  ty: number;
  nextWalkAt: number;
  /** 一次性动作，播完由漫游循环清空。 */
  act: PetAct | null;
  /** 起步时刻，用来做起步加速。 */
  walkT0: number;
  /** 当前动作（仅全动作库形象），普通图集由行号决定。 */
  action: PetActionName;
  /** 当前动作的起始时刻，performance.now 域，与 rAF 时间戳同源。 */
  actionT0: number;
  /** 已写进 DOM 的帧号，用来跳过重复写。 */
  actionFrame: number;
  /** 待机时下一次自发小动作的时刻。 */
  nextIdleActAt: number;
  /** 松手后的下落速度 px/s。 */
  vy: number;
  /** 正在下落：拖到半空松手、或站着的窗口被关掉。 */
  falling: boolean;
  /** 落地挤压动画的结束时刻。 */
  landUntil: number;
  /** 滚轮缩放倍数，仅改视觉尺寸。 */
  scale: number;
  /** 已写进 DOM 的类名状态位，避免每帧无差别 toggle。 */
  flagsShown: number;
  /** 已写进 DOM 的缩放倍数。 */
  scaleShown: number;
  /** 已写进 DOM 的动作 + 朝向签名。 */
  artSig: string;
}

/** 点一下或收到提醒时的一次性动作，键名直接对应动作表。 */
interface PetAct {
  kind: PetActionName;
  until: number;
}

/** 图集形象走背景图，内联 SVG 形象走注入；两条路径互斥。 */
function PetArtView({ artId, uid }: { artId: string; uid: string }) {
  if (artId === WHALE_ART) {
    return (
      <div className="nd-pet__art nd-pet__art--whale" data-atlas={artId}>
        <canvas data-whale-canvas style={{ width: PET_W, height: PET_H }} />
      </div>
    );
  }
  const acts = petActionSet(artId);
  if (acts) {
    /* 一个动作一张图，全部挂上来叠放：只改 data-active 切换可见性，
       不在切换时换 src —— 大图换源会白一帧，用户会看到闪烁。 */
    return (
      <div className="nd-pet__art nd-pet__art--atlas nd-pet__art--acts" data-atlas={artId}>
        {acts.order.map((name) => {
          const sheet = acts.sheets[name];
          if (!sheet) return null;
          return (
            <img
              key={name}
              data-act-sheet={name}
              src={sheet.src}
              alt=""
              style={{
                width: sheet.cols * sheet.cellW * ACT_SHOW,
                height: Math.ceil(sheet.frames / sheet.cols) * sheet.cellH * ACT_SHOW,
              }}
            />
          );
        })}
      </div>
    );
  }
  const atlas = petAtlas(artId);
  if (atlas) {
    return (
      <div className="nd-pet__art nd-pet__art--atlas" data-atlas={artId}>
        <img
          data-atlas-sheet
          src={atlas.src}
          alt=""
          style={{ width: atlas.cols * ATLAS_W, height: atlas.frames.length * ATLAS_H }}
        />
      </div>
    );
  }
  return <div className="nd-pet__art" dangerouslySetInnerHTML={{ __html: petArtSvg(artId, uid) ?? "" }} />;
}

function groundY(): number {
  return Math.max(0, window.innerHeight - PET_H - BOTTOM_GAP);
}

/** 切动作：同时重置帧计时，同一个动作重复调用不重置。 */
function setAction(it: PetInst, name: PetActionName, now: number): void {
  if (it.action === name) return;
  it.action = name;
  it.actionT0 = now;
  it.actionFrame = -1;
}

/** 起一个一次性动作。类名由 paint 写、动画由 CSS 播、到期由漫游循环清。 */
function playAct(it: PetInst, kind: PetActionName, dur: number): void {
  const now = performance.now();
  it.act = { kind, until: now + dur };
  it.action = kind;
  it.actionT0 = now;
  it.actionFrame = -1;
}

/** 该播哪个动作：一次性动作 > 下落 > 走路 > 自发小动作 > 待机。 */
function resolveAction(it: PetInst, now: number): void {
  if (!petActionSet(it.artId) && it.artId !== WHALE_ART) return;
  if (it.act) {
    setAction(it, it.act.kind, now);
    return;
  }
  if (it.falling) {
    setAction(it, "jump", now);
    return;
  }
  if (it.mode === "walk") {
    setAction(it, "walk", now);
    return;
  }
  /* 连续 3 分钟没被碰过，蜷起来睡，直到下一次交互。自己漫游不算活动。 */
  if (now - it.idleSince > 180_000) {
    setAction(it, "sleep", now);
    return;
  }
  if (now > it.nextIdleActAt) {
    const pick = PET_IDLE_ACTS[Math.floor(Math.random() * PET_IDLE_ACTS.length)]!;
    const dur = 1500 + Math.random() * 1500;
    playAct(it, pick, dur);
    it.nextIdleActAt = now + dur + 4500 + Math.random() * 9000;
    return;
  }
  setAction(it, "idle", now);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function mkPet(key: string, artId: string, x: number, y: number): PetInst {
  return {
    key,
    artId,
    x,
    y,
    mode: "idle",
    facing: 1,
    tx: x,
    ty: y,
    nextWalkAt: Date.now() + 3000 + Math.random() * 5000,
    act: null,
    walkT0: 0,
    action: "idle",
    actionT0: performance.now(),
    actionFrame: -1,
    nextIdleActAt: performance.now() + 5000 + Math.random() * 8000,
    vy: 0,
    falling: false,
    landUntil: 0,
    scale: 1,
    idleSince: performance.now(),
    flagsShown: -1,
    scaleShown: -1,
    artSig: "",
  };
}

function defaultPets(): PetInst[] {
  const art = readPetArt() ?? PET_ART_IDS[0] ?? "fatfish";
  /* 只养一只。旧默认池是「哭娃 + 牛角包」一对，换图集形象后两只并排会互相遮挡，
     提醒也会重复说两遍。 */
  return [mkPet("p1", art, Math.max(0, Math.round((window.innerWidth - PET_W) / 2)), groundY())];
}

function loadPets(): PetInst[] | null {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const out: PetInst[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const it = item as Partial<PetInst>;
      if (typeof it.artId !== "string" || !PET_ART_IDS.includes(it.artId)) continue;
      const key = typeof it.key === "string" ? it.key : `p${out.length + 1}`;
      const x = typeof it.x === "number" ? it.x : 28;
      const y = typeof it.y === "number" ? it.y : groundY();
      out.push(mkPet(key, it.artId, x, y));
    }
    /* 旧版默认池是「哭娃 + 牛角包」；升级到图集形象后整体换成新默认。 */
    if (out.every((p) => p.artId === "cry" || p.artId === "croissant")) return null;
    /* 只养一只：旧存档里可能存了多只（早期默认池两只），按第一只迁移。 */
    if (out.length > 1) out.length = 1;
    /* 设置页选定的形象对所有实例生效，优先于各实例自己存的值。 */
    const forced = readPetArt();
    if (forced) for (const p of out) p.artId = forced;
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function savePets(pets: PetInst[]): void {
  try {
    window.localStorage.setItem(
      STORE_KEY,
      JSON.stringify(pets.map((p) => ({ key: p.key, artId: p.artId, x: Math.round(p.x), y: Math.round(p.y) }))),
    );
  } catch {
    /* 存储满了就只活在这次会话里 */
  }
}

export function PetLayer({ enabled }: { enabled: boolean }) {
  const [pets, setPets] = useState<PetInst[]>(() => loadPets() ?? defaultPets());
  const [bubble, setBubble] = useState<{ key: string; text: string; kind?: PetReminderKind } | null>(null);
  const els = useRef(new Map<string, HTMLDivElement>());
  const drag = useRef<{ key: string; ox: number; oy: number; sx: number; sy: number; moved: boolean } | null>(null);
  const clock = useRef(createReminderClock());
  const petsRef = useRef(pets);
  petsRef.current = pets;

  /* 设置页切换形象：本窗收 CustomEvent，另一个窗口靠同源 storage 事件跟上。 */
  useEffect(() => {
    const apply = (id: string | null) => {
      if (!id) return;
      setPets((prev) =>
        prev.every((p) => p.artId === id)
          ? prev
          : prev.map((p) => ({ ...p, artId: id, artSig: "" })),
      );
    };
    const onLocal = (e: Event) => apply((e as CustomEvent<string>).detail ?? readPetArt());
    const onStorage = (e: StorageEvent) => {
      if (e.key === PET_ART_KEY) apply(readPetArt());
    };
    window.addEventListener(PET_ART_EVENT, onLocal);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(PET_ART_EVENT, onLocal);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const paint = (it: PetInst) => {
    const el = els.current.get(it.key);
    if (!el) return;
    el.style.setProperty("--px", `${Math.round(it.x)}px`);
    el.style.setProperty("--py", `${Math.round(it.y)}px`);
    /* 其余样式只在真的变了才写。每帧无条件写 class 与 visibility 会让样式失效，
       9 张图叠放的合成层跟着重建，60fps 下就是抽搐。 */
    const flags =
      (it.mode === "walk" ? 1 : 0) |
      (it.act?.kind === "wave" ? 2 : 0) |
      (it.act?.kind === "jump" ? 4 : 0) |
      (it.landUntil > performance.now() ? 8 : 0) |
      (it.action === "sleep" ? 16 : 0);
    if (flags !== it.flagsShown) {
      it.flagsShown = flags;
      el.classList.toggle("is-walk", (flags & 1) !== 0);
      el.classList.toggle("is-happy", (flags & 2) !== 0);
      el.classList.toggle("is-jump", (flags & 4) !== 0);
      el.classList.toggle("is-land", (flags & 8) !== 0);
      el.classList.toggle("is-sleep", (flags & 16) !== 0);
    }
    if (it.scale !== it.scaleShown) {
      it.scaleShown = it.scale;
      el.style.setProperty("--pet-scale", String(it.scale));
    }
    if (!petActionSet(it.artId) && it.artId !== WHALE_ART) return;
    /* 走和转身的帧原画朝右，向左时整体镜像；用独立 scale 属性，不碰平移。 */
    const flip = it.facing < 0 && (it.action === "walk" || it.action === "turn");
    const sig = `${it.action}|${flip ? 1 : 0}`;
    if (sig === it.artSig) return;
    it.artSig = sig;
    for (const img of el.querySelectorAll<HTMLImageElement>("[data-act-sheet]")) {
      const on = img.dataset.actSheet === it.action;
      if (!on) {
        if (img.hasAttribute("data-active")) img.removeAttribute("data-active");
        continue;
      }
      if (!img.hasAttribute("data-active")) img.setAttribute("data-active", "");
      img.style.setProperty("scale", flip ? "-1 1" : "1 1");
    }
  };

  /* 首帧摆位：DOM 挂上之后才知道真实视口。 */
  useEffect(() => {
    for (const it of pets) {
      it.x = clamp(it.x, 0, Math.max(0, window.innerWidth - PET_W));
      it.y = clamp(it.y, 0, groundY());
      paint(it);
    }
  }, [pets]);

  /* 记录鼠标位置：凑过来、转身都靠它。 */
  useEffect(() => {
    if (!enabled) return;
    const onMove = (e: MouseEvent) => {
      pointerPos.x = e.clientX;
      pointerPos.y = e.clientY;
      pointerPos.t = performance.now();
    };
    window.addEventListener("mousemove", onMove, { passive: true });
    return () => window.removeEventListener("mousemove", onMove);
  }, [enabled]);

  /* 漫游循环：位置写在 DOM 上，不走 React 渲染。 */
  useEffect(() => {
    if (!enabled) return;
    let raf = 0;
    let last = 0;
    let alive = true;
    const step = (now: number) => {
      if (!alive) return;
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
      last = now;
      const tNow = Date.now();
      for (const it of petsRef.current) {
        if (it.act && now > it.act.until) it.act = null;
        if (drag.current?.key === it.key) {
          paint(it);
          continue;
        }
        /* 半空松手后自由落体：重力累积，触地按速度衰减反弹，小速度直接停。 */
        if (it.falling) {
          it.vy += 2400 * dt;
          it.y += it.vy * dt;
          const gy = groundY();
          if (it.y >= gy) {
            it.y = gy;
            if (Math.abs(it.vy) > 300) {
              it.vy = -it.vy * 0.42;
              it.landUntil = now + 280;
            } else {
              it.vy = 0;
              it.falling = false;
              it.nextWalkAt = tNow + 3000;
            }
          }
          resolveAction(it, now);
          paint(it);
          continue;
        }
        if (it.mode === "walk") {
          const dx = it.tx - it.x;
          const dy = it.ty - it.y;
          const dist = Math.hypot(dx, dy);
          /* 起步 240ms 内从 0.42 倍速爬满，避免站立到全速的硬切。 */
          const ramp = Math.min(1, 0.42 + (tNow - it.walkT0) / 240);
          const stepPx = 62 * ramp * dt;
          if (dist <= stepPx + 0.5) {
            it.x = it.tx;
            it.y = it.ty;
            it.mode = "idle";
            it.nextWalkAt = tNow + 4000 + Math.random() * 7000;
            /* 溜达到位偶尔蹦一下，让停顿不像死机。 */
            if (Math.random() < 0.3) playAct(it, "jump", 620);
          } else {
            if (Math.abs(dx) > 0.5) {
              const want = dx > 0 ? 1 : -1;
              /* 转向先播 8 帧转身，避免镜像硬切。 */
              if (want !== it.facing) {
                it.facing = want;
                playAct(it, "turn", 400);
              }
            }
            it.x += (dx / dist) * stepPx;
            it.y += (dy / dist) * stepPx;
          }
        } else if (it.action !== "sleep" && tNow > it.nextWalkAt) {
          const maxX = Math.max(0, window.innerWidth - PET_W);
          const pt = pointerPos;
          /* 鼠标刚动过且离得远，有一半概率凑过去，另一半照旧随机逛。 */
          const near = now - pt.t < 2200 && Math.abs(pt.x - PET_W / 2 - it.x) > 90;
          if (near && Math.random() < 0.5) {
            it.tx = clamp(pt.x - PET_W / 2, 0, maxX);
          } else {
            it.tx = 24 + Math.random() * Math.max(1, maxX - 48);
          }
          it.ty = groundY();
          it.mode = "walk";
          it.walkT0 = tNow;
        }
        resolveAction(it, now);
        paint(it);
      }
      raf = window.requestAnimationFrame(step);
    };
    raf = window.requestAnimationFrame(step);
    return () => {
      alive = false;
      window.cancelAnimationFrame(raf);
      savePets(petsRef.current);
    };
  }, [enabled]);

  /* 帧推进：动作库按各自帧表走，普通图集沿用全局 tick。只写 DOM，不进 React 渲染。 */
  const atlasTick = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    let raf = 0;
    void loadWhale();
    let last = 0;
    let legacy = 0;
    const advance = (now: number) => {
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
      last = now;
      legacy += dt * 1000;
      if (legacy >= ATLAS_MS) {
        legacy = 0;
        atlasTick.current += 1;
      }
      for (const it of petsRef.current) {
        const el = els.current.get(it.key);
        if (!el) continue;
        if (it.artId === WHALE_ART) {
          const canvas = el.querySelector<HTMLCanvasElement>("[data-whale-canvas]");
          const ctx = canvas?.getContext("2d");
          if (ctx) {
            drawWhale(
              ctx,
              { width: PET_W, height: PET_H, dpr: window.devicePixelRatio || 1 },
              it.action,
              now - it.actionT0,
              it.facing,
            );
          }
          continue;
        }
        const acts = petActionSet(it.artId);
        if (!acts) {
          const sheet = el.querySelector<HTMLImageElement>("[data-atlas-sheet]");
          const spec = petAtlas(it.artId);
          if (!sheet || !spec) continue;
          /* 开心行带原画的星星特效；没有这行的形象回落到站立行。 */
          const happyRow = it.act?.kind === "wave" ? spec.rowHappy : undefined;
          const row =
            happyRow ?? (it.mode === "walk" ? (it.facing < 0 ? spec.rowLeft : spec.rowRight) : spec.rowIdle);
          const count = spec.frames[row] ?? spec.cols;
          const frame = atlasTick.current % count;
          /* 只在格子真的变了才写：每帧重写 transform 会让整张图集一直重绘。 */
          const cell = `${row}:${frame}`;
          if (atlasCell.get(sheet) !== cell) {
            atlasCell.set(sheet, cell);
            sheet.style.transform = `translate3d(${-frame * ATLAS_W}px, ${-row * ATLAS_H}px, 0)`;
          }
          continue;
        }
        const sheet = acts.sheets[it.action] ?? acts.sheets.idle;
        if (!sheet) continue;
        const raw = Math.floor((now - it.actionT0) / sheet.ms);
        /* 取非负模：playAct 记的 performance.now() 可能比本帧时间戳晚几十 μs。 */
        const n = sheet.frames;
        let frame: number;
        if (sheet.pingpong && n > 2) {
          /* 往返：0→n-1→2→0，接缝处不回到首帧。 */
          const span = n * 2 - 2;
          const p = ((raw % span) + span) % span;
          frame = p < n ? p : span - p;
        } else {
          frame = ((raw % n) + n) % n;
        }
        if (frame === it.actionFrame) continue;
        it.actionFrame = frame;
        const img = el.querySelector<HTMLImageElement>(`[data-act-sheet="${it.action}"]`);
        if (!img) continue;
        const col = frame % sheet.cols;
        const row = Math.floor(frame / sheet.cols);
        img.style.transform = `translate3d(${-col * sheet.cellW * ACT_SHOW}px, ${-row * sheet.cellH * ACT_SHOW}px, 0)`;
      }
      raf = window.requestAnimationFrame(advance);
    };
    raf = window.requestAnimationFrame(advance);
    return () => window.cancelAnimationFrame(raf);
  }, [enabled]);

  /* 提醒心跳：到点让随机一只开口。窗口不可见时活跃时长不累计。 */
  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => {
      const visible = document.visibilityState === "visible";
      clock.current = tickClock(clock.current, HEARTBEAT_MS, visible);
      if (!visible) return;
      const kind = dueReminder(clock.current);
      if (!kind) return;
      const list = petsRef.current;
      if (list.length === 0) return;
      clock.current = markShown(clock.current);
      const target = list[Math.floor(Math.random() * list.length)]!;
      setBubble({ key: target.key, text: reminderText(kind, Math.floor(Date.now() / 60_000)), kind });
      playAct(target, "wave", 1600);
    }, HEARTBEAT_MS);
    return () => window.clearInterval(id);
  }, [enabled]);

  /* 气泡自动收起；提醒类的收起才算「已读」，重置节奏。 */
  useEffect(() => {
    if (!bubble) return;
    const hold = bubble.kind ? reminderHoldMs(bubble.kind) : 3600;
    const t = window.setTimeout(() => {
      setBubble(null);
      if (bubble.kind) clock.current = acknowledgeReminder(clock.current, bubble.kind);
    }, hold);
    return () => window.clearTimeout(t);
  }, [bubble]);

  const chatter = (it: PetInst) => {
    const lines = PET_CHATTER[it.artId] ?? ["……"];
    setBubble({ key: it.key, text: lines[Math.floor(Math.random() * lines.length)]! });
    playAct(it, "wave", 900);
    paint(it);
  };

  const onDown = (e: ReactPointerEvent<HTMLDivElement>, it: PetInst) => {
    e.preventDefault();
    drag.current = { key: it.key, ox: it.x, oy: it.y, sx: e.clientX, sy: e.clientY, moved: false };
    it.mode = "idle";
    els.current.get(it.key)?.classList.add("is-drag");
    const move = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d || d.key !== it.key) return;
      if (Math.abs(ev.clientX - d.sx) > 4 || Math.abs(ev.clientY - d.sy) > 4) d.moved = true;
      it.x = clamp(d.ox + ev.clientX - d.sx, 0, Math.max(0, window.innerWidth - PET_W));
      it.y = clamp(d.oy + ev.clientY - d.sy, 0, groundY());
      paint(it);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const d = drag.current;
      drag.current = null;
      els.current.get(it.key)?.classList.remove("is-drag");
      it.idleSince = performance.now();
      if (d && !d.moved) chatter(it);
      else if (it.y < groundY() - 1) {
        /* 拎到半空松手：交给重力，落地反弹。 */
        it.falling = true;
        it.vy = 0;
        it.mode = "idle";
      }
      it.nextWalkAt = Date.now() + 5000;
      savePets(petsRef.current);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  if (!enabled) return null;

  return (
    <div className="nd-pet-layer">
      {pets.map((it) => (
        <div
          key={it.key}
          ref={(el) => {
            if (el) els.current.set(it.key, el);
            else els.current.delete(it.key);
          }}
          className="nd-pet"
          style={{ "--px": `${Math.round(it.x)}px`, "--py": `${Math.round(it.y)}px` } as CSSPropertiesWithVars}
          onPointerDown={(e) => onDown(e, it)}
          onDoubleClick={() => {
            it.idleSince = performance.now();
            playAct(it, "jump", 900);
            paint(it);
          }}
          onWheel={(e) => {
            it.idleSince = performance.now();
            const next = clamp(it.scale * (e.deltaY > 0 ? 0.92 : 1.08), 0.6, 1.8);
            if (next === it.scale) return;
            it.scale = next;
            paint(it);
          }}
        >
          <PetArtView artId={it.artId} uid={it.key} />
          {bubble && bubble.key === it.key ? (
            <button
              type="button"
              className="nd-pet__bubble"
              onClick={() => {
                setBubble(null);
                if (bubble.kind) clock.current = acknowledgeReminder(clock.current, bubble.kind);
              }}
            >
              {bubble.text}
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
