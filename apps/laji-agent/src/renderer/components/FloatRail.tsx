// 可撕离的右缘活动栏外框 —— 两套皮肤共用一套交互、只换类名前缀与配色：
//   docked —— 吸附右缘（文档流内，与 .nd-panel-strip 同位），顶部 grip 拖走即撕离；
//   float 展开 —— 悬浮整条轨（portal + fixed），grip 可拖、✕ 收成胶囊、双击吸回右缘；
//   pill —— 收起态把手：终端皮肤是 `··· TOOLS` 胶囊；默认皮肤与左侧插件胶囊同一套观感——
//           露出前 3 个工具的圆形彩色 logo（点击在原地展开、拖动带磁吸、双击吸回右缘）。
//
// 皮肤差异只剩两处：类名前缀（tty-float-rail / nd-float-rail）与胶囊文案语言，
// 交互（含 ✕ = 收成胶囊）两套皮肤完全一致。
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { hueOf } from "./PluginBar";
import { STRIP_ITEMS } from "./PanelStrip";
import type { StripItem } from "./PanelStrip";
import type { RailStore } from "./rail-store";

export interface FloatRailProps {
  /** 类名前缀来源：tty = 终端皮肤，nd = 默认皮肤。 */
  variant: "tty" | "nd";
  store: RailStore;
  /** 是否渲染（终端皮肤由 :rail 控制，默认皮肤由 settings.showActivityStrip 控制）。 */
  visible: boolean;
  /** 隐藏后是否留一枚胶囊当唤回入口（默认皮肤 true / 终端皮肤 false）。 */
  pillWhenHidden?: boolean;
  /** 隐藏态胶囊被点击时，先解掉「隐藏」（默认皮肤写回 settings）。 */
  onRestore?(): void;
  /** 收起态弧上的工具球点击：直接把对应工具窗口开出来（不传则退化成「展开整条轨」）。 */
  onTool?(item: StripItem): void;
  /** 轨道本体（通常是 <PanelStrip />）。 */
  children: ReactNode;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

/** 磁吸：松手时贴向距离最近的一条边（只吸一个轴，另一轴保持）。 */
function snapToEdge(x: number, y: number, w: number, h: number, inset = 2): { x: number; y: number } {
  const dl = x;
  const dr = window.innerWidth - w - x;
  const dt = y;
  const db = window.innerHeight - h - y;
  const m = Math.min(dl, dr, dt, db);
  if (m === dl) return { x: inset, y };
  if (m === dr) return { x: window.innerWidth - w - inset, y };
  if (m === dt) return { x, y: inset };
  return { x, y: window.innerHeight - h - inset };
}

export function FloatRail({
  variant,
  store,
  visible,
  pillWhenHidden = false,
  onRestore,
  onTool,
  children,
}: FloatRailProps) {
  const t = useT();
  const rail = store.use();
  const [dragging, setDragging] = useState(false);
  /** 鲸尾扣被指着时展开弧上的三枚工具球（CSS 在 whale-pond 作用域下才画）。 */
  const [fanned, setFanned] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  /** 胶囊实测宽度（挂载后更新）：吸附右缘 = innerWidth - 宽 - inset，拍脑袋估值会留缝或越界。
   *  初值按皮肤给：终端胶囊 ≈80，默认皮肤的工具 logo 胶囊 ≈64（测量后修正）。 */
  const pillWRef = useRef(variant === "tty" ? 80 : 64);
  /** 收起态实测高度：皮肤把把手做成 50px 圆球时，贴底/钳制按实测算而不是 PILL_H。 */
  const pillHRef = useRef(variant === "tty" ? 22 : 30);
  /** 拖动起点快照：docked→float 切渲染分支时布局矩形会变，
   *  按下时就把基准坐标（bx/by）算好，move 只做加法。source 区分把手/胶囊。 */
  const dragRef = useRef<{
    px: number;
    py: number;
    bx: number;
    by: number;
    moved: boolean;
    source: "grip" | "pill";
  } | null>(null);

  const prefix = variant === "tty" ? "tty-float-rail" : "nd-float-rail";
  const RAIL_W = variant === "tty" ? 38 : 44;
  /** 收起态把手尺寸：终端皮肤是 22px 高胶囊，默认皮肤是 30px 圆球（视觉全在 app.css）。 */
  const PILL_H = variant === "tty" ? 22 : 30;
  /** 把手离窗口边的留白：圆球贴到 2px 会显得被窗口切了，留 6px；悬停往内展开也不顶边。 */
  const PILL_INSET = variant === "tty" ? 2 : 6;

  const dock = () => {
    store.set({ ...store.get(), mode: "docked" });
  };

  /** 展开时置 true：measure 量到实际高度后做一次「底部锚定」（轨底贴状态栏/窗口底），拖动即取消。 */
  const alignBottomRef = useRef(false);

  /** 视口底缘（终端皮肤有状态栏，让位；默认皮肤就是窗口底）。 */
  const bottomEdge = () => {
    const sbTop = document.querySelector(".tty-statusbar")?.getBoundingClientRect().top;
    return sbTop === undefined ? window.innerHeight - 2 : Math.round(sbTop) - 2;
  };

  const expand = () => {
    setFanned(false);
    const s = store.get();
    const unset = s.px === undefined || s.py === undefined;
    // 展开态宽度固定：按胶囊所在半边吸附回左/右竖缘（右下角胶囊 → 贴右缘），
    // 不沿用胶囊 x（胶囊比轨宽，直接用会留缝、看起来歪）。
    const x = unset || (s.px ?? 0) + RAIL_W / 2 > window.innerWidth / 2 ? window.innerWidth - RAIL_W - 2 : 2;
    // 高度不写死：先给个不出屏的暂存 y，measure 量到实际高度后底部锚定
    alignBottomRef.current = true;
    const y = unset ? Math.max(2, window.innerHeight - 320) : Math.min(s.py ?? 2, Math.max(2, window.innerHeight - 120));
    store.set({ ...s, mode: "float", collapsed: false, x, y });
  };

  /** ✕：收成右下角胶囊（两套皮肤同一套手感——终端工具栏怎么收，默认皮肤就怎么收）。 */
  const shrink = () => {
    // pillW 钳到合理上限：挂载瞬间样式未生效时 offsetWidth 会量出全屏宽的假值
    const pw = Math.min(pillWRef.current, 120);
    store.set({
      ...store.get(),
      collapsed: true,
      px: window.innerWidth - pw - PILL_INSET,
      py: window.innerHeight - pillHRef.current - PILL_INSET,
    });
  };

  const startDrag = (e: React.PointerEvent, source: "grip" | "pill") => {
    if (e.button !== 0) return;
    setFanned(false); // 一拖就走，弧上的球不能跟着手飘
    alignBottomRef.current = false; // 用户接管位置，底部锚定失效
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r) return;
    // 从 docked 撕离：立即切入 float 展开态（不然拖一半被渲染成胶囊），坐标取当前矩形
    if (rail.mode !== "float") {
      store.set({ ...store.get(), mode: "float", collapsed: false, x: r.left, y: r.top }, false);
    }
    dragRef.current = {
      px: e.clientX,
      py: e.clientY,
      bx: r.left,
      by: r.top,
      moved: false,
      source,
    };
    setDragging(true);
  };

