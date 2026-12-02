/**
 * 创造模式 · 原型浮层与子视图（严格对齐 docs/prototypes/studio-creator-mode.html）。
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CANVAS_KIND_LABEL, saveCurrentCanvas, type CanvasNodeKind, type StudioNodeParams } from "./store";
import { pickStudioUpload } from "../studio-bridge";
import { MediaLightbox, MediaPeek, RefThumb } from "./StudioMedia";
import { mediaKindOfRel } from "../../shared/studio-media-path";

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

export const ALL_SKILLS_GRID: readonly {
  key: string;
  icon: string;
  title: string;
  sub: string;
  badge?: string;
}[] = [
  { key: "replica", icon: "✂", title: "创意视频复刻", sub: "复刻热门视频创意，一键制作同款", badge: "热门" },
  { key: "story", icon: "🎬", title: "叙事短片导演分镜", sub: "专业电影级叙事分镜，支持多风格", badge: "推荐" },
  { key: "commerce", icon: "📦", title: "爆款带货短视频", sub: "智能生成产品高转化带货短片", badge: "推荐" },
  { key: "detail", icon: "🖼", title: "电商详情页", sub: "高效打造高点击率商品详情套图" },
  { key: "film", icon: "🎞", title: "电影广告全能导演", sub: "电影级商业广告策划与镜头生成" },
  { key: "drama", icon: "🎭", title: "短剧分集剧本与分镜", sub: "把小说章节直接拆成可拍的 12 镜" },
  { key: "mv", icon: "🎵", title: "音乐卡点 MV 生成", sub: "按鼓点自动对齐切镜与转场速度" },
  { key: "poster", icon: "✨", title: "主视觉海报套装", sub: "横版、竖版、方形封面一次排齐" },
  { key: "avatar", icon: "🗣", title: "多语种数字人口播", sub: "锁声线与口型，支持中英日韩" },
];

export const GEN_TYPES: readonly { mode: string; icon: string; sub: string }[] = [
  { mode: "Agent 模式", icon: "✦", sub: "自动拆解剧本、分镜与工具调用，端到端出片" },
  { mode: "视频生成", icon: "▷", sub: "精细化控制参数，支持首尾帧及多模态参考" },
  { mode: "图片生成", icon: "▣", sub: "支持 4K 高清生图，精准还原细节与风格" },
  { mode: "音乐生成", icon: "♪", sub: "支持纯音乐、人声歌曲，精准把控曲风与情绪" },
  { mode: "音频生成", icon: "◈", sub: "语音合成、音效生成，贴合画面节奏" },
  { mode: "数字人", icon: "☺", sub: "真实自然的口播视频、虚拟形象演绎" },
  { mode: "动作模仿", icon: "🏃", sub: "驱动图片人物精准复刻参考视频的动作与神态" },
];

export function PopType({
  current,
  onSelect,
}: {
  current: string;
  onSelect: (mode: string) => void;
}) {
  return (
    <div className="st-pop st-pop--type" onClick={(e) => e.stopPropagation()}>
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
    <div className="st-pop st-pop--wide" onClick={(e) => e.stopPropagation()}>
      <div className="st-pop-head">
        <span>全部技能</span>
        <span className="st-pop-sub">复杂流程一键托管，专业创作更简单</span>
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
 * 输入卡上「当前视频模型」的可选项：云端一条，本机 MLX Serve 两条。
 *
 * `id` 是真正传给主进程的值：本地那两条会被 `studio-generate-mlx` 翻成
 * `/v1/models` 里的模型 id。
 */
export const VIDEO_MODELS = [
  { id: "Seedance 2.0", label: "即梦 Seedance 2.0 mini", sub: "云端 · 即梦" },
  { id: "本地 · LTX（MLX）", label: "本地 LTX 2.5", sub: "MLX Serve · 本机 · 快" },
  { id: "本地 · MiniMax（MLX）", label: "本地 MiniMax H3", sub: "MLX Serve · 本机 · 质量高、慢一倍" },
] as const;

