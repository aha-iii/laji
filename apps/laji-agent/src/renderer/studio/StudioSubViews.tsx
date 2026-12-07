/**
 * 创造模式 · 原型浮层与子视图（严格对齐 docs/prototypes/studio-creator-mode.html）。
 */

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CANVAS_KIND_LABEL, saveCurrentCanvas, type CanvasNodeKind, type StudioNodeParams } from "./store";
import { pickStudioUpload, importStudioFiles } from "../studio-bridge";
import type { StudioUploadItem } from "../../shared/desktop-messages";
import { MediaLightbox, MediaPeek, RefThumb } from "./StudioMedia";
import { mediaKindOfRel, studioMediaUrl } from "../../shared/studio-media-path";
import { studioModelCaps, studioRefCaps } from "../../shared/studio-model-caps";
import { splitScript as splitScriptOps } from "./v8/scriptOps";
import { briefTail } from "./format";
import wideShot from "../assets/studio/wide.jpg";
import potShot from "../assets/studio/pot.jpg";
import ballShot from "../assets/studio/ball.jpg";
import purpleShot from "../assets/studio/purple.jpg";
import candleShot from "../assets/studio/candle.jpg";
import rainShot from "../assets/studio/rain.jpg";
import flowerShot from "../assets/studio/flower.jpg";

export const TPL_COPY: Record<string, { title: string; sub: string; story: string }> = {
  replica: {
    title: "创意视频复刻",
    sub: "给一段参考视频，拆镜头、抓节奏、把它的运镜复刻到你的主体上。",
    story: "参考样片的前 3 秒快切节奏，主角换成锁脸主体阿岚",
  },
  story: {
    title: "叙事短片导演分镜",
    sub: "三幕式分镜：开场 3 秒抓人，中段给转折，结尾留一个回想。",
    story: "雨夜里，店员把最后一杯热饮递给了一个不该出现的人",
  },
  commerce: {
    title: "爆款带货短视频",
    sub: "钩子 → 痛 → 证据 → 促单，四段式节奏，字幕与口播同步。",
    story: "前 2 秒展示桌面杂乱痛点，随后一镜切出收纳前后对比",
  },
  detail: {
    title: "电商详情页",
    sub: "主图、卖点图、参数图、场景图一次排完，尺寸自动对齐。",
    story: "极简磨砂保温杯，暖光木桌场景，突出 12 小时恒温卖点",
  },
  film: {
    title: "电影广告全能导演",
    sub: "品牌调性、镜头语言、音乐卡点，一页把 TVC 从头排到尾。",
    story: "城市黎明第一束光穿过高架桥，慢镜头跟拍跑者呼吸",
  },
};

/**
 * 浮层图标：统一 24 网格描边矢量，按 CSS 尺寸渲染。
 * 之前用 `✦ ▷ ▣ ♪` 这类文本符号和 emoji —— 字形基线各不相同，格子内偏上偏下，
 * 缩放还会糊，所以这里一律走 SVG。
 */