  useEffect(() => {
    if (!dragging) return;
    const move = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const w = wrapRef.current?.offsetWidth ?? 40;
      const h = wrapRef.current?.offsetHeight ?? 40;
      if (!d.moved && Math.abs(e.clientX - d.px) + Math.abs(e.clientY - d.py) < 3) return;
      d.moved = true;
      const x = clamp(d.bx + (e.clientX - d.px), 2, window.innerWidth - w - 2);
      const y = clamp(d.by + (e.clientY - d.py), 2, window.innerHeight - h - 2);
      // 拖动中不落盘（pointerup 统一持久化）；胶囊拖 px/py，轨拖 x/y
      if (d.source === "pill") {
        store.set({ ...store.get(), mode: "float", collapsed: true, px: x, py: y }, false);
      } else {
        store.set({ ...store.get(), mode: "float", collapsed: false, x, y }, false);
      }
    };
    const up = () => {
      setDragging(false);
      const d = dragRef.current;
      dragRef.current = null;
      const prev = store.get();
      if (d && d.moved && prev.mode === "float") {
        // 磁吸 + 落盘（写到各自的位置槽位）
        const w = wrapRef.current?.offsetWidth ?? 40;
        const h = wrapRef.current?.offsetHeight ?? 40;
        if (d.source === "pill") {
          const p = snapToEdge(prev.px ?? 0, prev.py ?? 0, w, h, PILL_INSET);
          store.set({ ...prev, px: p.x, py: p.y }, true);
        } else {
          const p = snapToEdge(prev.x, prev.y, w, h);
          store.set({ ...prev, x: p.x, y: p.y }, true);
        }
      } else if (d && !d.moved && d.source === "pill") {
        // 胶囊原地点击 = 在胶囊这一侧展开成浮动轨（终端工具栏的手感）；
        // 默认皮肤若处于「隐藏」，先解掉隐藏再展开
        onRestore?.();
        expand();
      } else {
        store.set(prev, true);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    // expand/onRestore 每次渲染都是新引用，挂进依赖会反复解绑重挂，用闭包捕获即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging]);

  /* float 展开态：点击轨道外部收起 */
  useEffect(() => {
    if (rail.mode !== "float" || rail.collapsed) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) shrink();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rail.mode, rail.collapsed]);

  /* 每次进入 float 展开态（点击展开、或刷新后以展开态加载）都触发一次底部锚定；
     拖动时 startDrag 会清掉标记，用户拖到哪算哪 */
  useEffect(() => {
    if (rail.mode === "float" && !rail.collapsed) alignBottomRef.current = true;
  }, [rail.mode, rail.collapsed]);

  /* float 态（含收起/展开）：实测尺寸 + 校正越界的存量坐标（收起钳 px/py、展开钳 x/y） */
  const [pillW, setPillW] = useState(variant === "tty" ? 80 : 64);
  const [pillH, setPillH] = useState(PILL_H);
  useEffect(() => {
    if (rail.mode !== "float") return;
    const measure = () => {
      const el = wrapRef.current;
      if (!el) return;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const s = store.get();
      if (rail.collapsed) {
        // 只有收起态量的才是胶囊宽度；展开态不能覆盖，否则收起时钳制失准。
        // 离谱宽（>200，整屏宽级别）说明量到了样式未生效的裸 div，丢弃不采信
        if (w > 200) return;
        pillWRef.current = w;
        pillHRef.current = h;
        setPillW(w); // 默认位贴右缘按实测宽算，测量后重渲染修正估算值
        setPillH(h);
        // 未设胶囊坐标（undefined）是「默认右下角」的哨兵值，钳制会破坏判定——跳过
        if (s.px === undefined || s.py === undefined) return;
        const x = clamp(s.px, PILL_INSET, window.innerWidth - w - PILL_INSET);
        const y = clamp(s.py, PILL_INSET, window.innerHeight - h - PILL_INSET);
        if (x !== s.px || y !== s.py) store.set({ ...s, px: x, py: y }, true);
      } else {
        // 展开态：expand 后做一次底部锚定（轨底贴状态栏顶，高度随内容走），拖动后不再干预
        if (alignBottomRef.current) {
          alignBottomRef.current = false;
          const y = Math.max(2, bottomEdge() - h);
          if (y !== s.y) store.set({ ...s, y }, true);
          return;
        }
        const x = clamp(s.x, 2, window.innerWidth - w - 2);
        const y = clamp(s.y, 2, window.innerHeight - h - 2);
        if (x !== s.x || y !== s.y) store.set({ ...s, x, y }, true);
      }
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rail.mode, rail.collapsed, rail.x, rail.y, rail.px, rail.py]);

  const showPill = (!visible && pillWhenHidden) || (visible && rail.mode === "float" && rail.collapsed);

  if (!visible && !pillWhenHidden) return null;

  if (showPill) {
    // 默认位（px/py 未设）：right/bottom 锚定窗口右下角——不依赖宽度测量，
    // 挂载瞬间样式没生效也不会跑到左边；拖过之后用 left/top。
    // position:fixed 走内联，规避皮肤 CSS 未就绪的裸 div 帧。宽度只给终端胶囊
    // 兜 `max-content`：默认皮肤的圆球要 30px 定宽（悬停才展开），内联会把它锁死展开不了。
    const unset = rail.px === undefined || rail.py === undefined;
    const pillLeft = Math.min(rail.px ?? 0, window.innerWidth - pillW - PILL_INSET);
    const pillTop = Math.min(rail.py ?? 0, window.innerHeight - pillH - PILL_INSET);
    const width: React.CSSProperties["width"] = variant === "tty" ? "max-content" : undefined;
    /* 收起态弧的朝向：球沿 `--fan-x` / `--fan-y` 两个方向乘出来，胶囊在右半屏就往左张、
       下半屏就往上张，拖到左上角也不会把球甩到窗口外。 */
    const centerX = unset ? window.innerWidth - PILL_INSET - pillW / 2 : pillLeft + pillW / 2;
    const centerY = unset ? window.innerHeight - PILL_INSET - pillH / 2 : pillTop + pillH / 2;
    const fanStyle = {
      "--fan-x": centerX > window.innerWidth / 2 ? "-1" : "1",
      "--fan-y": centerY > window.innerHeight / 2 ? "-1" : "1",
    } as CSSProperties;
    const style: React.CSSProperties = unset
      ? { position: "fixed", right: PILL_INSET, bottom: PILL_INSET, width, ...fanStyle }
      : {
          position: "fixed",
          left: pillLeft,
          top: pillTop,
          width,
          ...fanStyle,
        };
    return createPortal(
      <div
        ref={wrapRef}
        className={`${prefix}-pill${dragging ? " is-dragging" : ""}${fanned ? " is-fanned" : ""}`}
        style={style}
        title={t("rail.pillHint")}
        onPointerDown={(e) => startDrag(e, "pill")}
        onPointerEnter={() => setFanned(true)}
        onPointerLeave={() => setFanned(false)}
        onDoubleClick={dock}
      >
        {variant === "tty" ? (
          <>
            <span>···</span>
            <span>TOOLS</span>
          </>
        ) : (
          /* 和左侧插件胶囊同一套观感：露出前 3 个工具自己的圆形彩色 logo，
             不再要六点圆球 + 悬停展开文字。整个胶囊仍是一颗拖拽/点击目标。 */
          STRIP_ITEMS.slice(0, 3).map((item) => (
            <span
              key={item.id}
              className={`${prefix}-pill__pico`}
              style={{ "--pb-hue": String(hueOf(item.id)) } as CSSProperties}
            >
              <Icon name={item.icon} size={11} />
            </span>
          ))
        )}
        {variant !== "tty" && (
          /* 鲸池·深海皮肤的收起态：三颗彩色 logo 在这套皮肤里让位给一枚轻摆的鲸尾，
             logo 仍留在 DOM 里（其余皮肤靠它认工具），只由皮肤 CSS 隐藏。 */
          <span className={`${prefix}-pill__fin`} aria-hidden="true" />
        )}
        {variant !== "tty" && (
          /* 鲸尾扣被指着时，三枚工具球沿 1/4 弧张出来（← ↖ ↑ 或按象限翻转）：点球只开
             那一个工具窗口，鲸尾扣本身的「原地展开整条轨」不受影响。 */
          <div className={`${prefix}-pill__arc`}>
            {STRIP_ITEMS.slice(0, 3).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`${prefix}-pill__ball`}
                aria-label={t(item.labelKey)}
                title={t(item.labelKey)}
                /* 球在胶囊盒外，不挡住这一下，否则整颗扣子会以为是拖拽 */
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  setFanned(false);
                  if (onTool) onTool(item);
                  else expand();
                }}
              >
                <Icon name={item.icon} size={13} />
              </button>
            ))}
          </div>
        )}
      </div>,
      document.body,
    );
  }

  if (!visible) return null;

  if (rail.mode !== "float") {
    return (
      <div className={`${prefix} is-docked`} ref={wrapRef}>
        <div
          className={`${prefix}__grip`}
          title={t("rail.dragHint")}
          onPointerDown={(e) => startDrag(e, "grip")}
          onDoubleClick={dock}
        >
          <span>···</span>
        </div>
        {children}
      </div>
    );
  }

  return createPortal(
    <div
      ref={wrapRef}
      className={`${prefix} is-float${dragging ? " is-dragging" : ""}`}
      style={{ left: rail.x, top: rail.y }}
    >
      <div
        className={`${prefix}__grip`}
        title={t("rail.floatHint")}
        onPointerDown={(e) => startDrag(e, "grip")}
        onDoubleClick={dock}
      >
        <span>···</span>
        <span
          className={`${prefix}__col`}
          title={t("rail.collapse")}
          onPointerDown={(e) => {
            e.stopPropagation();
            shrink();
          }}
        >
          ✕
        </span>
      </div>
      {children}
    </div>,
    document.body,
  );
}