export function PopModel({
  current,
  onSelect,
}: {
  current: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="st-pop st-pop--type" onClick={(e) => e.stopPropagation()}>
      <div className="st-pop-head">视频模型</div>
      {VIDEO_MODELS.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`st-pop-item ${current === item.id ? "is-on" : ""}`}
          onClick={() => onSelect(item.id)}
        >
          <span className="st-pop-txt">
            <b>{item.label}</b>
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
  onRatio,
  onResolution,
  onDuration,
  onCount,
}: {
  ratio: string;
  resolution: string;
  durationSec: number;
  count: number;
  onRatio: (r: string) => void;
  onResolution: (res: string) => void;
  onDuration: (d: number) => void;
  onCount: (n: number) => void;
}) {
  return (
    <div className="st-pop st-pop--settings" onClick={(e) => e.stopPropagation()}>
      <SpecPanel
        value={{ res: resolution, dur: durationSec, ratio, n: count }}
        onChange={(patch) => {
          if (patch.ratio !== undefined) onRatio(patch.ratio);
          if (patch.res !== undefined) onResolution(patch.res);
          if (patch.dur !== undefined) onDuration(patch.dur);
          if (patch.n !== undefined) onCount(patch.n);
        }}
        resOptions={STUDIO_RES}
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
const COMPOSER_MODELS = [
  "Seedance 2.0",
  "Kling 4.0",
  "GPT-Image 1",
  "Sora 2",
  "本地 · LTX（MLX）",
  "本地 · MiniMax（MLX）",
] as const;
const COMPOSER_REFS = ["全能参考", "首帧", "尾帧", "风格参考"] as const;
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
function OptList(props: { value: string; options: readonly string[]; onPick: (v: string) => void }) {
  return (
    <div className="st-cv-composer-list">
      {props.options.map((o) => (
        <button
          key={o}
          type="button"
          className={`st-cv-composer-li ${o === props.value ? "is-on" : ""}`}
          onClick={() => props.onPick(o)}
        >
          <span>{o}</span>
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
            <span className={`st-cv-spec-ratio-ico${r.auto ? " is-auto" : ""}`}>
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
          <button
            type="button"
            className="st-cv-composer-thumb-add"
            title={ACCEPT_HINT[ACCEPT_OF_KIND[node.kind]]}
            disabled={picking}
            onClick={() => void addRefs()}
          >
            +
          </button>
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
          text={p.model}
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
              <OptList options={COMPOSER_MODELS} value={p.model} onPick={(v) => props.onParams(node.id, { model: v })} />
            ) : null}
            {pop.which === "ref" ? (
              <OptList options={COMPOSER_REFS} value={p.ref} onPick={(v) => props.onParams(node.id, { ref: v })} />
            ) : null}
            {pop.which === "spec" ? (
              <SpecPanel
                value={p}
                onChange={(patch) => props.onParams(node.id, patch)}
                timed={timed}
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
  onBackToCreate,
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
  onBackToCreate: () => void;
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

  /** 落地页的输入框 / 亮点卡：一句话就是一个文本节点。 */
  const seedNode = (prompt: string, kind: CanvasNodeKind = "text") => {
    const rect = gridRef.current?.getBoundingClientRect();
    const cx = rect ? (rect.width / 2 - view.x) / view.k : 200;
    const cy = rect ? (rect.height / 2 - view.y) / view.k : 200;
    const x = Math.round(cx - 150 + (nodes.length % 3) * 24);
    const y = Math.round(cy - 90 + (nodes.length % 3) * 24);
    onAddNode({ kind, prompt, x, y });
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
        <nav className="st-seg-top" aria-label="创作与画布切换">
          <button type="button" onClick={onBackToCreate}>
            生成
          </button>
          <button type="button" className="is-on">
            画布
          </button>
        </nav>

        <h1 className="st-cv-title">用画布，即刻造梦</h1>

        <button type="button" className="st-cv-new" onClick={() => setEntered(true)}>
          <span className="st-cv-plus">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M12 5v14M5 12h14" strokeLinecap="round" />
            </svg>
          </span>
          <span className="st-cv-new-label">新建画布</span>
        </button>

        <form
          className="st-cv-input"
          onSubmit={(e) => {
            e.preventDefault();
            const text = draft.trim();
            if (!text) return;
            setDraft("");
            setEntered(true);
            seedNode(text);
          }}
        >
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="输入想法、剧本或上传参考，支持 / 使用技能，@ 添加主体，和 Agent 一起创作"
          />
          <button type="submit" className={`st-cv-send ${draft.trim() ? "is-ready" : ""}`} title="开始创作">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9">
              <path d="M8 12.5v-9M4.2 7.2 8 3.5l3.8 3.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </form>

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
                  seedNode(`用「${f.title}」：${f.desc}。`);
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

export function PlainGridView({
  kind,
  onUsePrompt,
}: {
  kind: "explore" | "tools";
  onUsePrompt: (text: string) => void;
}) {
  const config = {
    explore: {
      title: "探索",
      sub: "别人跑通的片子与配方，点一下就把设定带进自己的创作台。",
      items: [
        { title: "产品旋转台 · 15s", desc: "白底棚拍，360° 绕物，适合详情页首屏", tag: "热门", prompt: "白底棚拍产品旋转台 15s，360° 匀速绕物，高光柔顺" },
        { title: "口播切片 · 9 条", desc: "一条长口播自动切 9 条竖版，带字幕与封面", tag: "带货", prompt: "把长口播自动拆成 9 条 9:16 竖版短视频，生成双语字幕与首帧封面" },
        { title: "短剧开场 3 镜", desc: "钩子、冲突、悬念，三镜定一个开场", tag: "短剧", prompt: "短剧开场 3 镜：第 1 镜抓人钩子，第 2 镜正面冲突，第 3 镜反转悬念" },
        { title: "品牌 TVC 30s", desc: "品牌调性、运镜节奏、音乐卡点一次到位", tag: "品牌", prompt: "30s 品牌 TVC：电影级冷暖对比灯光，音乐鼓点卡点切镜" },
      ],
    },
    tools: {
      title: "AI 工具",
      sub: "工作台已接入的工具。每一步都走同一套审批与额度，不在这里绕过。",
      items: [
        { title: "Seedance 2.0", desc: "文 / 图生视频，10s 起，竖版直出", tag: "已就绪", prompt: "使用 Seedance 2.0 生成一段 10s 视频：" },
        { title: "Seedream 5.5", desc: "图像生成与改图，支持多图参考", tag: "已就绪", prompt: "使用 Seedream 5.5 生成 4K 分镜关键帧：" },
        { title: "智能抠像 / 锁脸", desc: "主体与脸部一致性锁定", tag: "已就绪", prompt: "锁定参考图中的主角脸部特征，保持多镜头一致：" },
        { title: "配音 · 声音克隆", desc: "文本转语音，可上传样本克隆", tag: "需授权", prompt: "为当前分镜生成旁白配音：" },
      ],
    },
  }[kind];

  return (
    <div className="st-page-plain">
      <h2>{config.title}</h2>
      <p className="st-page-sub">{config.sub}</p>
      <div className="st-tile-grid">
        {config.items.map((item) => (
          <button
            key={item.title}
            type="button"
            className="st-tile"
            onClick={() => onUsePrompt(item.prompt)}
          >
            <h4>{item.title}</h4>
            <p>{item.desc}</p>
            <span className="st-tile-tag">{item.tag}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function TplView({
  tplKey,
  ratio,
  durationSec,
  onBack,
  onSendShot,
}: {
  tplKey: string;
  ratio: string;
  durationSec: number;
  onBack: () => void;
  onSendShot: (prompt: string) => void;
}) {
  const meta = TPL_COPY[tplKey] ?? TPL_COPY.story!;
  const [story, setStory] = useState(meta.story);

  const shots = [
    { no: 1, desc: "推门，雨珠从衣摆滴到地面", dur: "4s", state: "已完成", act: "重做" },
    { no: 2, desc: "特写：杯子推过台面", dur: "3s", state: "待生成", act: "投这一镜" },
    { no: 3, desc: "拉远，玻璃上的霓虹与雨痕", dur: "3s", state: "待生成", act: "投这一镜" },
  ];

  return (
    <div className="st-tpl-view">
      <div className="st-tpl-head">
        <button type="button" className="st-back-btn" onClick={onBack}>
          ‹ 回创作台
        </button>
        <div>
          <h2>{meta.title}</h2>
          <p>{meta.sub}</p>
        </div>
      </div>

      <div className="st-tpl-body">
        <div className="st-tpl-panel">
          <h3>这一页的设定</h3>
          <div className="st-tpl-field">
            <label>故事一句话</label>
            <input
              className="st-tpl-ctrl"
              value={story}
              onChange={(e) => setStory(e.target.value)}
            />
          </div>
          <div className="st-tpl-field is-two">
            <div>
              <label>时长</label>
              <div className="st-tpl-ctrl">{durationSec}s <span className="st-arrow">▾</span></div>
            </div>
            <div>
              <label>画幅</label>
              <div className="st-tpl-ctrl">{ratio} <span className="st-arrow">▾</span></div>
            </div>
          </div>
          <div className="st-tpl-field is-two">
            <div>
              <label>模型</label>
              <div className="st-tpl-ctrl">Seedance 2.0 <span className="st-arrow">▾</span></div>
            </div>
            <div>
              <label>拆镜数</label>
              <div className="st-tpl-ctrl">3 镜 <span className="st-arrow">▾</span></div>
            </div>
          </div>
          <div className="st-tpl-actions">
            <button
              type="button"
              className="st-tpl-go"
              onClick={() => onSendShot(`【${meta.title}】${story}（${durationSec}s · ${ratio} · 拆 3 镜）`)}
            >
              生成分镜
            </button>
          </div>
        </div>

        <div className="st-tpl-panel">
          <h3>分镜表</h3>
          <table className="st-shot-table">
            <thead>
              <tr>
                <th>镜</th>
                <th>画面</th>
                <th>时长</th>
                <th>状态</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shots.map((s) => (
                <tr key={s.no}>
                  <td>{s.no}</td>
                  <td>{s.desc}</td>
                  <td>{s.dur}</td>
                  <td className="st-shot-state">{s.state}</td>
                  <td>
                    <button
                      type="button"
                      className="st-go-mini"
                      onClick={() => onSendShot(`【${meta.title} · 第 ${s.no} 镜】${s.desc}（${s.dur} · ${ratio}）`)}
                    >
                      {s.act}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="st-tpl-note">「投这一镜」= 一次等价发送，走同一套门控与审批。</p>
        </div>
      </div>
    </div>
  );
}