function StIco({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/**
 * 原型里浮层条目的玻璃高光跟着鼠标走（--mx / --my），点击落一个涟漪。
 * 事件统一挂在浮层根节点上做委托，条目自己不用带回调。
 */
function popItemAt(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>(".st-pop-item, .st-pop-card");
}

function trackPopGlow(event: React.PointerEvent<HTMLElement>) {
  const item = popItemAt(event.target);
  if (!item) return;
  const box = item.getBoundingClientRect();
  item.style.setProperty("--mx", `${event.clientX - box.left}px`);
  item.style.setProperty("--my", `${event.clientY - box.top}px`);
}

function spawnPopRipple(event: React.PointerEvent<HTMLElement>) {
  const item = popItemAt(event.target);
  if (!item) return;
  const box = item.getBoundingClientRect();
  const ripple = document.createElement("span");
  ripple.className = "st-pop-ripple";
  ripple.style.left = `${event.clientX - box.left}px`;
  ripple.style.top = `${event.clientY - box.top}px`;
  item.appendChild(ripple);
  window.setTimeout(() => ripple.remove(), 520);
}

const popHoverProps = {
  onPointerMove: trackPopGlow,
  onPointerDown: spawnPopRipple,
};

export const ALL_SKILLS_GRID: readonly {
  key: string;
  icon: ReactNode;
  title: string;
  sub: string;
  badge?: string;
}[] = [
  {
    key: "replica",
    icon: (
      <StIco>
        <circle cx="7.4" cy="6.8" r="2.2" />
        <circle cx="7.4" cy="17.2" r="2.2" />
        <path d="M9.4 8.2 18.8 17.4M9.4 15.8 18.8 6.6" />
      </StIco>
    ),
    title: "创意视频复刻",
    sub: "复刻热门视频创意，一键制作同款",
    badge: "热门",
  },
  {
    key: "story",
    icon: (
      <StIco>
        <rect x="3.4" y="9.2" width="17.2" height="9.8" rx="2.4" />
        <path d="M3.4 9.2 4.8 5.6h14.4l1.4 3.6" />
        <path d="M8.6 5.8 7.6 9M13.4 5.8 12.4 9" />
      </StIco>
    ),
    title: "叙事短片导演分镜",
    sub: "专业电影级叙事分镜，支持多风格",
    badge: "推荐",
  },
  {
    key: "commerce",
    icon: (
      <StIco>
        <path d="M5.6 8.6h12.8l-1 10a2 2 0 0 1-2 1.8H8.6a2 2 0 0 1-2-1.8Z" />
        <path d="M9.2 10.4V7.6a2.8 2.8 0 0 1 5.6 0v2.8" />
      </StIco>
    ),
    title: "爆款带货短视频",
    sub: "智能生成产品高转化带货短片",
    badge: "推荐",
  },
  {
    key: "detail",
    icon: (
      <StIco>
        <rect x="3.4" y="3.8" width="7.4" height="7.4" rx="2" />
        <rect x="13.2" y="3.8" width="7.4" height="7.4" rx="2" />
        <rect x="3.4" y="13.4" width="7.4" height="6.8" rx="2" />
        <rect x="13.2" y="13.4" width="7.4" height="6.8" rx="2" />
      </StIco>
    ),
    title: "电商详情页",
    sub: "高效打造高点击率商品详情套图",
  },
  {
    key: "film",
    icon: (
      <StIco>
        <rect x="3.2" y="5" width="17.6" height="14" rx="2.6" />
        <path d="M7.6 5v14M16.4 5v14" />
        <path d="M3.2 9.4h4.4M3.2 14.6h4.4M16.4 9.4h4.4M16.4 14.6h4.4" />
      </StIco>
    ),
    title: "电影广告全能导演",
    sub: "电影级商业广告策划与镜头生成",
  },
  {
    key: "drama",
    icon: (
      <StIco>
        <path d="M12 7.2c-1.9-1.4-4.4-1.7-6.6-1v11.2c2.2-.7 4.7-.4 6.6 1 1.9-1.4 4.4-1.7 6.6-1V6.2c-2.2-.7-4.7-.4-6.6 1Z" />
        <path d="M12 7.2v11.2" />
      </StIco>
    ),
    title: "短剧分集剧本与分镜",
    sub: "把小说章节直接拆成可拍的 12 镜",
  },
  {
    key: "mv",
    icon: (
      <StIco>
        <path d="M6.2 18.2V9.4l6.4-1.6v8.4" />
        <circle cx="4.4" cy="18.4" r="1.9" />
        <circle cx="10.8" cy="16.2" r="1.9" />
        <path d="M16.6 8.6h4M16.6 12.6h4M16.6 16.6h4" />
      </StIco>
    ),
    title: "音乐卡点 MV 生成",
    sub: "按鼓点自动对齐切镜与转场速度",
  },
  {
    key: "poster",
    icon: (
      <StIco>
        <rect x="4.8" y="3.4" width="14.4" height="17.2" rx="2.4" />
        <circle cx="9.8" cy="8.6" r="1.4" />
        <path d="M6.8 17.6l3.8-3.6 2.6 2.3 2.4-2.2 3.2 3" />
      </StIco>
    ),
    title: "主视觉海报套装",
    sub: "横版、竖版、方形封面一次排齐",
  },
  {
    key: "avatar",
    icon: (
      <StIco>
        <rect x="9" y="3.2" width="6" height="10" rx="3" />
        <path d="M5.8 11.2a6.2 6.2 0 0 0 12.4 0" />
        <path d="M12 17.4v3.4" />
      </StIco>
    ),
    title: "多语种数字人口播",
    sub: "锁声线与口型，支持中英日韩",
  },
];

export const GEN_TYPES: readonly { mode: string; icon: ReactNode; sub: string }[] = [
  {
    mode: "Agent 模式",
    icon: (
      <StIco>
        <path d="M12 3.4 13.7 8.3 18.6 10 13.7 11.7 12 16.6 10.3 11.7 5.4 10 10.3 8.3Z" />
        <path d="M17.6 15.2l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9Z" />
      </StIco>
    ),
    sub: "自动拆解剧本、分镜与工具调用，端到端出片",
  },
  {
    mode: "视频生成",
    icon: (
      <StIco>
        <rect x="3.2" y="4.8" width="17.6" height="14.4" rx="3.2" />
        <path d="M10.6 9.2 15.4 12l-4.8 2.8Z" />
      </StIco>
    ),
    sub: "精细化控制参数，支持首尾帧及多模态参考",
  },
  {
    mode: "图片生成",
    icon: (
      <StIco>
        <rect x="3.2" y="4.8" width="17.6" height="14.4" rx="3.2" />
        <circle cx="8.8" cy="9.6" r="1.4" />
        <path d="M4.8 17.6l4.4-4.2 2.8 2.6 2.6-2.4 4.6 4" />
      </StIco>
    ),
    sub: "支持 4K 高清生图，精准还原细节与风格",
  },
  {
    mode: "音乐生成",
    icon: (
      <StIco>
        <path d="M9.8 16.4V6.4l8.2-1.8v8.8" />
        <circle cx="7.4" cy="17.2" r="2.4" />
        <circle cx="15.6" cy="15.4" r="2.4" />
      </StIco>
    ),
    sub: "支持纯音乐、人声歌曲，精准把控曲风与情绪",
  },
  {
    mode: "音频生成",
    icon: (
      <StIco>
        <path d="M4.6 10.2v3.6M8.4 7.4v9.2M12.2 9.6v4.8M16 5.8v12.4M19.8 10.2v3.6" />
      </StIco>
    ),
    sub: "语音合成、音效生成，贴合画面节奏",
  },
  {
    mode: "数字人",
    icon: (
      <StIco>
        <rect x="3.2" y="4.8" width="17.6" height="14.4" rx="3.2" />
        <circle cx="12" cy="9.8" r="2.5" />
        <path d="M7.6 16.4a4.6 4.6 0 0 1 8.8 0" />
      </StIco>
    ),
    sub: "真实自然的口播视频、虚拟形象演绎",
  },
  {
    mode: "动作模仿",
    icon: (
      <StIco>
        <circle cx="15" cy="4.8" r="2.2" />
        <path d="M13.6 7.6 10.4 12.6l3.4 1.4" />
        <path d="M13.6 7.6l3.4 2.2 1.2 3.4" />
        <path d="M10.4 12.6 6.8 16.4" />
        <path d="M13.8 14l1.8 5.4" />
      </StIco>
    ),
    sub: "驱动图片人物精准复刻参考视频的动作与神态",
  },
];

export function PopType({
  current,
  onSelect,
}: {
  current: string;
  onSelect: (mode: string) => void;
}) {
  return (
    <div className="st-pop st-pop--type" onClick={(e) => e.stopPropagation()} {...popHoverProps}>
      <div className="st-pop-head">生成类型</div>
      {GEN_TYPES.map((item) => (
        <button
          key={item.mode}
          type="button"
          className={`st-pop-item ${current === item.mode ? "is-on" : ""}`}
          onClick={() => onSelect(item.mode)}
        >
          <span className="st-pop-ico">{item.icon}</span>
          <span className="st-pop-txt">
            <b>{item.mode}</b>
            <small>{item.sub}</small>
          </span>
        </button>
      ))}
    </div>
  );
}

export function PopSkill({
  onPickTpl,
}: {
  onPickTpl: (tplKey: string) => void;
}) {
  return (
    <div className="st-pop st-pop--wide" onClick={(e) => e.stopPropagation()} {...popHoverProps}>
      <div className="st-pop-head">
        <span>全部技能</span>
      </div>
      <div className="st-pop-grid">
        {ALL_SKILLS_GRID.map((item) => (
          <button
            key={item.key}
            type="button"
            className="st-pop-card"
            onClick={() => onPickTpl(item.key in TPL_COPY ? item.key : "story")}
          >
            <span className="st-pop-ico">{item.icon}</span>
            <span className="st-pop-txt">
              <b>{item.title}</b>
              <small>{item.sub}</small>
            </span>
            {item.badge && <span className="st-pop-badge">{item.badge}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * 输入卡上「当前视频模型」的可选项：先只留一条 MiniMax H3。
 *
 * 清单本体在 `studio-models.ts`（`store.ts` 也要读显示名）。
 */
import { VIDEO_MODELS, IMAGE_MODELS, AUDIO_MODELS, MODEL_LABELS, modelLabel } from "./studio-models";
export { VIDEO_MODELS, IMAGE_MODELS, AUDIO_MODELS, MODEL_LABELS };

/** 名字是不是图片模型：进度预估和默认值都靠它分流。 */
export function isImageModel(id: string): boolean {
  return IMAGE_MODELS.some((m) => m.id === id);
}

/**
 * 选项下面那行能力说明：从主进程共用那张表里推出来，不在这里另写一份判断。
 * 认不出来的模型返回空串，界面就不多写。
 */
export function capsNote(id: string): string {
  const caps = studioModelCaps(id);
  if (caps === null) return "";
  const out = caps.outputs.includes("image") ? "出图" : caps.outputs.includes("video") ? "出片" : "出音频";
  if (caps.refs === null) return `${out} · 不吃参考`;
  const accept = caps.refs.accepts.includes("image") ? "参考图" : caps.refs.accepts.join("/");
  return `${out} · ${accept} ${caps.refs.max} 张`;
}

export function PopModel({
  current,
  onSelect,
  kind = "video",
}: {
  current: string;
  onSelect: (id: string) => void;
  /** 出图、出片还是出音频：三边的模型清单不是一批。 */
  kind?: "image" | "video" | "audio";
}) {
  const models = kind === "image" ? IMAGE_MODELS : kind === "audio" ? AUDIO_MODELS : VIDEO_MODELS;
  const head = kind === "image" ? "图片模型" : kind === "audio" ? "音频模型" : "视频模型";
  return (
    <div className="st-pop st-pop--type" onClick={(e) => e.stopPropagation()} {...popHoverProps}>
      <div className="st-pop-head">{head}</div>
      {models.length === 0 ? (
        <div className="st-pop-item is-empty">暂无支持{head === "图片模型" ? "出图" : head === "音频模型" ? "音频生成" : "出片"}的模型</div>
      ) : null}
      {models.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`st-pop-item ${current === item.id ? "is-on" : ""}`}
          onClick={() => onSelect(item.id)}
        >
          <span className="st-pop-txt">
            <b>{item.label}</b>
            <small>
              {item.sub} · {capsNote(item.id)}
            </small>
          </span>
        </button>
      ))}
    </div>
  );
}

/** 每种参考模式一句人话，选项里那行小字用它。 */
export function refModeNote(mode: string): string {
  if (mode === "首帧" || mode === "尾帧") return "第一张当片头/片尾，其余忽略";
  if (mode === "风格参考") return "只借色调与质感，不改人设";
  return "几张一起喂，保持人和景一致";
}

/** 创作页的「参考」下拉：和模型 / 生成类型弹层同一套 .st-pop 外观。 */
export function PopRef({
  current,
  onSelect,
}: {
  current: string;
  onSelect: (mode: string) => void;
}) {
  return (
    <div className="st-pop st-pop--type" onClick={(e) => e.stopPropagation()} {...popHoverProps}>
      <div className="st-pop-head">参考怎么用</div>
      {REF_MODES.map((m) => (
        <button
          key={m}
          type="button"
          className={`st-pop-item ${current === m ? "is-on" : ""}`}
          onClick={() => onSelect(m)}
        >
          <span className="st-pop-txt">
            <b>{m}</b>
            <small>{refModeNote(m)}</small>
          </span>
        </button>
      ))}
    </div>
  );
}

/** 首页模式入口弹层：复用 .st-pop 体系，和模型 / 生成类型弹层同一套外观。 */
export function PopMode({
  current,
  onSelect,
}: {
  current: string;
  onSelect: (mode: string) => void;
}) {
  const modes = [
    {
      mode: "视频生成",
      tone: "video",
      sub: "文生视频 · 精细化控制首尾帧与多模态参考",
      icon: (
        <>
          <rect x="2.5" y="7" width="11" height="10" rx="2" />
          <path d="M13.5 10.8 19 7.5v9l-5.5-3.3" />
        </>
      ),
    },
    {
      mode: "图片生成",
      tone: "image",
      sub: "文生图 · 高清还原细节与画面风格",
      icon: (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="9" cy="9.5" r="1.6" />
          <path d="M4 18l4.5-4.5 3 3L16 13l4 5" />
        </>
      ),
    },
    {
      mode: "Agent 模式",
      tone: "agent",
      sub: "自动拆解剧本、分镜与工具调用，端到端出片",
      icon: <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z" />,
    },
  ];
  return (
    <div className="st-pop st-pop--type" onClick={(e) => e.stopPropagation()} {...popHoverProps}>
      <div className="st-pop-head">创作模式</div>
      {modes.map((item) => (
        <button
          key={item.mode}
          type="button"
          className={`st-pop-item ${current === item.mode ? "is-on" : ""}`}
          onClick={() => onSelect(item.mode)}
        >
          <span className={`st-pop-ico is-${item.tone}`}>
            <StIco>{item.icon}</StIco>
          </span>
          <span className="st-pop-txt">
            <b>{item.mode}</b>
            <small>{item.sub}</small>
          </span>
        </button>
      ))}
    </div>
  );
}

/** 创作页的分辨率口径（大写 P），与画布节点的小写保持各自可读。 */
const STUDIO_RES = ["480P", "720P", "1080P"] as const;
export function PopSettings({
  ratio,
  resolution,
  durationSec,
  count,
  timed,
  resOptions,
  onRatio,
  onResolution,
  onDuration,
  onCount,
}: {
  ratio: string;
  resolution: string;
  durationSec: number;
  count: number;
  /** 出图不摆时长。 */
  timed?: boolean;
  /** 出图多一个 4K 档。 */
  resOptions?: readonly string[];
  onRatio: (r: string) => void;
  onResolution: (res: string) => void;
  onDuration: (d: number) => void;
  onCount: (n: number) => void;
}) {
  return (
    <div className="st-pop st-pop--settings" onClick={(e) => e.stopPropagation()} {...popHoverProps}>
      <SpecPanel
        value={{ res: resolution, dur: durationSec, ratio, n: count }}
        onChange={(patch) => {
          if (patch.ratio !== undefined) onRatio(patch.ratio);
          if (patch.res !== undefined) onResolution(patch.res);
          if (patch.dur !== undefined) onDuration(patch.dur);
          if (patch.n !== undefined) onCount(patch.n);
        }}
        {...(timed === undefined ? {} : { timed })}
        resOptions={resOptions ?? STUDIO_RES}
      />
    </div>
  );
}

const CANVAS_TOOLS = [
  { key: "text", label: "文本", d: "M3.5 3.5h9M8 3.5v9" },
  { key: "image", label: "图片", d: "M2.8 3.4h10.4v9.2H2.8zM2.8 10l3-3 3 3 2-2 3 3" },
  { key: "video", label: "视频", d: "M3 4h7.4v8H3zM10.4 8l3.6-2.2v4.4z" },
  { key: "audio", label: "音频", d: "M2.6 6.6v2.8M5.2 4.4v7.2M8 2.8v10.4M10.8 5.2v5.6M13.4 6.8v2.4" },
  { key: "timeline", label: "时间线", d: "M2.6 4.2h10.8v7.6H2.6zM5.4 4.2v7.6M9 4.2v7.6" },
  { key: "more", label: "更多", d: "M3.4 8h.1M8 8h.1M12.6 8h.1" },
  { key: "assets", label: "资产库", d: "M2.8 5.2h10.4v8.2H2.8zM4 5.2V3.4h8v1.8" },
  { key: "upload", label: "上传", d: "M8 12.4V4.2M4.8 7.4 8 4.2l3.2 3.2M3.4 13.6h9.2" },
];

/**
 * 一段话里到底要几个镜头：按行、句号、分号、镜号切，太碎的并回上一句。
 *
 * 只做确定性的切分：认不出来就当一整镜，不硬摄他猜。
 */
function beatsOf(text: string): string[] {
  const cut = text
    .replace(/\r/g, "")
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[。！？!?；;])/))
    .map((s) => s.replace(/^\s*(?:镜\s*\d+|第\s*\d+\s*镜|\d+\s*[.)、])\s*[：:、.]?\s*/, "").trim())
    .filter((s) => s.replace(/[，,、\s]/g, "").length >= 2);
  const merged: string[] = [];
  for (const piece of cut) {
    const last = merged[merged.length - 1];
    if (last !== undefined && last.replace(/[，,、\s]/g, "").length < 8) merged[merged.length - 1] = `${last}${piece}`;
    else merged.push(piece);
  }
  return merged;
}

const CANVAS_FEATURES = [
  { title: "提示词反推", desc: "一张图倒推出可直接复用的提示词", tint: "#17304d" },
  { title: "3D 导演台", desc: "先搭机位与打光，再出片", tint: "#2a2140" },
  { title: "图片多角度", desc: "同一主体九个机位一次出", tint: "#123a34" },
  { title: "分镜拼版", desc: "多镜自动拼成一条成片", tint: "#3a2a18" },
];

/** 画布节点尺寸：连线端点要用它算，所以和 CSS 里每个 kind 的宽度保持一致。 */
const NODE_BOX: Record<CanvasNodeKind, { w: number; h: number }> = {
  text: { w: 300, h: 128 },
  image: { w: 300, h: 214 },
  video: { w: 356, h: 222 },
  audio: { w: 260, h: 84 },
  action: { w: 316, h: 196 },
};

/** 左栏点一下就把这种类型的格子放上画布——不是先建文本框再让你改类型。 */
const KIND_TOOLS: readonly { kind: CanvasNodeKind; d: string }[] = [
  { kind: "text", d: "M3.5 3.5h9M8 3.5v9" },
  { kind: "image", d: "M2.8 3.4h10.4v9.2H2.8zM2.8 10l3-3 3 3 2-2 3 3" },
  { kind: "video", d: "M3 4h7.4v8H3zM10.4 8l3.6-2.2v4.4z" },
  { kind: "audio", d: "M2.6 6.6v2.8M5.2 4.4v7.2M8 2.8v10.4M10.8 5.2v5.6M13.4 6.8v2.4" },
  { kind: "action", d: "M8 2.6 10.2 6l3.8 1.4-3 2.6-.2 4-3-2.4-3 2.4-.2-4-3-2.6L4 6Z" },
];

/** 节点两侧 + 的菜单：能建的直接建，剩下三个先占位（和即梦那份菜单同构）。 */
const ADD_MENU_ITEMS: readonly { label: string; kind?: CanvasNodeKind; hint?: string; d: string }[] = [
  ...KIND_TOOLS.map((t) => ({ label: CANVAS_KIND_LABEL[t.kind], kind: t.kind, d: t.d })),
  { label: "时间线", hint: "即将上线", d: "M2.6 7.8h10.8M5 4.6v6.4M8 3v10M11 5.2v5.6" },
  { label: "主体", hint: "即将上线", d: "M8 3.2a2.9 2.9 0 1 1 0 5.8 2.9 2.9 0 0 1 0-5.8ZM3.2 13.2c1.2-2.4 2.9-3.6 4.8-3.6s3.6 1.2 4.8 3.6" },
  { label: "导演台", hint: "即将上线", d: "M2.4 5.6h11.2M4.8 5.6v8.8M11.2 5.6v8.8M6.4 9.2h3.2" },
];

/** 各类型可选项：只列真能交给 provider 的值。 */
const COMPOSER_VIDEO_MODELS = VIDEO_MODELS.map((m) => m.id);
const COMPOSER_IMAGE_MODELS = IMAGE_MODELS.map((m) => m.id);
const COMPOSER_REFS = ["全能参考", "首帧", "尾帧", "风格参考"] as const;
/** 参考模式：创作页的下拉和短剧工作室的生成设置共用这一套取值。 */
export const REF_MODES = COMPOSER_REFS;
const COMPOSER_RATIOS = [
  { v: "自适应", w: 1, h: 1, auto: true },
  { v: "21:9", w: 21, h: 9 },
  { v: "16:9", w: 16, h: 9 },
  { v: "4:3", w: 4, h: 3 },
  { v: "1:1", w: 1, h: 1 },
  { v: "3:4", w: 3, h: 4 },
  { v: "9:16", w: 9, h: 16 },
] as const;

/** 分辨率 / 动态范围 / 数量：都是平铺选项，没有会员分级。 */
const COMPOSER_RES = ["480p", "720p", "1080p", "4K"] as const;
const COMPOSER_DR = ["标准", "HDR"] as const;
const COMPOSER_N = ["1", "2", "3", "4"] as const;
/** 时长滑块的刻度，真实范围由 DUR_MIN/DUR_MAX 卡。 */
const COMPOSER_DURS = [5, 10, 15, 20, 25, 30];
const DUR_MIN = 3;
const DUR_MAX = 30;

/** chip 按钮：带下拉箭头的胶囊，点开同一个弹框。 */
function Chip(props: {
  text: string;
  title: string;
  open: boolean;
  spark?: boolean;
  onToggle: (rect: DOMRect) => void;
}) {
  return (
    <button
      type="button"
      className={`st-cv-composer-chip ${props.spark ? "is-model" : ""} ${props.open ? "is-on" : ""}`.trim()}
      title={props.title}
      onClick={(e) => props.onToggle(e.currentTarget.getBoundingClientRect())}
    >
      {props.spark ? (
        <svg className="st-cv-composer-spark" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <path d="M8 2.4l1.5 4.1 4.1 1.5-4.1 1.5L8 13.6 6.5 9.5 2.4 8l4.1-1.5Z" strokeLinejoin="round" />
        </svg>
      ) : null}
      <span>{props.text}</span>
      <svg className="st-cv-composer-che" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M4.5 6.5 8 10l3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

/** 弹框里的纵向列表（模型、参考）：左侧文字，选中右侧勾。 */
function OptList(props: {
  value: string;
  options: readonly string[];
  /** 选项值的显示名：值是内部 id（如「本地 · MiniMax（MLX）」），不直接给人看 */
  labels?: Record<string, string>;
  onPick: (v: string) => void;
}) {
  return (
    <div className="st-cv-composer-list">
      {props.options.map((o) => (
        <button
          key={o}
          type="button"
          className={`st-cv-composer-li ${o === props.value ? "is-on" : ""}`}
          onClick={() => props.onPick(o)}
        >
          <span>{props.labels?.[o] ?? o}</span>
          {o === props.value ? (
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M3.6 8.4 6.4 11 12.4 5.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          ) : null}
        </button>
      ))}
    </div>
  );
}

/** 规格弹框里的一组：小标题 + 控件。 */
function SpecGroup(props: { title: string; note?: string; children: ReactNode }) {
  return (
    <div className="st-cv-spec-g">
      <div className="st-cv-spec-g-h">
        <span>{props.title}</span>
        {props.note ? <span className="st-cv-spec-g-note">{props.note}</span> : null}
      </div>
      {props.children}
    </div>
  );
}

/** 块状分段：等分铺满一行。 */
function SpecSeg(props: { value: string; options: readonly string[]; onPick: (v: string) => void }) {
  return (
    <div className="st-cv-spec-seg">
      {props.options.map((o) => (
        <button
          key={o}
          type="button"
          className={`st-cv-spec-seg-o ${o === props.value ? "is-on" : ""}`}
          onClick={() => props.onPick(o)}
        >
          {o}
        </button>
      ))}
    </div>
  );
}

/** 时长：滑块 + 刻度 + 右侧数字步进器。 */
function SpecDur(props: { value: number; onChange: (v: number) => void }) {
  const set = (v: number) => props.onChange(Math.min(DUR_MAX, Math.max(DUR_MIN, v)));
  return (
    <div className="st-cv-spec-dur">
      <div className="st-cv-spec-dur-main">
        <input
          type="range"
          className="st-cv-spec-range"
          min={DUR_MIN}
          max={DUR_MAX}
          step={1}
          value={props.value}
          onChange={(e) => set(Number(e.target.value))}
        />
        <div className="st-cv-spec-ticks">
          {COMPOSER_DURS.map((d) => (
            <span key={d}>{d}</span>
          ))}
        </div>
      </div>
      <div className="st-cv-spec-num">
        <span className="st-cv-spec-num-v">{props.value}</span>
        <div className="st-cv-spec-steps">
          <button type="button" aria-label="加一秒" onClick={() => set(props.value + 1)}>
            <svg viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M1.5 4.5 5 1.5l3.5 3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <button type="button" aria-label="减一秒" onClick={() => set(props.value - 1)}>
            <svg viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M1.5 1.5 5 4.5l3.5-3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}

/** 比例：七列宫格，图标按真实宽高比画。 */
function SpecRatio(props: { value: string; onPick: (v: string) => void }) {
  return (
    <div className="st-cv-spec-ratio">
      {COMPOSER_RATIOS.map((r) => {
        const s = 20 / Math.max(r.w, r.h);
        return (
          <button
            key={r.v}
            type="button"
            className={`st-cv-spec-ratio-o ${r.v === props.value ? "is-on" : ""}`}
            onClick={() => props.onPick(r.v)}
          >
            <span className={`st-cv-spec-ratio-ico${'auto' in r && r.auto ? " is-auto" : ""}`}>
              <i style={{ width: Math.round(r.w * s), height: Math.round(r.h * s) }} />
            </span>
            <span className="st-cv-spec-ratio-t">{r.v}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * 规格面板：画布节点与创作页共用的同一份排版，
 * 保证两边的「清晰度 / 时长 / 比例 / 数量」长得一模一样。
 */
export function SpecPanel(props: {
  value: { res: string; dr?: string; dur: number; ratio: string; n?: number };
  onChange: (patch: { res?: string; dr?: string; dur?: number; ratio?: string; n?: number }) => void;
  /** 图片节点不出时长组。 */
  timed?: boolean;
  /** 两边的取值口径不同（画布小写 720p，创作页大写 720P），所以选项由调用方给。 */
  resOptions?: readonly string[];
  drOptions?: readonly string[];
  countOptions?: readonly string[];
}) {
  return (
    <>
      <SpecGroup title="清晰度">
        <SpecSeg value={props.value.res} options={props.resOptions ?? COMPOSER_RES} onPick={(v) => props.onChange({ res: v })} />
      </SpecGroup>
      {props.drOptions ? (
        <SpecGroup title="动态范围">
          <SpecSeg value={props.value.dr ?? ""} options={props.drOptions} onPick={(v) => props.onChange({ dr: v })} />
        </SpecGroup>
      ) : null}
      {props.timed === false ? null : (
        <SpecGroup title="生成时长" note="秒">
          <SpecDur value={props.value.dur} onChange={(v) => props.onChange({ dur: v })} />
        </SpecGroup>
      )}
      <SpecGroup title="比例">
        <SpecRatio value={props.value.ratio} onPick={(v) => props.onChange({ ratio: v })} />
      </SpecGroup>
      <SpecGroup title="生成数量">
        <SpecSeg
          value={String(props.value.n ?? 1)}
          options={props.countOptions ?? COMPOSER_N}
          onPick={(v) => props.onChange({ n: Number(v) })}
        />
      </SpecGroup>
    </>
  );
}

/**
 * 点节点浮出的生成面板：就地改参数、就地生成（对齐即梦、可灵）。
 * 参数挂在节点上，所以同一张画布里每格可以是不同的模型和比例。
 */
/** 参考位收什么：跟系统对话框的筛选器走。除音频节点外都是图片 + 视频（首帧图 / 参考视频）。 */
type RefAccept = "image" | "video" | "audio" | "image-video" | "all";

const ACCEPT_OF_KIND: Record<CanvasNodeKind, RefAccept> = {
  text: "image-video",
  image: "image-video",
  video: "image-video",
  audio: "audio",
  action: "image-video",
};

const ACCEPT_HINT: Record<RefAccept, string> = {
  image: "添加参考图",
  video: "添加参考视频",
  audio: "添加配乐",
  "image-video": "添加参考图或视频",
  all: "添加素材",
};

function NodeComposer(props: {
  node: CanvasViewNode;
  onPrompt: (id: string, v: string) => void;
  onParams: (id: string, patch: Partial<StudioNodeParams>) => void;
  onRun: (id: string) => void;
  onClose: () => void;
}) {
  const { node } = props;
  const p = node.params;
  /** 已选参考图。节点里只存工作区相对路径，预览时拼 laji-media:// 地址。 */
  const refs = p.refPaths;
  const [picking, setPicking] = useState(false);
  /** 正在放大看的素材；null 表示没开预览。 */
  const [zoom, setZoom] = useState<string | null>(null);
  /** 上传被拒 / 拷贝失败的原因，选完就显示。 */
  const [uploadErr, setUploadErr] = useState<string | null>(null);

  const addRefs = async () => {
    if (picking) return;
    setPicking(true);
    setUploadErr(null);
    try {
      const res = await pickStudioUpload(ACCEPT_OF_KIND[node.kind]);
      if (res.items.length > 0) {
        props.onParams(node.id, { refPaths: [...p.refPaths, ...res.items.map((i) => i.rel)] });
      }
      if (res.failed.length > 0) setUploadErr(res.failed[0]?.error ?? "这个文件收不了");
    } finally {
      setPicking(false);
    }
  };
  const timed = node.kind === "video" || node.kind === "audio";
  const [pop, setPop] = useState<null | { which: "model" | "ref" | "spec"; anchor: DOMRect }>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  /** 弹框在屏幕层的最终位置；弹框挂在 body 上，不受画布 transform / overflow 影响。 */
  const [popPos, setPopPos] = useState<{ left: number; top: number; maxHeight?: number } | null>(null);
  /** 卡片的真实高度：撑着面板贴上去，不靠 NODE_BOX 占的估算值。 */
  const [hostH, setHostH] = useState<number | null>(null);

  // 弹框只有点自己才会收：点面板其它地方、点画布、按 Esc 都得能关。
  useEffect(() => {
    if (!pop) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (popRef.current?.contains(target)) return;
      setPop(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPop(null);
    };
    /* 弹框是屏幕坐标，画布一滚/窗口一缩就过期，直接收掉 */
    const onMove = (e: Event) => {
      if (popRef.current && e.target instanceof Node && popRef.current.contains(e.target)) return;
      setPop(null);
    };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("wheel", onMove, { passive: true });
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("wheel", onMove);
      window.removeEventListener("resize", onMove);
    };
  }, [pop]);

  /* 先量自然尺寸再定位置：向下能放下就向下，否则翻上，两边都放不下就限高自己滚。 */
  useLayoutEffect(() => {
    const el = popRef.current;
    if (!pop || !el) {
      setPopPos(null);
      return;
    }
    const r = pop.anchor;
    /* 量之前先清掉上一次的限高，否则量到的是被裁剪后的高度 */
    el.style.maxHeight = "";
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(8, Math.min(r.left, vw - w - 8));
    const below = vh - r.bottom - 8;
    const above = r.top - 8;
    if (h <= below + 8) {
      setPopPos({ left, top: r.bottom + 6 });
      return;
    }
    if (h <= above + 8) {
      setPopPos({ left, top: Math.max(8, r.top - h - 6) });
      return;
    }
    const room = Math.max(160, Math.max(below, above) - 8);
    setPopPos({ left, top: above > below ? Math.max(8, r.top - room - 6) : r.bottom + 6, maxHeight: room });
  }, [pop]);

  useLayoutEffect(() => {
    const el = document.querySelector<HTMLElement>(`.st-cv-node[data-nid="${node.id}"]`);
    if (!el) {
      setHostH(null);
      return;
    }
    setHostH(el.offsetHeight);
  }, [node.id, node.kind, node.prompt, node.status, node.relPath, node.error]);

  const [peek, setPeek] = useState<string | null>(null);
  const peekTimer = useRef<number | null>(null);
  const peekIn = (rel: string) => {
    if (rel === "") return;
    if (peekTimer.current !== null) window.clearTimeout(peekTimer.current);
    peekTimer.current = window.setTimeout(() => setPeek(rel), 200);
  };
  const peekOut = () => {
    if (peekTimer.current !== null) window.clearTimeout(peekTimer.current);
    peekTimer.current = null;
    setPeek(null);
  };
  useEffect(
    () => () => {
      if (peekTimer.current !== null) window.clearTimeout(peekTimer.current);
    },
    [],
  );

  const toggle = (which: "model" | "ref" | "spec", anchor: DOMRect) =>
    setPop((cur) => (cur && cur.which === which ? null : { which, anchor }));  const specText = `${p.res} · ${p.dr === "标准" ? "" : `${p.dr} · `}${timed ? `${p.dur}s · ` : ""}${p.ratio} · ×${p.n}`;

  // 参考位能不能摆、能摆几个，全看所选模型自己的能力表；音频节点还没有任何模型。
  const refCaps = node.kind === "audio" ? null : studioRefCaps(p.model);
  const refFull = refCaps !== null && refs.length >= refCaps.max;

  return (
    <div
      ref={rootRef}
      className={`st-cv-composer is-${node.kind}`}
      style={{ left: node.x, top: node.y + (hostH ?? NODE_BOX[node.kind].h) + 8 }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <header className="st-cv-composer-head">
        <span className={`st-cv-composer-thumb is-${node.kind}`}>
          {/* 悬停 200ms 出大预览：踏过去改主意就取消，免得一路闪。 */}
          {peek ? (
            <span className="st-cv-composer-peek">
              <MediaPeek rel={peek} />
            </span>
          ) : null}
          {/* 产物和参考都收在这一个框里：有产物显示产物，否则按 1–4 张铺网格。 */}
          {node.relPath !== undefined ? (
            <button
              type="button"
              className="st-thumb-open st-cv-composer-fill"
              title="预览生成结果"
              onPointerEnter={() => peekIn(node.relPath ?? "")}
              onPointerLeave={peekOut}
              onClick={() => setZoom(node.relPath ?? null)}
            >
              <RefThumb rel={node.relPath} />
            </button>
          ) : refs.length > 0 ? (
            <span className="st-cv-composer-grid" data-n={Math.min(refs.length, 4)}>
              {refs.slice(0, 4).map((rel, i) => (
                <span key={rel + String(i)} className="st-cv-composer-cell">
                  <button
                    type="button"
                    className="st-thumb-open"
                    title="点击预览"
                    onPointerEnter={() => peekIn(rel)}
                    onPointerLeave={peekOut}
                    onClick={() => setZoom(rel)}
                  >
                    <RefThumb rel={rel} />
                  </button>
                  <button
                    type="button"
                    className="st-cv-composer-cell-x"
                    title="移除这张参考"
                    onClick={() => props.onParams(node.id, { refPaths: refs.filter((_, j) => j !== i) })}
                  >
                    ×
                  </button>
                </span>
              ))}
            </span>
          ) : null}
          {/* 模型不吃参考就不摆这个 +，不然点了也只会拿到一句拒绝。 */}
          {refCaps === null ? null : (
            <button
              type="button"
              className="st-cv-composer-thumb-add"
              title={refFull ? `这个模型最多 ${refCaps.max} 张参考图` : ACCEPT_HINT[ACCEPT_OF_KIND[node.kind]]}
              disabled={picking || refFull}
              onClick={() => void addRefs()}
            >
              +
            </button>
          )}
        </span>
        <span className="st-cv-composer-title">
          {CANVAS_KIND_LABEL[node.kind]}
          <span className="st-cv-composer-sub">
            {node.status === "running" ? "生成中…" : node.status === "done" ? "已生成" : "待生成"}
          </span>
        </span>
        <button type="button" className="st-cv-composer-x" title="收起" onClick={props.onClose}>
          ×
        </button>
      </header>

      {/* 视频节点也能选视频，但生成这侧目前只发图片；不说明的话用户会以为它当参考了。 */}
      {refs.some((rel) => mediaKindOfRel(rel) !== "image") ? (
        <p className="st-cv-composer-note">视频/音频先存在这里，生成时只用图片当首帧或参考图。</p>
      ) : null}

      <textarea
        className="st-cv-composer-input"
        value={node.prompt}
        rows={2}
        placeholder={node.kind === "text" ? "写点什么…" : "描述这一格要生成什么"}
        onChange={(e) => props.onPrompt(node.id, e.target.value)}
      />

      {node.status === "failed" && node.error ? <p className="st-cv-composer-err">{node.error}</p> : null}
      {uploadErr ? <p className="st-cv-composer-err">{uploadErr}</p> : null}
      {zoom ? <MediaLightbox rel={zoom} onClose={() => setZoom(null)} /> : null}

      <footer className="st-cv-composer-foot">
        <Chip
          spark
          title="模型"
          text={MODEL_LABELS[p.model] ?? p.model}
          open={pop?.which === "model"}
          onToggle={(rect) => toggle("model", rect)}
        />
        <Chip title="参考模式" text={p.ref} open={pop?.which === "ref"} onToggle={(rect) => toggle("ref", rect)} />
        <Chip
          title="分辨率 · 时长 · 比例 · 数量"
          text={specText}
          open={pop?.which === "spec"}
          onToggle={(rect) => toggle("spec", rect)}
        />

        <span className="st-cv-composer-gap" />

        <button
          type="button"
          className="st-cv-composer-ico"
          title="清空重写"
          onClick={() => props.onPrompt(node.id, "")}
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
            <path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7M13.4 2.6v2.6h-2.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button
          type="button"
          className="st-cv-composer-run"
          disabled={node.status === "running" || node.prompt.trim() === ""}
          title="生成这一格"
          onClick={() => props.onRun(node.id)}
        >
          {node.status === "running" ? "生成中" : "生成"}
        </button>

        {/* 弹框挂在 body 上：留在 world 里就一定会被画布的 overflow 切掉。 */}
        {pop
          ? createPortal(
              <div
                ref={popRef}
                className={`st-cv-composer-pop is-${pop.which === "spec" ? "spec" : "list"}`}
                style={{
                  left: popPos?.left ?? pop.anchor.left,
                  top: popPos?.top ?? pop.anchor.bottom + 6,
                  maxHeight: popPos?.maxHeight,
                  overflowY: popPos?.maxHeight ? "auto" : undefined,
                }}
                onPointerDown={(e) => e.stopPropagation()}
              >
            {pop.which === "model" ? (
              node.kind === "audio" ? (
                <div className="st-pop-empty">暂无支持音频生成的模型</div>
              ) : (
                <OptList
                  options={node.kind === "image" ? COMPOSER_IMAGE_MODELS : COMPOSER_VIDEO_MODELS}
                  labels={MODEL_LABELS}
                  value={p.model}
                  onPick={(v) => props.onParams(node.id, { model: v })}
                />
              )
            ) : null}
            {pop.which === "ref" ? (
              <OptList options={COMPOSER_REFS} value={p.ref} onPick={(v) => props.onParams(node.id, { ref: v })} />
            ) : null}
            {pop.which === "spec" ? (
              <SpecPanel
                value={p}
                onChange={(patch) => props.onParams(node.id, patch)}
                timed={timed && node.kind !== "image"}
                drOptions={COMPOSER_DR}
              />
            ) : null}
              </div>,
              document.body,
            )
          : null}
      </footer>
    </div>
  );
}

/** 画布节点在渲染层的样子（store 里的定义 + 参数）。 */
export interface CanvasViewNode {
  id: string;
  kind: CanvasNodeKind;
  prompt: string;
  params: StudioNodeParams;
  x: number;
  y: number;
  status: string;
  relPath?: string;
  error?: string;
}

export function CanvasView({
  nodes,
  edges,
  onAddNode,
  onMoveNode,
  onPromptNode,
  onParamsNode,
  onRunNode,
  onRemoveNode,
  onLinkNodes,
  onUnlinkNodes,
  projectName,
}: {
  /** 当前画布名，顶栏显示。空 = 还没落过盘。 */
  projectName?: string;
  nodes: readonly CanvasViewNode[];
  edges: readonly { from: string; to: string }[];
  /** 新建节点：返回新节点 id，调用方用它聚焦。 */
  onAddNode: (input: { kind: CanvasNodeKind; prompt: string; x: number; y: number; params?: Partial<StudioNodeParams> }) => string;
  onMoveNode: (id: string, x: number, y: number) => void;
  onPromptNode: (id: string, prompt: string) => void;
  onParamsNode: (id: string, patch: Partial<StudioNodeParams>) => void;
  onRunNode: (id: string) => void;
  onRemoveNode: (id: string) => void;
  onLinkNodes: (from: string, to: string) => void;
  onUnlinkNodes: (from: string, to: string) => void;
}) {
  const [entered, setEntered] = useState(nodes.length > 0);
  /* 编辑区被清空（侧栏「画布」开新画布 / 最后一格删掉）时退回欢迎页，
     否则会停在一张空白画板上，看着像画布坏了。 */
  useEffect(() => {
    if (nodes.length === 0) setEntered(false);
  }, [nodes.length]);
  /** 刚存过的那一下：顶栏闪一句「已保存」，否则按了 Ctrl+S 没任何反应。 */
  const [savedFlash, setSavedFlash] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      if (saveCurrentCanvas() === null) return;
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 1600);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [tool, setTool] = useState("select");
  const [draft, setDraft] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  /** 视口变换：画布要能放大缩小、能拖动，所以节点坐标全存在世界坐标系里。 */
  const [view, setView] = useState({ x: 48, y: 48, k: 1 });
  const gridRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ id: string; ox: number; oy: number } | null>(null);
  const panRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);

  const byId = new Map(nodes.map((n) => [n.id, n]));

  /**
   * 卡片的真实尺寸（世界像素）。NODE_BOX 只是佔位估算，文本卡片随行数变高、图片卡片按比例
   * 变矮，拿估算值当连线锚点会把线接到卡片外面。
   */
  const [boxes, setBoxes] = useState<Record<string, { w: number; h: number }>>({});
  const boxOf = (n: { id: string; kind: CanvasNodeKind }) => boxes[n.id] ?? NODE_BOX[n.kind];

  useLayoutEffect(() => {
    const root = gridRef.current;
    if (!root) return;
    let changed = false;
    const next: Record<string, { w: number; h: number }> = {};
    for (const n of nodes) {
      const el = root.querySelector<HTMLElement>(`.st-cv-node[data-nid="${n.id}"]`);
      if (!el) continue;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w === 0 || h === 0) continue;
      next[n.id] = { w, h };
      const prev = boxes[n.id];
      if (!prev || prev.w !== w || prev.h !== h) changed = true;
    }
    if (changed || Object.keys(next).length !== Object.keys(boxes).length) setBoxes(next);
  }, [nodes, boxes]);

  /**
   * 两个卡片之间的连线几何：左边的从右边缘出发、右边的从左边缘收。
   * 锚点用真实尺寸，所以线是贴在卡片边上而不是估算高度的中点。
   */
  const edgePath = (
    p: { id: string; kind: CanvasNodeKind; x: number; y: number },
    q: { id: string; kind: CanvasNodeKind; x: number; y: number },
  ) => {
    const pb = boxOf(p);
    const qb = boxOf(q);
    const rev = q.x + qb.w / 2 < p.x + pb.w / 2;
    const from = rev ? q : p;
    const to = rev ? p : q;
    const fb = rev ? qb : pb;
    const tb = rev ? pb : qb;
    const sx = from.x + fb.w;
    const sy = from.y + fb.h / 2;
    const tx = to.x;
    const ty = to.y + tb.h / 2;
    const gap = tx - sx;
    const dx = (gap >= 0 ? 1 : -1) * Math.max(48, Math.abs(gap) * 0.5);
    return {
      d: `M${sx} ${sy} C${sx + dx} ${sy} ${tx - dx} ${ty} ${tx} ${ty}`,
      mx: (sx + tx) / 2,
      my: (sy + ty) / 2,
    };
  };

  /** 屏幕坐标 → 画布世界坐标（考虑平移与缩放）。 */
  const toWorld = (clientX: number, clientY: number) => {
    const rect = gridRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: (clientX - rect.left - view.x) / view.k,
      y: (clientY - rect.top - view.y) / view.k,
    };
  };

  /** 以视口里某一点为不动点缩放，像 Figma / 即梦那样。 */
  const zoomAt = (nextK: number, clientX: number, clientY: number) => {
    const rect = gridRef.current?.getBoundingClientRect();
    const k = Math.min(4, Math.max(0.1, nextK));
    if (!rect) return;
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    setView((v) => ({
      k,
      x: px - ((px - v.x) / v.k) * k,
      y: py - ((py - v.y) / v.k) * k,
    }));
  };

  const zoomStep = (dir: 1 | -1) => {
    const rect = gridRef.current?.getBoundingClientRect();
    if (!rect) return;
    zoomAt(view.k * (dir > 0 ? 1.2 : 1 / 1.2), rect.left + rect.width / 2, rect.top + rect.height / 2);
  };

  /** 适应内容：节点被缩放到找不到时，一键回到全部节点的包围盒。 */
  const fitView = () => {
    const rect = gridRef.current?.getBoundingClientRect();
    if (!rect || nodes.length === 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      const b = NODE_BOX[n.kind];
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + b.w);
      maxY = Math.max(maxY, n.y + b.h);
    }
    const pad = 60;
    const k = Math.min(1, Math.max(0.1, Math.min((rect.width - pad * 2) / (maxX - minX || 1), (rect.height - pad * 2) / (maxY - minY || 1))));
    setView({ k, x: (rect.width - (maxX - minX) * k) / 2 - minX * k, y: (rect.height - (maxY - minY) * k) / 2 - minY * k });
  };

  /** 画布工具栏的「上传」：选图后就地建一个 image 节点，图作为它的参考。 */
  const uploadToCanvas = async () => {
    const res = await pickStudioUpload("image");
    if (res.items.length === 0) return;
    const rect = gridRef.current?.getBoundingClientRect();
    const center =
      rect === undefined || rect === null
        ? { x: 80, y: 80 }
        : toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const id = onAddNode({
      kind: "image",
      prompt: "",
      x: Math.round(center.x - 90),
      y: Math.round(center.y - 60),
      params: { refPaths: res.items.map((i) => i.rel) },
    });
    setSelected(id);
  };

  /** 新节点可能落到视口外：自动平移一下，不然“点了没反应”。 */
  const ensureVisible = (x: number, y: number, w: number) => {
    const rect = gridRef.current?.getBoundingClientRect();
    if (!rect) return;
    setView((v) => {
      let nx = v.x;
      let ny = v.y;
      const right = (x + w) * v.k + v.x;
      if (right > rect.width - 40) nx = rect.width - 40 - (x + w) * v.k;
      const left = x * v.k + v.x;
      if (left < 40) nx = 40 - x * v.k;
      const bottom = (y + 240) * v.k + v.y;
      if (bottom > rect.height - 40) ny = rect.height - 40 - (y + 240) * v.k;
      const top = y * v.k + v.y;
      if (top < 40) ny = 40 - y * v.k;
      return { ...v, x: nx, y: ny };
    });
  };

  /**
   * 滚轮：裸滚轮上下平移，Shift + 滚轮左右平移，Ctrl/⌘ + 滚轮缩放。
   * 触控板双指捏合在 Chromium 里也带 ctrlKey，所以捏合缩放同样走这条分支。
   */
  useEffect(() => {
    const el = gridRef.current;
    if (!el || !entered) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = el.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        // 捏合的 deltaY 很小，按固定倍数乘会让缩放几乎没有手感，所以用连续比例。
        const factor = Math.min(1.25, Math.max(0.8, 1 - e.deltaY * 0.0015));
        setView((v) => {
          const k = Math.min(4, Math.max(0.1, v.k * factor));
          return { k, x: px - ((px - v.x) / v.k) * k, y: py - ((py - v.y) / v.k) * k };
        });
        return;
      }
      if (e.shiftKey) {
        setView((v) => ({ ...v, x: v.x - e.deltaY }));
        return;
      }
      setView((v) => ({ ...v, y: v.y - e.deltaY }));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [entered]);

  /** 视口尺寸：判断「当前视窗里有没有节点」要用到。 */
  const [vp, setVp] = useState({ w: 900, h: 600 });

  useEffect(() => {
    const el = gridRef.current;
    if (!el || !entered) return;
    const read = () => setVp({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [entered]);

  /** 视口里一个节点都看不到时，给一条回到节点区域的入口。 */
  const hasVisibleNode = nodes.some((n) => {
    const b = NODE_BOX[n.kind];
    const left = n.x * view.k + view.x;
    const top = n.y * view.k + view.y;
    return left < vp.w && left + b.w * view.k > 0 && top < vp.h && top + b.h * view.k > 0;
  });

  const submitBrief = () => {
    const text = draft.trim();
    if (text === "") return;
    setDraft("");
    setSkillOpen(false);
    seedCanvas(text, cvRefs.map((r) => r.rel));
    setEntered(true);
  };

  /** 落地页要先攒的参考素材：贴在输入卡里，发送时挂到每个图片节点上。 */
  const [cvRefs, setCvRefs] = useState<StudioUploadItem[]>([]);
  const [cvDrop, setCvDrop] = useState(false);
  const [skillKey, setSkillKey] = useState("");
  const [skillOpen, setSkillOpen] = useState(false);

  const addCvRefs = async () => {
    const res = await pickStudioUpload("all");
    if (res.items.length === 0) return;
    setCvRefs((prev) => {
      const seen = new Set(prev.map((x) => x.rel));
      return [...prev, ...res.items.filter((x) => !seen.has(x.rel))];
    });
  };

  const dropCvFiles = async (files: readonly File[]) => {
    if (files.length === 0) return;
    const res = await importStudioFiles(files, "all");
    if (res.items.length === 0) return;
    setCvRefs((prev) => {
      const seen = new Set(prev.map((x) => x.rel));
      return [...prev, ...res.items.filter((x) => !seen.has(x.rel))];
    });
  };

  /**
   * 一句话 / 一段剧本 → 一张画布。
   *
   * 能算准的部分当场算：按行、句号、分号、镜号切镜头，每镜给「图 → 片」两格，
   * 镜与镜串起来；说了 `@谁` 就把主体写进每一镜的提示词。
   * 拆不出多镜时，就先落一格想法再接连。
   */
  const seedCanvas = (brief: string, refs: readonly string[]) => {
    const subjectHits = brief.match(/@[^\s@，。、,:：;；]{1,16}/g) ?? [];
    const subject = subjectHits.map((m) => m.slice(1));
    const body = brief.replace(/@[^\s@，。、,:：;；]{1,16}/g, " ").replace(/\s+/g, " ").trim();
    if (body === "" && subject.length === 0) return;

    const skill = skillKey === "" ? undefined : TPL_COPY[skillKey] ?? TPL_COPY.story;
    const withSubject = (text: string) => (subject.length === 0 ? text : `主体：${subject.join("、")}。${text}`);
    const beats = beatsOf(body).slice(0, 5);
    const shots = beats.length === 0 ? [body] : beats;
    const head = [skill === undefined ? "" : `${skill.title}：${skill.story}`, subject.length === 0 ? "" : `主体：${subject.join("、")}`]
      .filter((x) => x !== "")
      .join("；");

    const imgX = 96 + NODE_BOX.text.w + 110;
    const vidX = imgX + NODE_BOX.image.w + 110;
    const stepY = Math.max(NODE_BOX.image.h, NODE_BOX.video.h) + 90;

    let prev: string | null = null;
    if (head !== "" || shots.length > 1) {
      prev = onAddNode({ kind: "text", prompt: head === "" ? `${body}（拆成 ${shots.length} 镜）` : head, x: 96, y: 96 });
    }
    shots.forEach((shot, i) => {
      const y = 96 + i * stepY;
      const imgId = onAddNode({
        kind: "image",
        prompt: withSubject(shot),
        x: prev === null ? 96 : imgX,
        y,
        ...(refs.length > 0 ? { params: { refPaths: [...refs] } } : {}),
      });
      if (prev !== null) onLinkNodes(prev, imgId);
      const vidId = onAddNode({
        kind: "video",
        prompt: withSubject(shot),
        x: prev === null ? 96 + NODE_BOX.text.w + 110 : vidX,
        y,
      });
      onLinkNodes(imgId, vidId);
      prev = vidId;
    });
    ensureVisible(96, 96, NODE_BOX.text.w);
  };

  /**
   * 左栏放节点：有选中节点就接在它右边并连一条线（这就是「先加图再加视频」的做法），
   * 没选中就丢到视口中心。
   */
  const placeNode = (kind: CanvasNodeKind) => {
    const rect = gridRef.current?.getBoundingClientRect();
    const anchor = selected ? byId.get(selected) : undefined;
    if (anchor) {
      const gap = NODE_BOX[anchor.kind].w + 90;
      const id = onAddNode({ kind, prompt: "", x: anchor.x + gap, y: anchor.y });
      onLinkNodes(anchor.id, id);
      setSelected(id);
      ensureVisible(anchor.x + gap, anchor.y, NODE_BOX[kind].w);
      return;
    }
    const cx = rect ? (rect.width / 2 - view.x) / view.k : 300;
    const cy = rect ? (rect.height / 2 - view.y) / view.k : 300;
    const nx = Math.round(cx - NODE_BOX[kind].w / 2);
    const ny = Math.round(cy - NODE_BOX[kind].h / 2);
    setSelected(onAddNode({ kind, prompt: "", x: nx, y: ny }));
    ensureVisible(nx, ny, NODE_BOX[kind].w);
  };

  /** 连线中点的 + 号：在 from 与 to 之间插一个节点，上游接到新节点。 */
  const insertBetween = (from: string, to: string) => {
    const a = byId.get(from);
    const b = byId.get(to);
    if (!a || !b) return;
    const kind: CanvasNodeKind = a.kind === "image" ? "video" : "image";
    const x = Math.round((a.x + NODE_BOX[a.kind].w / 2 + b.x) / 2) - Math.round(NODE_BOX[kind].w / 2);
    const y = Math.round((a.y + b.y) / 2);
    const id = onAddNode({ kind, prompt: "", x, y });
    onUnlinkNodes(from, to);
    onLinkNodes(from, id);
    onLinkNodes(id, to);
    setSelected(id);
    ensureVisible(x, y, NODE_BOX[kind].w);
  };

  const [addMenu, setAddMenu] = useState<{ nodeId: string; side: "l" | "r" } | null>(null);
  const [linkDraft, setLinkDraft] = useState<{ nodeId: string; side: "l" | "r"; x: number; y: number } | null>(
    null,
  );
  const linkRef = useRef<{ nodeId: string; side: "l" | "r"; sx: number; sy: number; moved: boolean } | null>(
    null,
  );
  /** 鼠标正悬在哪条线上（`from>to`）：只给那一条露删除按钮，否则满屏剪刀。 */
  const [hotEdge, setHotEdge] = useState<string | null>(null);
  /** 拖线时指针下的卡片：给个将被接上的提示，松手前就知道会连到谁。 */
  const [linkOver, setLinkOver] = useState<string | null>(null);

  /** 两侧 + 选中后：贴在锚点同侧放新节点，并按侧定方向（右是下游、左是上游）。 */
  const placeAdjacent = (nodeId: string, side: "l" | "r", kind: CanvasNodeKind) => {
    const anchor = byId.get(nodeId);
    if (!anchor) return;
    const ab = boxOf(anchor);
    const box = NODE_BOX[kind];
    const gap = 90;
    const x = Math.round(side === "r" ? anchor.x + ab.w + gap : anchor.x - box.w - gap);
    const y = Math.round(anchor.y + ab.h / 2 - box.h / 2);
    const id = onAddNode({ kind, prompt: "", x, y });
    if (side === "r") onLinkNodes(anchor.id, id);
    else onLinkNodes(id, anchor.id);
    setSelected(id);
    ensureVisible(x, y, box.w);
  };

  /**
   * 两侧 + 的双重身份：按住不动就是点开菜单，拖出去就是拉一条线。
   * pointerdown 就接管，up 时按移动距离决定走哪边，不用两个控件。
   */
  const startLink = (e: React.PointerEvent<HTMLElement>, nodeId: string, side: "l" | "r") => {
    e.stopPropagation();
    const w = toWorld(e.clientX, e.clientY);
    linkRef.current = { nodeId, side, sx: e.clientX, sy: e.clientY, moved: false };
    setAddMenu(null);
    setLinkDraft({ nodeId, side, x: w.x, y: w.y });
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const startDrag = (e: React.PointerEvent<HTMLElement>, node: { id: string; x: number; y: number }) => {
    const t = e.target as HTMLElement;
    if (t.closest("button, textarea, input, a")) return;
    const w = toWorld(e.clientX, e.clientY);
    dragRef.current = { id: node.id, ox: w.x - node.x, oy: w.y - node.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const link = linkRef.current;
    if (link) {
      if (Math.abs(e.clientX - link.sx) > 3 || Math.abs(e.clientY - link.sy) > 3) link.moved = true;
      const w = toWorld(e.clientX, e.clientY);
      setLinkDraft({ nodeId: link.nodeId, side: link.side, x: w.x, y: w.y });
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      const over = el?.closest("[data-nid]")?.getAttribute("data-nid") ?? null;
      setLinkOver(over && over !== link.nodeId ? over : null);
      return;
    }
    const pan = panRef.current;
    if (pan) {
      const dx = e.clientX - pan.sx;
      const dy = e.clientY - pan.sy;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) pan.moved = true;
      setView((v) => ({ ...v, x: pan.ox + dx, y: pan.oy + dy }));
      return;
    }
    const drag = dragRef.current;
    if (!drag) return;
    const w = toWorld(e.clientX, e.clientY);
    onMoveNode(drag.id, Math.round(w.x - drag.ox), Math.round(w.y - drag.oy));
  };

  /** 空白处按住就能拖画布：不用先切工具，和即梦一样。 */
  const startPan = (e: React.PointerEvent<HTMLElement>) => {
    const t = e.target as HTMLElement;
    if (t.closest(".st-cv-node, .st-cv-zoom, .st-cv-ai, .st-cv-link-tools, .st-cv-add-menu")) return;
    setAddMenu(null);
    setHotEdge(null);
    panRef.current = { sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  /**
   * 拉线松手：落在别的节点上就接上，谁指谁按左右位置定（左的在先），
   * 落在空白处就当没拉过——不弹菜单，免得拖到一半松手就冒出来。
   */
  const handlePointerUp = (e: React.PointerEvent<HTMLElement>) => {
    dragRef.current = null;
    panRef.current = null;
    const link = linkRef.current;
    linkRef.current = null;
    if (!link) return;
    setLinkDraft(null);
    setLinkOver(null);
    if (!link.moved) {
      setAddMenu({ nodeId: link.nodeId, side: link.side });
      return;
    }
    const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
    const targetId = el?.closest("[data-nid]")?.getAttribute("data-nid") ?? undefined;
    if (!targetId || targetId === link.nodeId) return;
    /* 不按左右猜方向：从哪张卡拖出去就是哪张卡指向目标，渲染时再自己找最近的边 */
    onLinkNodes(link.nodeId, targetId);
  };

  const handlePointerCancel = () => {
    dragRef.current = null;
    panRef.current = null;
    linkRef.current = null;
    setLinkDraft(null);
    setLinkOver(null);
  };

  // 画上已经有东西就直接看到东西：从资产页点开的画布不该又弹欢迎页。
  if (!entered && nodes.length === 0) {
    return (
      <div className="st-cv-home">
        <h1 className="st-cv-title">用画布，即刻造梦</h1>

        <button type="button" className="st-cv-new" onClick={() => setEntered(true)}>
          <span className="st-cv-plus">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M12 5v14M5 12h14" strokeLinecap="round" />
            </svg>
          </span>
          <span className="st-cv-new-label">新建画布</span>
        </button>

        <div
          className={`st-cv-cf${cvDrop ? " is-drop" : ""}`.trim()}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData?.files ?? []);
            if (files.length === 0) return;
            e.preventDefault();
            void dropCvFiles(files);
          }}
          onDragOver={(e) => {
            if (!Array.from(e.dataTransfer.types).includes("Files")) return;
            e.preventDefault();
            setCvDrop(true);
          }}
          onDragLeave={() => setCvDrop(false)}
          onDrop={(e) => {
            const files = Array.from(e.dataTransfer.files);
            setCvDrop(false);
            if (files.length === 0) return;
            e.preventDefault();
            void dropCvFiles(files);
          }}
        >
          {cvRefs.length > 0 ? (
            <div className="st-cv-cf-refs">
              {cvRefs.map((r) => (
                <button
                  key={r.rel}
                  type="button"
                  className="st-cv-cf-ref"
                  title={`${r.name} · 点一下就不再带上`}
                  onClick={() => setCvRefs((prev) => prev.filter((x) => x.rel !== r.rel))}
                >
                  <RefThumb rel={r.rel} />
                  <em>×</em>
                </button>
              ))}
            </div>
          ) : null}
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submitBrief();
              }
            }}
            rows={2}
            placeholder="说清要拍什么：一句想法、一段剧本、几个镜头都行；贴参考图、/ 用技能、@ 指定主体，发送后直接排出一整张画布"
          />
          <div className="st-cv-cf-bar">
            <button
              type="button"
              className="st-cv-cf-pill"
              title="选参考素材（也可以直接粘贴或拖进这个框）"
              onClick={() => void addCvRefs()}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                <rect x="2.4" y="2.4" width="4.2" height="4.2" rx="1.1" />
                <rect x="9.4" y="2.4" width="4.2" height="4.2" rx="1.1" />
                <rect x="2.4" y="9.4" width="4.2" height="4.2" rx="1.1" />
                <path d="M11.5 9.2v5M9 11.7h5" strokeLinecap="round" />
              </svg>
              参考
            </button>
            <div className="st-cv-cf-menu">
              <button
                type="button"
                className={`st-cv-cf-pill${skillKey === "" ? "" : " is-on"}`}
                title="用技能：选一个，风格和要求会写进画布第一格"
                onClick={(e) => {
                  e.stopPropagation();
                  setSkillOpen((v) => !v);
                }}
              >
                / {skillKey === "" ? "技能" : (TPL_COPY[skillKey]?.title ?? skillKey)}
              </button>
              {skillOpen ? (
                <div className="st-cv-cf-pop">
                  {ALL_SKILLS_GRID.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className={`st-cv-cf-opt${skillKey === item.key ? " is-on" : ""}`}
                      onClick={() => {
                        setSkillKey((cur) => (cur === item.key ? "" : item.key));
                        setSkillOpen(false);
                      }}
                    >
                      <b>{item.title}</b>
                      <i>{item.sub}</i>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="st-cv-cf-pill"
              title="先打一个 @，后面写名字：画布里每一镜都会带上这个主体"
              onClick={() => setDraft((d) => (d === "" || d.endsWith(" ") ? `${d}@` : `${d} @`))}
            >
              @ 主体
            </button>
            <span className="st-cv-cf-hint">
              {draft.trim() === "" ? "自动排节点与连线" : `${beatsOf(draft.trim()).length || 1} 镜 · 自动排节点与连线`}
            </span>
            <button
              type="button"
              className={`st-cv-send ${draft.trim() ? "is-ready" : ""}`}
              title="生成画布"
              onClick={submitBrief}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9">
                <path d="M8 12.5v-9M4.2 7.2 8 3.5l3.8 3.7" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
        </div>

        <section className="st-cv-features">
          <h3>亮点功能</h3>
          <div className="st-cv-feature-grid">
            {CANVAS_FEATURES.map((f) => (
              <button
                key={f.title}
                type="button"
                className="st-cv-feature"
                onClick={() => {
                  setEntered(true);
                  seedCanvas(`${f.title}：${f.desc}`, cvRefs.map((r) => r.rel));
                }}
              >
                <span className="st-cv-thumb" style={{ background: f.tint }} />
                <span className="st-cv-feature-title">{f.title}</span>
                <span className="st-cv-feature-desc">{f.desc}</span>
              </button>
            ))}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="st-cv-board-view">
      <header className="st-cv-top">
        <button type="button" className="st-cv-proj" onClick={() => setEntered(false)}>
          {projectName !== undefined && projectName !== "" ? projectName : "未命名项目"}
          <svg className="st-caret-svg" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M3 4.5l3 3 3-3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <span className="st-cv-div" />
        <button type="button" className="st-cv-asset">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="2.4" y="3.2" width="4.4" height="4.4" rx="1" />
            <rect x="9.2" y="3.2" width="4.4" height="4.4" rx="1" />
            <rect x="2.4" y="8.4" width="4.4" height="4.4" rx="1" />
            <rect x="9.2" y="8.4" width="4.4" height="4.4" rx="1" />
          </svg>
          资产管理
        </button>
        {savedFlash ? <span className="st-cv-saved">已保存</span> : null}
      </header>

      <div className="st-cv-stage">
        <aside className="st-cv-tools" aria-label="画布工具">
          {KIND_TOOLS.map((t) => (
            <button
              key={t.kind}
              type="button"
              className={`st-cv-tool is-kind is-${t.kind}`}
              title={`添加${CANVAS_KIND_LABEL[t.kind]}节点`}
              onClick={() => placeNode(t.kind)}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d={t.d} strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span>{CANVAS_KIND_LABEL[t.kind]}</span>
            </button>
          ))}
          <span className="st-cv-tool-gap" />
          {CANVAS_TOOLS.filter((t) => t.key === "timeline" || t.key === "more" || t.key === "assets" || t.key === "upload").map((t) => (
            <button
              key={t.key}
              type="button"
              className={`st-cv-tool ${t.key === "more" ? "is-more" : ""}`}
              onClick={() => (t.key === "upload" ? void uploadToCanvas() : setTool(t.key))}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d={t.d} strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span>{t.label}</span>
            </button>
          ))}
        </aside>

        <div
          className="st-cv-grid"
          ref={gridRef}
          style={{
            backgroundSize: `${24 * view.k}px ${24 * view.k}px`,
            backgroundPosition: `${view.x}px ${view.y}px`,
          }}
          onDoubleClick={(e) => {
            const t = e.target as HTMLElement;
            if (t.closest(".st-cv-node, .st-cv-zoom, .st-cv-ai, .st-cv-link-tools, .st-cv-add-menu")) return;
            const w = toWorld(e.clientX, e.clientY);
            setSelected(null);
            onAddNode({ kind: "text", prompt: "", x: Math.round(w.x - 30), y: Math.round(w.y - 20) });
          }}
          onPointerDown={startPan}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
        >
          <div
            className="st-cv-world"
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}
          >
          {/* 连线层：覆盖负坐标，画布是无限大的 */}
          <svg
            className="st-cv-links"
            width={16000}
            height={12000}
            viewBox="-4000 -4000 16000 12000"
            style={{ left: -4000, top: -4000 }}
          >
            {edges.map((e) => {
              const a = byId.get(e.from);
              const b = byId.get(e.to);
              if (!a || !b) return null;
              const { d } = edgePath(a, b);
              const key = `${e.from}>${e.to}`;
              return (
                <g key={key}>
                  <path d={d} className={selected === e.from || selected === e.to ? "is-on" : ""} />
                  {/* 透明宽命中线：线只有 1.4px，直接 hover 根本抓不住 */}
                  <path
                    d={d}
                    className="is-hit"
                    onPointerEnter={() => setHotEdge(key)}
                    onPointerLeave={() => setHotEdge((cur) => (cur === key ? null : cur))}
                  />
                </g>
              );
            })}
            {linkDraft
              ? (() => {
                  const a = byId.get(linkDraft.nodeId);
                  if (!a) return null;
                  const ab = boxOf(a);
                  const leftward = linkDraft.x < a.x + ab.w / 2;
                  const sx = leftward ? a.x : a.x + ab.w;
                  const sy = a.y + ab.h / 2;
                  const gap = linkDraft.x - sx;
                  const dx = (gap >= 0 ? 1 : -1) * Math.max(40, Math.abs(gap) * 0.5);
                  const d = `M${sx} ${sy} C${sx + dx} ${sy} ${linkDraft.x - dx} ${linkDraft.y} ${linkDraft.x} ${linkDraft.y}`;
                  return <path d={d} className="is-temp" />;
                })()
              : null}
          </svg>

          {edges.map((e) => {
            const a = byId.get(e.from);
            const b = byId.get(e.to);
            if (!a || !b) return null;
            const geo = edgePath(a, b);
            const key = `${e.from}>${e.to}`;
            return (
              <span
                key={`tools-${key}`}
                className={`st-cv-link-tools ${hotEdge === key ? "is-hot" : ""}`.trim()}
                style={{ left: geo.mx - 26, top: geo.my - 11 }}
                onPointerEnter={() => setHotEdge(key)}
                onPointerLeave={() => setHotEdge((cur) => (cur === key ? null : cur))}
              >
                <button
                  type="button"
                  className="st-cv-link-plus"
                  title="在这里插入节点"
                  onClick={() => insertBetween(e.from, e.to)}
                >
                  +
                </button>
                <button
                  type="button"
                  className="st-cv-link-del"
                  title="删除这条连线"
                  onClick={() => {
                    setHotEdge(null);
                    onUnlinkNodes(e.from, e.to);
                  }}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path d="M4.4 4.4l7.2 7.2M11.6 4.4l-7.2 7.2" strokeLinecap="round" />
                  </svg>
                </button>
              </span>
            );
          })}

          {addMenu
            ? (() => {
                const n = byId.get(addMenu.nodeId);
                if (!n) return null;
                const nb = boxOf(n);
                const left = Math.round(addMenu.side === "r" ? n.x + nb.w + 24 : n.x - 232);
                const top = Math.round(n.y + nb.h / 2 - 156);
                return (
                  <div
                    className="st-cv-add-menu"
                    style={{ left, top }}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <p className="st-cv-add-menu-t">添加节点</p>
                    {ADD_MENU_ITEMS.map((it) => (
                      <button
                        key={it.label}
                        type="button"
                        className={`st-cv-add-item ${it.kind ? "" : "is-off"}`.trim()}
                        disabled={!it.kind}
                        onClick={() => {
                          if (!it.kind) return;
                          setAddMenu(null);
                          placeAdjacent(addMenu.nodeId, addMenu.side, it.kind);
                        }}
                      >
                        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                          <path d={it.d} strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                        <span>{it.label}</span>
                        {it.hint ? <em>{it.hint}</em> : null}
                      </button>
                    ))}
                  </div>
                );
              })()
            : null}

          {nodes.map((node) => {
            const box = NODE_BOX[node.kind];
            const file = node.relPath ? node.relPath.split("/").pop() : undefined;
            return (
              <article
                key={node.id}
                data-nid={node.id}
                className={`st-cv-node is-${node.kind} is-${node.status} ${selected === node.id ? "is-sel" : ""} ${
                  linkOver === node.id ? "is-drop" : ""
                }`.trim()}
                style={{ left: node.x, top: node.y, width: box.w }}
                onPointerDown={(e) => startDrag(e, node)}
                onClick={() => setSelected(node.id)}
              >
                <span className="st-cv-node-label">{CANVAS_KIND_LABEL[node.kind]}</span>
                <span className={`st-cv-node-dot is-${node.status}`} title={node.status} />

                <button
                  type="button"
                  className="st-cv-node-add is-l"
                  title="添加或拉线到左侧节点"
                  onPointerDown={(e) => startLink(e, node.id, "l")}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M8 3.4v9.2M3.4 8h9.2" strokeLinecap="round" />
                  </svg>
                </button>

                <div className="st-cv-node-frame">
                  {node.kind !== "text" ? (
                    <div className={`st-cv-node-media is-${node.kind}`}>
                      {node.status === "done" && file ? (
                        <>
                          <span className="st-cv-node-file">{file}</span>
                          <span className="st-cv-node-filetag">已生成</span>
                        </>
                      ) : (
                        <>
                          <svg className="st-cv-node-ph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.3">
                            {node.kind === "image" ? (
                              <path d="M4 5h16v14H4zM4 15l5-5 5 5 3-3 3 3" strokeLinejoin="round" />
                            ) : node.kind === "video" ? (
                              <path d="M8 5.5 18.5 12 8 18.5z" strokeLinejoin="round" />
                            ) : node.kind === "audio" ? (
                              <path d="M4 10v4M8 7v10M12 4.5v15M16 8v8M20 10.5v3" strokeLinecap="round" />
                            ) : (
                              <path d="M12 3.6 14.8 9l6 2.2-4.6 4.2-.3 6-3.9-3.4-3.9 3.4-.3-6L3.2 11.2 9.2 9Z" strokeLinejoin="round" />
                            )}
                          </svg>
                          <span className="st-cv-node-hint">
                            {node.status === "running" ? "生成中…" : CANVAS_KIND_LABEL[node.kind]}
                          </span>
                        </>
                      )}
                    </div>
                  ) : null}

                  {node.kind === "text" ? (
                    <p className={`st-cv-node-text ${node.prompt.trim() === "" ? "is-ph" : ""}`}>
                      {node.prompt.trim() === "" ? "写点什么…" : node.prompt}
                    </p>
                  ) : null}

                  {node.status === "failed" && node.error ? <p className="st-cv-node-err">{node.error}</p> : null}

                  {node.kind !== "text" && node.prompt.trim() !== "" ? (
                    <p className="st-cv-node-cap">{node.prompt}</p>
                  ) : null}

                  <button
                    type="button"
                    className="st-cv-node-x"
                    title="删除节点"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => onRemoveNode(node.id)}
                  >
                    ×
                  </button>
                </div>

                <button
                  type="button"
                  className="st-cv-node-add is-r"
                  title="添加或拉线到右侧节点"
                  onPointerDown={(e) => startLink(e, node.id, "r")}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M8 3.4v9.2M3.4 8h9.2" strokeLinecap="round" />
                  </svg>
                </button>
              </article>
            );
          })}

          {/* composer 放在 world 层：位置跟节点同坐标系，缩放平移自动跟随，不用另算屏幕坐标。 */}
          {(() => {
            const sel = nodes.find((n) => n.id === selected);
            if (!sel) return null;
            return (
              <NodeComposer
                node={sel}
                onPrompt={onPromptNode}
                onParams={onParamsNode}
                onRun={onRunNode}
                onClose={() => setSelected(null)}
              />
            );
          })()}
          </div>

          {nodes.length === 0 ? (
            <div className="st-cv-empty">
              <span>从左侧放素材</span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4">
                <path d="M5 3.4 18 12l-5.6 1.1L9.5 19z" strokeLinejoin="round" />
              </svg>
              <span>或双击画布建节点</span>
            </div>
          ) : null}

          {nodes.length > 0 && !hasVisibleNode ? (
            <div className="st-cv-offscreen">
              <span>当前视窗没有节点，点这里可回到节点区域</span>
              <button type="button" onClick={fitView}>
                回到节点
              </button>
            </div>
          ) : null}

          <div className="st-cv-zoom">
            <button
              type="button"
              className={tool === "select" ? "is-on" : ""}
              title="选择"
              onClick={() => setTool("select")}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M4 2.6 12 8l-3.4.7-1.8 3.3z" strokeLinejoin="round" />
              </svg>
            </button>
            <button type="button" title="适应内容" onClick={fitView}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M2.6 4.2 6 2.8l4 1.4 3.4-1.4v9L10 13.2l-4-1.4-3.4 1.4z" strokeLinejoin="round" />
              </svg>
            </button>
            <button type="button" className="st-cv-zoom-btn" title="缩小" onClick={() => zoomStep(-1)}>
              −
            </button>
            <button
              type="button"
              className="st-cv-zoom-val"
              title="回到 100%"
              onClick={() => {
                const rect = gridRef.current?.getBoundingClientRect();
                if (rect) zoomAt(1, rect.left + rect.width / 2, rect.top + rect.height / 2);
              }}
            >
              {Math.round(view.k * 100)}%
            </button>
            <button type="button" className="st-cv-zoom-btn" title="放大" onClick={() => zoomStep(1)}>
              +
            </button>
          </div>

          <button
            type="button"
            className="st-cv-ai"
            onClick={() => {
              const rect = gridRef.current?.getBoundingClientRect();
              const cx = rect ? (rect.width / 2 - view.x) / view.k : 300;
              const cy = rect ? (rect.height / 2 - view.y) / view.k : 300;
              setSelected(
                onAddNode({
                  kind: "text",
                  prompt: "",
                  x: Math.round(cx - 150),
                  y: Math.round(cy - 40),
                }),
              );
            }}
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M3.4 11.6c2.6-1.2 2.4-5.4 5-7.2M12.6 11.6c-2.6-1.2-2.4-5.4-5-7.2" strokeLinecap="round" />
            </svg>
            与 AI 对话
          </button>
        </div>
      </div>
    </div>
  );
}

const TOOL_CATS = [
  { key: "all", label: "全部" },
  { key: "gen", label: "生成" },
  { key: "edit", label: "编辑" },
  { key: "fix", label: "修复" },
  { key: "ana", label: "分析" },
] as const;

/** 24 网格、1.2 描边、42px —— 工具卡封面图标（原型 gallery 同款）。 */
function ToolIco({ children }: { children: ReactNode }) {
  return (
    <svg
      width="42"
      height="42"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const TOOLS: Array<{
  title: string;
  desc: string;
  cat: "gen" | "edit" | "fix" | "ana";
  cov: number;
  badge?: "new" | "beta";
  prompt: string;
  ico: ReactNode;
}> = [
  {
    title: "视频复刻",
    desc: "爆款视频，换角色重演一遍",
    cat: "gen",
    cov: 1,
    badge: "new",
    prompt: "参考这段视频的节奏与运镜，换主角重演一遍",
    ico: (
      <ToolIco>
        <rect x="3.2" y="8.4" width="11.6" height="9.4" rx="2.6" />
        <path d="M6.8 5.4h9.2a3.6 3.6 0 013.6 3.6v5.4" opacity=".5" />
        <path d="M7.9 11.2l3.4 2-3.4 2z" fill="currentColor" stroke="none" />
      </ToolIco>
    ),
  },
  {
    title: "智能编辑",
    desc: "圈出画面局部，只改这一块",
    cat: "edit",
    cov: 2,
    prompt: "圈出画面里要改的区域，只重绘这一块，其余保持不动",
    ico: (
      <ToolIco>
        <path d="M3.6 20.4l4.1-1 10.4-10.4a2 2 0 00-2.8-2.8L4.9 16.6z" />
        <path d="M14.6 6.9l2.6 2.6" />
        <path d="M4.6 16.5l2.8 2.8" opacity=".55" />
      </ToolIco>
    ),
  },
  {
    title: "智能超清",
    desc: "低清素材补细节，最高 8K",
    cat: "fix",
    cov: 3,
    prompt: "把这段低清素材补出细节，输出 4K",
    ico: (
      <ToolIco>
        <circle cx="10.4" cy="10.4" r="5.8" />
        <path d="M14.6 14.6 20.2 20.2" />
        <path d="M18.6 4.4c.2 1.7 1 2.5 2.7 2.7-1.7.2-2.5 1-2.7 2.7-.2-1.7-1-2.5-2.7-2.7 1.7-.2 2.5-1 2.7-2.7Z" />
      </ToolIco>
    ),
  },
  {
    title: "视频局部重拍",
    desc: "指定秒数重新生成，前后帧接得上",
    cat: "edit",
    cov: 4,
    prompt: "从第 3 秒起重新生成 2 秒，前后帧要接得住",
    ico: (
      <ToolIco>
        <rect x="3.4" y="6.6" width="17.2" height="10.8" rx="2.8" />
        <path d="M9.2 6.6v10.8M14.8 6.6v10.8" strokeDasharray="2.6 2.6" opacity=".6" />
      </ToolIco>
    ),
  },
  {
    title: "提示词反推",
    desc: "从画面解析镜头语言与提示词",
    cat: "ana",
    cov: 5,
    prompt: "分析这张画面的镜头语言，反推一段可直接用的提示词",
    ico: (
      <ToolIco>
        <path d="M6.6 5.6h10.8M12 5.6v12.8" />
        <path d="M19.4 12.6c.2 1.6.9 2.3 2.5 2.5-1.6.2-2.3.9-2.5 2.5-.2-1.6-.9-2.3-2.5-2.5 1.6-.2 2.3-.9 2.5-2.5Z" />
      </ToolIco>
    ),
  },
  {
    title: "首尾帧补间",
    desc: "给两帧，自动补齐中间运动",
    cat: "gen",
    cov: 6,
    badge: "beta",
    prompt: "用给定的首帧和尾帧，自动补齐中间的运动",
    ico: (
      <ToolIco>
        <rect x="3.2" y="8.6" width="7" height="10" rx="2.2" />
        <rect x="13.8" y="8.6" width="7" height="10" rx="2.2" />
        <path d="M10.6 13.6h2.6M12.2 12.2l1.4 1.4-1.4 1.4" />
      </ToolIco>
    ),
  },
  {
    title: "音频对口型",
    desc: "语音驱动口型与面部表情",
    cat: "gen",
    cov: 7,
    prompt: "用这段语音驱动角色口型与面部表情",
    ico: (
      <ToolIco>
        <path d="M3.4 10.8v3.6M7 7.8v9.6M10.6 5.6v14M14.2 8.4v8.4M17.8 10.6v3.4" />
      </ToolIco>
    ),
  },
  {
    title: "角色一致性",
    desc: "跳镜头锁住同一张脸",
    cat: "fix",
    cov: 8,
    prompt: "跳镜头锁住同一个角色的脸，保持多镜头一致",
    ico: (
      <ToolIco>
        <circle cx="8.6" cy="8.4" r="3" />
        <path d="M3.6 19.4c0-2.8 2.2-4.6 5-4.6s5 1.8 5 4.6" />
        <circle cx="16.4" cy="9.6" r="2.4" opacity=".6" />
        <path d="M13.4 19.6c0-2.2 1.4-3.6 3-3.6s3 1.4 3 3.6" opacity=".6" />
      </ToolIco>
    ),
  },
  {
    title: "风格迁移",
    desc: "把 A 片的调色挪到 B 片",
    cat: "fix",
    cov: 3,
    prompt: "把参考片的调色与质感迁移到我的画面上",
    ico: (
      <ToolIco>
        <path d="M4 12a8 8 0 0113.6-5.7" />
        <path d="M20 12a8 8 0 01-13.6 5.7" />
        <path d="M17.6 2.9v5.5h-5.5M6.4 21.1v-5.5h5.5" />
      </ToolIco>
    ),
  },
  {
    title: "视频延长",
    desc: "5 秒续到 15 秒，接得住原镜头",
    cat: "gen",
    cov: 1,
    prompt: "把这段 5 秒镜头延长到 15 秒，保持同一场景",
    ico: (
      <ToolIco>
        <rect x="2.8" y="7.2" width="12.4" height="9.6" rx="2.4" />
        <path d="M18.6 8.4v7.2M20.6 12h-4" />
      </ToolIco>
    ),
  },
  {
    title: "去水印",
    desc: "框住标记，抹掉不留痕",
    cat: "fix",
    cov: 4,
    prompt: "框住水印位置，抹掉且不留痕迹",
    ico: (
      <ToolIco>
        <rect x="3.4" y="5.6" width="17.2" height="12.8" rx="2.8" />
        <path d="M9.4 9.4l5.2 5.2M14.6 9.4l-5.2 5.2" />
      </ToolIco>
    ),
  },
  {
    title: "分镜拆解",
    desc: "一镜拆成多格，自动配景别",
    cat: "ana",
    cov: 5,
    prompt: "把这段视频拆成分镜格，并标注每格的景别",
    ico: (
      <ToolIco>
        <rect x="3.2" y="3.6" width="7.4" height="7.4" rx="2" />
        <rect x="3.2" y="13.8" width="7.4" height="7.4" rx="2" />
        <path d="M14.4 8.3l6.4 3.7-6.4 3.7z" fill="currentColor" stroke="none" opacity=".9" />
      </ToolIco>
    ),
  },
];

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="st-page-search">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.06" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="10.6" cy="10.6" r="6.4" />
        <path d="M15.2 15.2 20.4 20.4" />
      </svg>
      <input value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

export function ToolsView({
  onUsePrompt,
  onNewWorkflow,
}: {
  onUsePrompt: (text: string) => void;
  onNewWorkflow?: () => void;
}) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<string>("all");

  const kw = q.trim();
  const shown = TOOLS.filter(
    (t) => (cat === "all" || t.cat === cat) && (kw === "" || t.title.includes(kw) || t.desc.includes(kw)),
  );

  return (
    <div className="st-tools-page">
      <div className="st-page-head">
        <div>
          <h1>工具与技能</h1>
          <p>{TOOLS.length} 个工具 · 单独用，也能串成一条流水线</p>
        </div>
        <SearchBox value={q} onChange={setQ} placeholder="搜索工具：超清、重拍、对口型…" />
      </div>

      <div className="st-page-tabs">
        {TOOL_CATS.map((c) => (
          <button
            key={c.key}
            type="button"
            className={cat === c.key ? "is-on" : undefined}
            onClick={() => setCat(c.key)}
          >
            {c.label}
            <em>{c.key === "all" ? TOOLS.length : TOOLS.filter((t) => t.cat === c.key).length}</em>
          </button>
        ))}
        <span className="st-tabs-spacer" />
        <span className="st-tabs-note">点卡片直接进创作台，参数已预填</span>
      </div>

      <div className="st-tool-grid">
        {shown.map((t) => (
          <button key={t.title} type="button" className="st-tool-card" onClick={() => onUsePrompt(t.prompt)}>
            <div className={`st-tc-cover st-cov-${t.cov}`}>
              {t.ico}
              {t.badge ? (
                <span className={`st-tc-badge st-tc-badge--${t.badge}`}>
                  {t.badge === "new" ? "New" : "Beta"}
                </span>
              ) : null}
            </div>
            <div className="st-tc-title">{t.title}</div>
            <div className="st-tc-desc">{t.desc}</div>
          </button>
        ))}
      </div>

      <div className="st-wf-banner">
        <div className="st-wf-ic">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.87" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3.2" y="4" width="6" height="5" rx="1.8" />
            <rect x="3.2" y="15" width="6" height="5" rx="1.8" />
            <rect x="14.8" y="9.5" width="6" height="5" rx="1.8" />
            <path d="M9.2 6.5h2.8v5.5h2.8M9.2 17.5h2.8v-5.5" />
          </svg>
        </div>
        <div>
          <b>把工具串成工作流</b>
          <span>超清 → 局部重拍 → 对口型，一次跑完整条流水线</span>
        </div>
        <button type="button" className="st-ghost-btn" onClick={onNewWorkflow}>
          新建工作流
        </button>
      </div>
    </div>
  );
}

const EXP_TABS = ["最新", "本周热门", "短剧", "商业", "实验"];

const EXP_TAGS = ["暗黑童话", "烛光质感", "雨夜霓虹", "21:9 宽画幅", "一镜到底"];

const EXP_ITEMS = [
  { name: "女巫的药·暗黑童话", by: "@kite.studio", dur: "0:10", img: wideShot, prompt: "暗黑童话质感：女巫在烛光与药锅前俯身，21:9 宽画幅，实验室烟雾弥散" },
  { name: "烛光与药锅的转场", by: "@anlin", dur: "0:05", img: potShot, prompt: "烛光与蒸汽锅的转场镜头，暖黄火光与冷蓝环境光对比，浅景深" },
  { name: "黄昏球场运球", by: "@momo.vision", dur: "0:05", img: ballShot, prompt: "黄昏球场逆光运球，镜头低机位跟拍，尘埃与光斑飞舞" },
  { name: "紫雾里的剪影", by: "@kite.studio", dur: "0:08", img: purpleShot, prompt: "紫色雾气中的剪影，逆光轮廓发光，缓慢推镜，梦幻颗粒感" },
  { name: "烛焰三连特写", by: "@northlab", dur: "0:04", img: candleShot, prompt: "烛焰三连特写：焰心、蜡油、熄灭的背烟，微距镜头" },
  { name: "雨夜街角霓虹", by: "@anlin", dur: "0:06", img: rainShot, prompt: "雨夜街角霓虹倒影，地面湿润反光，摄影机缓缓横移" },
  { name: "花与手的散景", by: "@momo.vision", dur: "0:05", img: flowerShot, prompt: "花与手部互动的散景特写，大光圈虚化，柔和自然光" },
  { name: "女巫熬药·宽画幅", by: "@northlab", dur: "0:10", img: wideShot, prompt: "女巫熬药全景，21:9 宽画幅，古典油画光源，烟雾流动" },
];

/**
 * 探索作品的查看层：点卡片先进这里看作品，满意了才把提示词带进创作台。
 * 卡片直接跳创作会把人吓一跳 —— 只是点开看看，却被换了页面。
 */
function ExploreDetail(props: {
  item: (typeof EXP_ITEMS)[number];
  onClose: () => void;
  onUse: () => void;
}) {
  const { item, onClose, onUse } = props;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="st-lightbox st-exp-view" role="dialog" aria-label={item.name} onPointerDown={onClose}>
      <div className="st-lightbox-box st-exp-view-box" onPointerDown={(e) => e.stopPropagation()}>
        <div className="st-exp-view-stage" style={{ backgroundImage: `url(${item.img})` }}>
          <span className="st-exp-view-dur">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M8 6.4l8 5.6-8 5.6z" fill="currentColor" />
            </svg>
            {item.dur}
          </span>
        </div>
        <div className="st-exp-view-side">
          <div className="st-exp-view-head">
            <h2>{item.name}</h2>
            <button type="button" className="st-lightbox-x" onClick={onClose} title="关闭">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>
          <span className="st-exp-by">
            <i className="st-exp-av" />
            {item.by}
          </span>
          <div className="st-exp-view-prompt">
            <span className="st-tabs-note">镜头提示词</span>
            <p>{item.prompt}</p>
          </div>
          <div className="st-exp-view-actions">
            <button type="button" className="st-primary-btn" onClick={onUse}>
              用同款参数创作
            </button>
            <button type="button" className="st-ghost-btn" onClick={onClose}>
              继续逛
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** 探索页：社区作品流，点卡先看作品，再用同款设定进创作台。 */
export function ExploreView({ onUsePrompt }: { onUsePrompt: (text: string) => void }) {
  const [q, setQ] = useState("");
  const [tab, setTab] = useState(0);
  const [round, setRound] = useState(0);
  const [open, setOpen] = useState<(typeof EXP_ITEMS)[number] | undefined>(undefined);

  const kw = q.trim();
  const matched = EXP_ITEMS.filter(
    (e) => kw === "" || e.name.includes(kw) || e.by.includes(kw) || e.prompt.includes(kw),
  );
  // 切 tab / 换一批 只改顺序，不造假数据
  const shift = (tab * 3 + round * 5) % Math.max(matched.length, 1);
  const shown = matched.length === 0 ? matched : [...matched.slice(shift), ...matched.slice(0, shift)];

  return (
    <div className="st-exp-page">
      <div className="st-page-head">
        <div>
          <h1>探索</h1>
          <p>社区里正在火的镜头 · 点开看作品，满意再用同款参数</p>
        </div>
        <SearchBox value={q} onChange={setQ} placeholder="搜索作品、作者、镜头风格…" />
      </div>

      <div className="st-page-tabs">
        {EXP_TABS.map((label, i) => (
          <button key={label} type="button" className={tab === i ? "is-on" : undefined} onClick={() => setTab(i)}>
            {label}
          </button>
        ))}
        <span className="st-tabs-spacer" />
        <span className="st-tabs-note">已按你最近看的暗黑童话口味排序</span>
      </div>

      <div className="st-exp-grid">
        {shown.map((e) => (
          <button key={e.name} type="button" className="st-exp-card" onClick={() => setOpen(e)}>
            <div className="st-exp-thumb" style={{ backgroundImage: `url(${e.img})` }}>
              <span className="st-exp-play">
                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M8 6.4l8 5.6-8 5.6z" fill="currentColor" stroke="none" />
                </svg>
                {e.dur}
              </span>
            </div>
            <div className="st-exp-meta">
              <span className="st-exp-name">{e.name}</span>
              <span className="st-exp-by">
                <i className="st-exp-av" />
                {e.by}
              </span>
            </div>
          </button>
        ))}
      </div>

      <div className="st-exp-foot">
        <span className="st-tabs-note">热门标签</span>
        {EXP_TAGS.map((t) => (
          <button key={t} type="button" className="st-chip" onClick={() => setQ(t)}>
            {t}
          </button>
        ))}
        <span className="st-tabs-spacer" />
        <button type="button" className="st-ghost-btn" onClick={() => setRound((r) => r + 1)}>
          换一批
        </button>
      </div>

      {open !== undefined ? (
        <ExploreDetail
          item={open}
          onClose={() => setOpen(undefined)}
          onUse={() => {
            const prompt = open.prompt;
            setOpen(undefined);
            onUsePrompt(prompt);
          }}
        />
      ) : null}
    </div>
  );
}

export type DramaShotState = "done" | "ready" | "run" | "wait" | "fail";

/** 一镜下已经跑过的某一条：能回看、能选成片 */
export type DramaTake = {
  id: string;
  state: "done" | "run" | "fail";
  /** 当前选作定稿的那一条 */
  picked: boolean;
  relPath?: string;
};

/**
 * 一镜 = 分镜表里的一行（项目结构）；跑过的生成是它下面的 take。
 * 所以重做、失败都不会长出新镜，镜号也不会跟着漂。
 */
export type DramaShot = {
  id: string;
  no: number;
  title: string;
  /** 画面描述：这一镜要拍什么 */
  brief: string;
  /** 台词，可空 */
  line: string;
  /** 这一镜出场的角色名：空 = 空镜 */
  who?: string;
  /** ② 动作：一个动词短语，带起点和落点 */
  action?: string;
  /** ③ 表演细节：眼、下颌、手、呼吸、站姿 */
  detail?: string;
  /** ④ 场景：只写画面里看得见的那几件东西，同场景几镜共用一份 */
  scene?: string;
  /** ⑥ 光与调色 */
  light?: string;
  /** ⑦ 环境音 */
  sound?: string;
  dur: string;
  ratio: string;
  model: string;
  state: DramaShotState;
  /** 这一镜跑过几次 */
  takes: number;
  /** 具体哪几条：检查器里选版本用 */
  variants?: readonly DramaTake[];
  /** 关键镜头：先试它，稳了再铺开 */
  key?: boolean;
  size?: string;
  /** 机位：平视 / 俯拍 / 仰拍… */
  angle?: string;
  /** 运镜：固定 / 推 / 拉 / 横移… */
  move?: string;
  /** 生成失败的原因：不写出来，用户只会看到「失败」两个字 */
  error?: string;
  relPath?: string;
  /** 这一镜的首帧：批量生成时拿它当参考图，勾上关键帧才会出现 */
  firstRel?: string;
  /** 这一镜的尾帧：只给最后一镜用 */
  lastRel?: string;
  /** 正在跑的那一单的起点与预估耗时：界面靠它算真实百分比（不落库，只在内存里过一遍） */
  runStartedAt?: number;
  runEstMs?: number;
  /** 单子已交给主进程，但还没轮到它：这时没有真实起点，不能拿排队时间冒充进度。 */
  runQueued?: boolean;
  /** 正在跑（或在队里等着）的那一单的 jobId：单镜停止就靠它找目标。 */
  runJobId?: string;
};

/**
 * 生成中的进度：按「已等 / 预估」推到 96% 就停住等真结果，
 * 和幕布那边同一套口径（见 StudioSessionView 的 estimateMs）。
 */
export function shotRunPct(shot: DramaShot, now: number): number | null {
  /* 排队中的单不算百分比：起点还没到，算了也只是一根匀速爬的假进度条。 */
  if (shot.runQueued === true) return null;
  if (shot.state !== "run" || shot.runStartedAt === undefined || shot.runEstMs === undefined) return null;
  const est = Math.max(1, shot.runEstMs);
  return Math.min(96, Math.max(1, Math.round(((now - shot.runStartedAt) / est) * 100)));
}

const DRAMA_STATE_TEXT: Record<DramaShotState, string> = {
  done: "已定格",
  ready: "待定版",
  run: "生成中",
  wait: "待生成",
  fail: "失败",
};

const DRAMA_STATE_CLS: Record<DramaShotState, string> = {
  done: "st-state-done",
  ready: "st-state-ready",
  run: "st-state-run",
  wait: "st-state-wait",
  fail: "st-state-fail",
};

const DRAMA_STATE_PCT: Record<DramaShotState, string> = {
  done: "100%",
  ready: "88%",
  run: "62%",
  wait: "0%",
  fail: "100%",
};

type DramaPane = "script" | "assets" | "shots" | "gen" | "post";

/**
 * 短剧工作室：原型 `data-screen="studio"` 的头部 + 五步条 + 三栏工作台。
 * 这里的每一个数字都来自当前页的真实草稿与生成记录，没有出片就是空的。
 */
export function TplView({
  tplKey,
  ratio,
  resolution,
  durationSec,
  model,
  projectName,
  scriptText,
  onScriptChange,
  shots,
  refPaths,
  onGenerateShot,
  onShotAdd,
  onShotUpdate,
  onShotPick,
  onOpenMedia,
  onBack,
}: {
  tplKey: string;
  ratio: string;
  resolution: string;
  durationSec: number;
  model: string;
  projectName: string;
  scriptText: string;
  onScriptChange: (text: string) => void;
  shots: readonly DramaShot[];
  refPaths: readonly string[];
  onGenerateShot: (prompt: string, shotId?: string) => void;
  onShotAdd: (seed?: { brief?: string }) => void;
  onShotRemove: (id: string) => void;
  onShotMove: (id: string, delta: number) => void;
  onShotUpdate: (id: string, patch: { brief?: string; line?: string; dur?: number; key?: boolean; size?: string }) => void;
  onShotPick: (shotId: string, jobId: string) => void;
  onResetShots: () => void;
  onOpenMedia: (rel: string) => void;
  onBack: () => void;
}) {
  const meta = TPL_COPY[tplKey] ?? TPL_COPY.story!;
  const [pane, setPane] = useState<DramaPane>("shots");
  const [activeId, setActiveId] = useState("");
  const [locked, setLocked] = useState(true);
  const [caption, setCaption] = useState(true);
  const [score, setScore] = useState(false);

  const active = shots.find((s) => s.id === activeId) ?? shots[0];
  const doneCount = shots.filter((s) => s.state === "done").length;
  const readyCount = shots.filter((s) => s.state === "ready").length;
  const runCount = shots.filter((s) => s.state === "run").length;
  const failCount = shots.filter((s) => s.state === "fail").length;
  /** 生成中的百分比跟着时间走：没镜在跑就不挂定时器 */
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (runCount === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 700);
    return () => window.clearInterval(id);
  }, [runCount]);
  const keyCount = shots.filter((s) => s.key === true).length;
  const totalSec = shots.reduce((sum, s) => sum + (Number.parseInt(s.dur, 10) || 0), 0);
  const scriptLen = scriptText.trim().length;
  const avgSec = shots.length === 0 ? 0 : Math.round((totalSec / shots.length) * 10) / 10;

  const steps: Array<{ key: DramaPane; no: string; name: string; hint: string }> = [
    { key: "script", no: "01", name: "剧本", hint: scriptLen === 0 ? "还是一张白纸" : `${scriptLen} 字` },
    {
      key: "assets",
      no: "02",
      name: "资产",
      hint: refPaths.length === 0 ? "没有参考图" : `${refPaths.length} 张参考`,
    },
    {
      key: "shots",
      no: "03",
      name: "分镜",
      hint: shots.length === 0 ? "还没有镜头" : `${shots.length} 镜 · 共 ${totalSec}s`,
    },
    { key: "gen", no: "04", name: "生成", hint: `${doneCount} / ${shots.length} 已定格` },
    { key: "post", no: "05", name: "后期", hint: caption ? "字幕 开" : "字幕 关" },
  ];
  const stepIndex = steps.findIndex((s) => s.key === pane);

  const paneHead =
    pane === "script"
      ? { title: "剧本", desc: scriptLen === 0 ? "还没有写" : `${scriptLen} 字 · ${ratio} · ${durationSec}s` }
      : pane === "assets"
        ? {
            title: "资产",
            desc: refPaths.length === 0 ? "没有参考图" : `${refPaths.length} 张参考图`,
          }
        : pane === "gen"
          ? {
              title: "生成",
              desc: `${shots.length} 镜 · ${doneCount} 已出片${runCount > 0 ? ` · 队列 ${runCount}` : ""}${
                failCount > 0 ? ` · 失败 ${failCount}` : ""
              }`,
            }
          : pane === "post"
            ? { title: "后期", desc: `字幕 ${caption ? "开" : "关"} · 配乐 ${score ? "开" : "关"}` }
            : {
                title: "分镜",
                desc:
                  shots.length === 0
                    ? "还没有镜头"
                    : `${shots.length} 镜 · 平均 ${avgSec}s · 共 ${totalSec}s`,
              };

  const askGenerate = (text: string, shotId?: string) => {
    onGenerateShot(text, shotId);
    setPane("gen");
  };

  /**
   * 剧本拆分镜：走 scriptOps 那套规则（正文提取 + 场次 / 台词识别），与 v8 工作台同一种拆法。
   * 拆镜头是文本活，不该占一次生成额度 —— 真花钱的是逐镜出片。
   */
  const splitScript = () => {
    const text = scriptText.trim();
    if (text === "") {
      setPane("script");
      return;
    }
    const seeds = splitScriptOps(text).slice(0, 60);
    if (seeds.length === 0) return;
    for (const seed of seeds) onShotAdd(seed);
    setPane("shots");
  };

  const openOne = () => {
    const first = shots.find((s) => s.relPath !== undefined);
    if (first?.relPath !== undefined) onOpenMedia(first.relPath);
    else setPane("post");
  };

  const shotCard = (s: DramaShot) => {
    const pct = shotRunPct(s, nowMs);
    return (
    <button
      key={s.id}
      type="button"
      className={`st-shot-card${s.id === active?.id ? " is-active" : ""}`}
      onClick={() => setActiveId(s.id)}
    >
      <span
        className={`st-shot-th${s.relPath === undefined ? " is-empty" : ""}`}
        style={s.relPath === undefined ? undefined : { backgroundImage: `url(${studioMediaUrl(s.relPath)})` }}
      >
        <em className="st-shot-no">#{String(s.no).padStart(2, "0")}</em>
        <em className="st-shot-dur">{s.dur}</em>
        {s.key === true ? <em className="st-shot-key" title="关键镜头">K</em> : null}
        {s.takes > 1 ? <em className="st-shot-takes">×{s.takes}</em> : null}
        <span className={`st-shot-state ${DRAMA_STATE_CLS[s.state]}`}>
          {DRAMA_STATE_TEXT[s.state]}
          {pct === null ? "" : ` ${pct}%`}
        </span>
      </span>
      <span className="st-shot-body">
        <span className="st-shot-title">
          <b>{s.title}</b>
          <i>{s.size ?? modelLabel(s.model)}</i>
        </span>
        <span className="st-shot-line">
          {s.brief.trim() === "" ? "（还没写画面描述）" : briefTail(s.brief.trim())}
        </span>
        <span className="st-shot-bar">
          <i style={{ width: pct === null ? DRAMA_STATE_PCT[s.state] : `${pct}%` }} />
        </span>
      </span>
    </button>
    );
  };

  const emptyBoard = (
    <div className="st-board-empty">
      <b>还没有镜头</b>
      <span>先写画面描述，或者去剧本页把这一集拆成分镜。</span>
    </div>
  );

  return (
    <div className="st-drama">
      <header className="st-drama-head">
        <button type="button" className="st-drama-back" onClick={onBack} aria-label="返回创作台">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M14.4 5.6 8 12l6.4 6.4" />
          </svg>
        </button>
        <div className="st-drama-project">
          <span className="st-drama-poster" />
          <span className="st-drama-ptxt">
            <b>{projectName}</b>
            <i>
              {meta.title} · {shots.length} 个镜头
            </i>
          </span>
        </div>
        <div className="st-drama-specs">
          <span>{ratio}</span>
          <span>{resolution}</span>
          <span>{durationSec}s</span>
          <span>{modelLabel(model)}</span>
        </div>
        <div className="st-drama-actions">
          <button type="button" className="st-ghost-btn" onClick={() => setPane("assets")}>
            资产
          </button>
          <button type="button" className="st-ghost-btn" onClick={openOne}>
            看成片
          </button>
          <button
            type="button"
            className="st-primary-btn"
            onClick={() =>
              askGenerate(`${projectName} 按当前分镜批量生成 ${shots.length} 条（${ratio} · ${durationSec}s）`)
            }
          >
            批量生成
          </button>
        </div>
      </header>

      <div className="st-steps">
        {steps.map((s, i) => (
          <Fragment key={s.key}>
            <button
              type="button"
              className={`st-step${i === stepIndex ? " is-on" : ""}${i < stepIndex ? " is-done" : ""}`}
              onClick={() => setPane(s.key)}
            >
              <em>{s.no}</em>
              <span>
                <b>{s.name}</b>
                <i>{s.hint}</i>
              </span>
            </button>
            {i < steps.length - 1 ? (
              <span className={`st-line${i < stepIndex ? " is-done" : ""}`} />
            ) : null}
          </Fragment>
        ))}
      </div>

      <div className="st-drama-stage">
        <div className="st-pane is-on">
          <div className="st-body">
        <aside className="st-scenes">
          <div className="st-pane-head">
            <span>镜头</span>
            <button type="button" className="st-ghost-add" aria-label="新增镜头" onClick={() => setPane("gen")}>
              ＋
            </button>
          </div>
          {shots.length === 0 ? (
            <p className="st-scenes-empty">还没有镜头</p>
          ) : (
            shots.map((s) => (
              <button
                key={s.id}
                type="button"
                className={`st-scene${s.id === active?.id ? " is-on" : ""}`}
                onClick={() => setActiveId(s.id)}
              >
                <b>
                  #{String(s.no).padStart(2, "0")} · {s.title}
                </b>
                <span>{DRAMA_STATE_TEXT[s.state]}</span>
                <i>
                  {s.dur} · {s.ratio}
                </i>
              </button>
            ))
          )}

          <div className="st-pane-head is-gap">
            <span>参考图</span>
          </div>
          {refPaths.length === 0 ? (
            <p className="st-scenes-empty">没有参考图</p>
          ) : (
            <div className="st-cast">
              {refPaths.slice(0, 4).map((rel, i) => (
                <button
                  key={rel}
                  type="button"
                  className="st-cast-card"
                  style={{ backgroundImage: `url(${studioMediaUrl(rel)})` }}
                  onClick={() => onOpenMedia(rel)}
                  title={rel}
                >
                  <span>参考 {i + 1}</span>
                </button>
              ))}
            </div>
          )}

          <div className="st-pane-head is-gap">
            <span>规格</span>
          </div>
          <button type="button" className="st-style-pill" onClick={() => setPane("gen")}>
            <i />
            {ratio} · {resolution} · {durationSec}s
          </button>
        </aside>

        <div className="st-board">
          <div className="st-board-head">
            <div>
              <h2>{paneHead.title}</h2>
              <p>{paneHead.desc}</p>
            </div>
            <div className="st-board-tools">
              {pane === "script" ? (
                <button type="button" className="st-ghost-btn" onClick={splitScript}>
                  拆成分镜
                </button>
              ) : null}
              {pane === "assets" ? (
                <button type="button" className="st-ghost-btn" onClick={onBack}>
                  去上传参考
                </button>
              ) : null}
              <button type="button" className="st-ghost-btn" onClick={() => onShotAdd()}>
                新建一镜
              </button>
            </div>
          </div>

          {pane === "script" ? (
            <div className="st-doc">
              <div
                className="st-doc-body"
                contentEditable
                suppressContentEditableWarning
                spellCheck={false}
                onBlur={(e) => onScriptChange(e.currentTarget.innerText)}
              >
                {scriptText === "" ? (
                  <span className="st-doc-empty">在这里写第 1 集：谁、在哪、发生什么。写完点「拆成分镜」。</span>
                ) : (
                  scriptText
                )}
              </div>
            </div>
          ) : pane === "assets" ? (
            refPaths.length === 0 ? (
              <div className="st-board-empty">
                <b>还没有参考图</b>
                <span>在创作台上传参考图 / 剧本，这里会跟着出现。</span>
              </div>
            ) : (
              <div className="st-assets-grid">
                {refPaths.map((rel) => (
                  <button key={rel} type="button" className="st-asset-cell" onClick={() => onOpenMedia(rel)} title={rel}>
                    <span style={{ backgroundImage: `url(${studioMediaUrl(rel)})` }} />
                  </button>
                ))}
              </div>
            )
          ) : pane === "shots" || pane === "gen" ? (
            shots.length === 0 ? (
              emptyBoard
            ) : (
              <div className="st-shot-grid">
                {shots.map(shotCard)}
                <button type="button" className="st-shot-add" onClick={() => onShotAdd()}>
                  <span className="st-shot-add-ic">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.87" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 5.4v13.2M5.4 12h13.2" />
                    </svg>
                  </span>
                  <span className="st-shot-add-t">新建一镜</span>
                </button>
              </div>
            )
          ) : (
            <div className="st-post">
              <div className="st-post-rail">
                <span className="is-done">成片 {doneCount}</span>
                <span className={failCount > 0 ? "is-err" : ""}>失败 {failCount}</span>
                <span>总时长 {totalSec}s</span>
              </div>
              <div className="st-post-list">
                <label className="st-post-row">
                  <span>字幕</span>
                  <input type="checkbox" checked={caption} onChange={(e) => setCaption(e.target.checked)} />
                </label>
                <label className="st-post-row">
                  <span>配乐</span>
                  <input type="checkbox" checked={score} onChange={(e) => setScore(e.target.checked)} />
                </label>
                <label className="st-post-row">
                  <span>锁定画风</span>
                  <input type="checkbox" checked={locked} onChange={(e) => setLocked(e.target.checked)} />
                </label>
              </div>
              <div className="st-board-empty">
                <b>{doneCount === 0 ? "还没有可导出的成片" : `可以导出 ${doneCount} 条`}</b>
                <span>
                  {doneCount === 0
                    ? "先在分镜里生成本镜，出片后再回到这里。"
                    : "字幕与配乐是导出选项，这里只记录偏好。"}
                </span>
              </div>
            </div>
          )}
        </div>

        <aside className="st-inspector">
          {active === undefined ? (
            <div className="st-ins-empty">
              <b>还没有选中镜头</b>
              <span>生成第一条之后，这里会显示它的参数。</span>
            </div>
          ) : (
            <>
              <div className="st-ins-thumb" style={active.relPath === undefined ? undefined : { backgroundImage: `url(${studioMediaUrl(active.relPath)})` }}>
                {active.relPath === undefined ? null : (
                  <button type="button" className="st-ins-play" aria-label="看大图" onClick={() => onOpenMedia(active.relPath!)}>
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M8.6 5.4l9.8 6.6-9.8 6.6z" />
                    </svg>
                  </button>
                )}
              </div>

              <div className="st-ins-head">
                <span className="st-ins-title">
                  #{String(active.no).padStart(2, "0")} · {active.title}
                </span>
                <span className="st-ins-badge">{DRAMA_STATE_TEXT[active.state]}</span>
              </div>

              <div className="st-ins-grid">
                <label>
                  <i>时长</i>
                  <b>{active.dur}</b>
                </label>
                <label>
                  <i>画幅</i>
                  <b>{active.ratio}</b>
                </label>
                <label>
                  <i>分辨率</i>
                  <b>{resolution}</b>
                </label>
                <label>
                  <i>序号</i>
                  <b>#{String(active.no).padStart(2, "0")}</b>
                </label>
              </div>

              <div className="st-ins-block">
                <span className="st-ins-label">画面描述</span>
                <div className="st-ins-prompt">
                  <p>{active.brief.trim() === "" ? "（还没写画面描述）" : active.brief}</p>
                </div>
              </div>

              {active.line.trim() === "" ? null : (
                <div className="st-ins-block">
                  <span className="st-ins-label">台词</span>
                  <div className="st-ins-prompt is-line">
                    <p>{active.line}</p>
                  </div>
                </div>
              )}

              <div className="st-ins-grid is-takes">
                <label>
                  <i>生成次数</i>
                  <b>{active.takes}</b>
                </label>
                <label>
                  <i>关键镜</i>
                  <b
                    className="st-ins-toggle"
                    role="button"
                    tabIndex={0}
                    onClick={() => onShotUpdate(active.id, { key: active.key !== true })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") onShotUpdate(active.id, { key: active.key !== true });
                    }}
                  >
                    {active.key === true ? "是" : "否"}
                  </b>
                </label>
              </div>

              {active.variants !== undefined && active.variants.length > 0 ? (
                <div className="st-ins-block">
                  <span className="st-ins-label">
                    跑过的 {active.variants.length} 条
                    <em>点一条定为成片</em>
                  </span>
                  <div className="st-take-strip">
                    {active.variants.map((v, i) => (
                      <button
                        type="button"
                        key={v.id}
                        className={`st-take${v.picked ? " is-picked" : ""}${v.state === "fail" ? " is-fail" : ""}`}
                        title={
                          v.state === "done" ? "这一条已出片" : v.state === "run" ? "还在生成" : "这一条没出片"
                        }
                        disabled={v.state !== "done"}
                        onClick={() => onShotPick(active.id, v.id)}
                      >
                        <span
                          className="st-take-ph"
                          style={
                            v.relPath === undefined ? undefined : { backgroundImage: `url(${studioMediaUrl(v.relPath)})` }
                          }
                        >
                          {v.relPath === undefined ? (v.state === "run" ? "…" : "×") : null}
                        </span>
                        <em>{String(i + 1).padStart(2, "0")}</em>
                        {v.picked ? <i>定</i> : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="st-ins-switches">
                <label>
                  <span>锁定画风</span>
                  <input type="checkbox" checked={locked} onChange={(e) => setLocked(e.target.checked)} />
                </label>
                <label>
                  <span>字幕</span>
                  <input type="checkbox" checked={caption} onChange={(e) => setCaption(e.target.checked)} />
                </label>
              </div>

              <div className="st-ins-acts">
                <button
                  type="button"
                  className="st-ghost-btn"
                  disabled={active.brief.trim() === ""}
                  onClick={() => askGenerate(active.brief, active.id)}
                >
                  重做此镜
                </button>
                <button
                  type="button"
                  className="st-primary-btn"
                  disabled={active.brief.trim() === ""}
                  onClick={() => askGenerate(active.brief, active.id)}
                >
                  {active.takes > 0 ? "再跑一条" : "生成本镜"}
                </button>
              </div>
            </>
          )}
        </aside>
          </div>
        </div>
      </div>

      <div className="st-summary">
        <span>
          镜头 <b>{shots.length}</b>
        </span>
        <span>
          已定格 <b>{doneCount}</b>
        </span>
        {readyCount > 0 ? (
          <span>
            待选 <b>{readyCount}</b>
          </span>
        ) : null}
        <span>
          关键镜 <b>{keyCount}</b>
        </span>
        <span>
          队列 <b>{runCount}</b>
        </span>
        {failCount > 0 ? (
          <span className="is-warn">
            失败 <b>{failCount}</b>
          </span>
        ) : null}
        <span className="st-summary-spec">
          {modelLabel(model)} · {ratio} · {resolution} · {durationSec}s
        </span>
      </div>
    </div>
  );
}
