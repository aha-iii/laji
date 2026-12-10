/**
 * 创造模式 · 主区（严格对齐 docs/prototypes/studio-creator-mode.html 的 .stage-wrap）。
 *
 * 结构：
 *   - 右上角不再有任何悬浮胶囊/额度/头像（原型里的商业化入口已全部移除）
 *   - 创作舞台 .st-stage（点阵暗色底）：
 *       1. 居中大标题 .st-hero-title（你好，今天想要创作什么？）
 *       2. 居中 386×50 大号胶囊分段 .st-seg-top（生成 / 画布）
 *       3. 920px 输入卡 .st-comp-card（+ 参考槽 / 富文本占位输入框 + / @ 键盘徽章 / 右上展开 / 底部 Agent模式▾ + 创作设置 + 技能 + @ + 模型 + 圆形发送↑）
 *       4. 三个弹出浮层：生成类型 / 全部技能 3 列大面板 / 创作设置（画幅 6 格 + 分辨率 + 时长滑块）
 *   - 切换视图：canvas（节点画布）/ explore（探索）/ tools（AI 工具）/ assets（资产和主体）/ tpl（模板独立页）/ chat（真实会话 ChatView）
 */

import type { SessionViewProps } from "@laji/ui/session-view-types";
import type { SendOptions } from "@laji/client-core/shared/messages";
import type { UiMode } from "@laji/client-core/shared/model";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";

import { StudioAgentStage } from "./StudioAgentStage";
import {
  activePage,
  activeSpec,
  activeTplOf,
  addCanvasNode,
  canvasEdgesOf,
  canvasDocsOf,
  canvasNodesOf,
  clearCanvas,
  loadCanvasDoc,
  openDramaCanvas,
  openCanvasDocOf,
  removeCanvasDoc,
  renameCanvasDoc,
  carryOn,
  addJob,
  closeJob,
  draftOf,
  scriptOf,
  setScriptText,
  jobOf,
  jobsOf,
  jobsOfPage,
  jobsOfThread,
  threadOf,
  openJob,
  patchJob,
  markJobStarted,
  durationSecOf,
  fpsOf,
  setFps,
  stepsOfQuality,
  genModeOf,
  getSnapshot,
  genCountOf,
  setGenCount,
  openTpl,
  linkCanvasNodes,
  patchCanvasNode,
  ratioOf,
  refModeOf,
  removeCanvasNode,
  unlinkCanvasNodes,
  resolutionOf,
  dramaOpenOf,
  setDramaCover,
  setDramaOpen,
  createDrama,
  dramaById,
  dramasOf,
  addEpisode,
  episodesOf,  episodeOf,
  episodePage,
  removeEpisode,
  removeDrama,
  renameDrama,
  pinDrama,
  DRAMA_SPEC_ID,
  openPage,
  addShot,
  attachTake,
  insertShot,
  moveShot,
  pickTake,
  removeShot,
  resetShots,
  shotState,
  shotsOf,
  takesOf,
  updateShot,
  setCarry,
  setDraft,
  setDramaSpec,
  setDurationSec,
  setParam,
  setGenMode,
  setRatio,
  setRefMode,
  setResolution,
  setTopView,
  subscribe,
  topViewOf,
  setVideoModel,
  imageModelOf,
  setImageModel,
  videoModelOf,
  withSettings,
} from "./store";
import type { StudioDrama } from "./store";
import { modelLabel } from "./studio-models";
import { pickStudioUpload, importStudioFiles, importProjectPackFiles, studioGenerate, cancelStudioGenerate, studioActiveJobs, studioJobResults, drawStudioKeyframes, setStudioDramaScope } from "../studio-bridge";
import { dramaDirOf } from "../../shared/drama-dir";
import { shotSec } from "./format";
import { onDesktopEvent } from "../bridge";
import { createPortal } from "react-dom";

import { MediaLightbox, MediaPeek, RefThumb, ResultPreview, VideoThumb } from "./StudioMedia";
import { AssetsView, EpisodePlayer, type AssetEpisode } from "./StudioAssets";
import type { StudioAssetItem, StudioProjectPackResult, StudioUploadItem } from "../../shared/desktop-messages";
import {
  CanvasView,
  ExploreView,
  ToolsView,
  PopSettings,
  PopSkill,
  PopModel,
  PopMode,
  PopRef,
  TplView,
  type DramaShot,
  VIDEO_MODELS,
  IMAGE_MODELS,
  isImageModel,
  capsNote,
} from "./StudioSubViews";
import { StudioV8Home } from "./v8/StudioV8Home";
import type { V8HomeProject } from "./v8/StudioV8Home";
import type { V8Gen } from "./v8/StudioV8GenBar";
import { StudioV8Workbench } from "./v8/StudioV8Workbench";
import { applyPackToProject } from "./v8/packApply";
import { V8_GENRES, V8_STYLES } from "./v8/studioV8HomeData";
import { studioRefCaps } from "../../shared/studio-model-caps";
import { castSheetOf, splitScript, scriptBody, scriptEpisodes, type ShotSeed } from "./v8/scriptOps";
import { saveCastSheet } from "./v8/castSheetStore";
import { mediaKindOfRel, studioMediaUrl } from "../../shared/studio-media-path";
import type { StudioJob } from "./store";

const NO_ATTACH = { attachActiveFile: false, attachSelection: false } as const;

/**
 * 同一条会话 + 同一套参数在这个窗口内重复提交，只当一次：
 * 双击、回车的重复事件、输入法选词补的那下回车，都不该多出一条会话。
 * 真要再跑一版，改个参数或等一会儿；改参数的不受这条限制。
 */
const RESUBMIT_GUARD_MS = 3000;
/** 参考图名额：ComfyUI 那条能接 6 个（含首帧），提示词里的编号按这个数算。 */
const MAX_REF_IMAGES = 6;
/** 声线名额：节点的 `ref_audios` 只开了 3 个槽。 */
const MAX_REF_AUDIOS = 3;
/** 参考位里哪些是声线：不占图片名额，也不当下钪缩图排。 */
const AUDIO_REF_RE = /\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i;
const isAudioRef = (rel: string): boolean => AUDIO_REF_RE.test(rel);

/** 项目名取第一句前 16 字：首页卡片只留一行，截断后仍能认出这是哪一部。 */
function dramaTitle(text: string): string {
  const first = (text.split(/[。！？!?\n]/)[0] ?? "").trim();
  if (first === "") return "未命名短剧";
  return first.length > 16 ? `${first.slice(0, 16)}…` : first;
}

/**
 * 首页上传的文稿块：`【文件名】` 开头的那一段。
 *
 * `StudioV8Home` 把读到的文稿拼成 `正文\n\n【名字】\n内容`，这里按同一个格式切回来——
 * 没这一步，上传的剧本就只被当成一句提示词，正文根本落不进工作台。
 */
function scriptDocs(prompt: string): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  const re = /【([^】\n]{1,80})】\n([\s\S]*?)(?=\n{2}【[^】\n]{1,80}】\n|$)/g;
  let m = re.exec(prompt);
  while (m !== null) {
    const text = (m[2] ?? "").trim();
    if (text !== "") out.push({ name: (m[1] ?? "").trim(), text });
    m = re.exec(prompt);
  }
  return out;
}

/** 剧名优先看剧本里的 `# 标题`，其次文件名，最后才用正文第一句。 */
function scriptTitle(text: string, fileName: string, prompt: string): string {
  const head = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^#{1,2}\s+\S/.test(l));
  const fromHead = head === undefined ? "" : head.replace(/^#{1,2}\s+/, "").trim();
  if (fromHead !== "" && fromHead.length <= 20) return fromHead;
  const fromName = fileName.replace(/\.[^.]+$/, "").trim();
  if (fromName !== "") return fromName.length > 16 ? `${fromName.slice(0, 16)}…` : fromName;
  return dramaTitle(prompt);
}

type GenState =
  | { status: "idle" }
  | {
      status: "running";
      jobId: string;
      /** 出图还是出片：卡片上的参数和进度分母都按它分开。 */
      kind: "image" | "video";
      /** 这一单的全部参数：卡片上要如实写清楚，用户才知道自己在等什么。 */
      model: string;
      ratio: string;
      secs: number;
      res: string;
      refs: number;
      startedAt: number;
    }
  | { status: "done"; relPath: string; bytes?: number; elapsedMs?: number }
  | { status: "failed"; error: string; canceled?: boolean };

/** 比例字符串 → 媒体框用的 CSS 值与形态分档（决定基准高度）。 */
function ratioBox(value: string): { css: string; num: string; shape: "wide" | "flat" | "square" | "tall" } {
  const [rawW, rawH] = value.split(":");
  const w = Number(rawW);
  const h = Number(rawH);
  const okW = Number.isFinite(w) && w > 0 ? w : 16;
  const okH = Number.isFinite(h) && h > 0 ? h : 9;
  const n = okW / okH;
  const shape = n >= 1.7 ? "wide" : n >= 1.2 ? "flat" : n >= 0.9 ? "square" : "tall";
  return { css: `${okW} / ${okH}`, num: String(Number(n.toFixed(4))), shape };
}

function aspectOf(value: string): "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4" | undefined {
  const ok = ["16:9", "9:16", "1:1", "21:9", "4:3", "3:4"] as const;
  return ok.find((v) => v === value);
}

/** 工作台的 `1080P` 口径 → 主进程的分辨率参数。4K 只对出图有意义。 */
function resolutionParam(value: string): "480p" | "720p" | "1080p" | "4K" {
  const lower = value.toLowerCase();
  return lower.startsWith("4k")
    ? "4K"
    : lower.startsWith("1080")
      ? "1080p"
      : lower.startsWith("480")
        ? "480p"
        : "720p";
}

/** 毫秒 → `1:05`。卡片上的计时用这个，比“已用 65 秒”好认。 */
/** 作品时间：今天只给时分，其余带月日。列表里空间小，不写年份。 */
function shortTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (d.toDateString() === new Date().toDateString()) return `今天 ${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

/**
 * 估一个「大概要等多久」。
 *
 * 基准来自实测：832×480 / 25 帧 / LTX ≈ 27s，按帧数和像素数线性放大，
 * MiniMax 再乘 2。只是为了让进度条有个分母，到 96% 就停住等真实结果。
 */
function estimateMs(secs: number, res: string, model: string): number {
  const lower = res.toLowerCase();
  // 图片是一次同步往返，不出帧：分母只看像素分档，不看时长。
  if (isImageModel(model)) {
    const mult = lower.startsWith("4k") ? 4 : lower.startsWith("1080") || lower.startsWith("2k") ? 2.2 : lower.startsWith("480") ? 0.5 : 1;
    // 本机出图是纯算力：720P 实测 70~90 秒，比云端慢一个量级，不调底数进度条会一直停在 20%。
    const local = model.includes("MLX") ? 3.2 : 1;
    return Math.max(6_000, Math.round(26_000 * mult * local));
  }
  const pixels = lower.startsWith("1080") ? 2.2 : lower.startsWith("480") ? 0.45 : 1;
  const slow = model.toLowerCase().includes("minimax") ? 2 : 1;
  const frames = Math.max(9, Math.round((Math.max(1, secs) * 24) / 8) * 8 + 1) / 121;
  return Math.max(8_000, Math.round(300_000 * pixels * slow * frames));
}

/* ── 对话页底部的输入卡（即梦那条 composer） ─────────────────────── */

/** 卡片上能选的比例：只列 `aspectOf` 认得、真能交给主进程的那几个。 */
const CARD_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
/** 分辨率口径与创作页一致（大写 P），主进程侧再转小写。 */
const CARD_RES = ["480P", "720P", "1080P"] as const;
/** 出图能真拿到 4K，出片没有这个档：两边共用一个数组就会有一个选项永远不生效。 */
const CARD_RES_IMAGE = ["480P", "720P", "1080P", "4K"] as const;
/** 时长刻度：真实范围由创作页的滑块卡住，这里只给几档常用值。 */
const CARD_SECS = [5, 10, 15, 20, 25, 30] as const;

/* ── 模式球：视频 / 图片 / Agent 收成一颗，悬停沿弧线展开 ────────── */
const MD_ICON: Record<"video" | "image" | "agent", string> = {
  // 摄像机（视频）／相框·山日（图片）／四角星芒（Agent），24 坐标线性图标
  video: '<rect x="2.5" y="7" width="11" height="10" rx="2"/><path d="M13.5 10.8 19 7.5v9l-5.5-3.3"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="9.5" r="1.6"/><path d="M4 18l4.5-4.5 3 3L16 13l4 5"/>',
  agent: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z"/>',
};
const MD_COLOR: Record<"video" | "image" | "agent", string> = {
  video: "#7c6bff",
  image: "#ff7ab8",
  agent: "#45cfff",
};

/* 两版对比：只做并排——左边一版、右边一版，各自完整一屏，看差异不用对时间轴。 */
function CompareLayer(props: {
  a: StudioJob;
  b: StudioJob;
  label: (model: string) => string;
  onClose: () => void;
}) {
  const { label, onClose } = props;
  const relOf = (j: StudioJob): string | undefined =>
    j.status === "done" && j.relPath !== undefined && j.relPath !== "" ? j.relPath : undefined;
  const kindOf = (j: StudioJob) => ((j.kind ?? "video") === "image" ? "图片" : "视频");
  const [newer, older] = props.a.createdAt >= props.b.createdAt ? [props.a, props.b] : [props.b, props.a];
  const relNew = relOf(newer);
  const relOld = relOf(older);

  const rows: Array<[string, string, string]> = [
    ["提示词", newer.prompt, older.prompt],
    ["模型", label(newer.model), label(older.model)],
    ["类型", kindOf(newer), kindOf(older)],
    ["比例", newer.ratio, older.ratio],
    ["分辨率", newer.res, older.res],
    ["时长", `${newer.secs}s`, `${older.secs}s`],
    ["素材", `${(newer.refPaths ?? []).length} 个`, `${(older.refPaths ?? []).length} 个`],
    ["结果", relNew === undefined ? "没有出片" : "已出片", relOld === undefined ? "没有出片" : "已出片"],
  ];
  const diff = rows.filter(([, x, y]) => x !== y).length;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="st-cmp" role="dialog" aria-modal="true" aria-label="两版对比">
      <div className="st-cmp-top">
        <span className="st-cmp-name">两版对比</span>
        <span className="st-cmp-sub">{diff === 0 ? "参数一致，只有画面不同" : `${diff} 项不同`}</span>
        <span className="st-rnd-spacer" />
        <button type="button" className="st-cmp-x" aria-label="关闭对比" onClick={onClose}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <div className="st-cmp-body" data-mode="split">
        <div className="st-cmp-cols">
          {[
            { j: newer, rel: relNew, tag: "较新" },
            { j: older, rel: relOld, tag: "较早" },
          ].map(({ j, rel, tag }) => (
            <section key={j.id} className="st-cmp-card">
              <div className="st-cmp-media">
                {rel === undefined ? (
                  <span className="st-cmp-empty">这一版没有出片</span>
                ) : (
                  <ResultPreview rel={rel} />
                )}
              </div>
              <div className="st-cmp-info">
                <header className="st-cmp-cardh">
                  <span className={`st-cmp-tag is-${tag === "较新" ? "new" : "old"}`}>{tag}</span>
                  <span className="st-rnd-spacer" />
                  <span className={`st-cmp-state${rel === undefined ? " is-void" : ""}`}>
                    {rel === undefined ? "没有出片" : "已出片"}
                  </span>
                </header>
                <p className="st-cmp-cardq">{j.prompt}</p>
                <dl className="st-cmp-meta">
                  <div>
                    <dt>模型</dt>
                    <dd>{label(j.model)}</dd>
                  </div>
                  <div>
                    <dt>类型</dt>
                    <dd>{kindOf(j)}</dd>
                  </div>
                  <div>
                    <dt>画幅</dt>
                    <dd>{j.ratio}</dd>
                  </div>
                  <div>
                    <dt>规格</dt>
                    <dd>{j.res}</dd>
                  </div>
                  <div>
                    <dt>时长</dt>
                    <dd>{j.secs}s</dd>
                  </div>
                </dl>
                <div className="st-cmp-cardr">
                  <span className="st-cmp-k">素材</span>
                  {(j.refPaths ?? []).length === 0 ? (
                    <span className="st-cmp-noref">无</span>
                  ) : (
                    <div className="st-cmp-refs">
                      {(j.refPaths ?? []).map((r) => (
                        <span
                          key={r}
                          className="st-cmp-ref"
                          style={{ backgroundImage: `url(${studioMediaUrl(r)})` }}
                          title={r}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </section>
          ))}
        </div>
      </div>

      <div className="st-cmp-foot">
        <span className="st-cmp-hint">Esc 退出</span>
      </div>
    </div>
  );
}

function MdGlyph(props: { inner: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: props.inner }}
    />
  );
}

/* 工具条左端的模式 chip：视频 / 图片 / Agent，点开向上弹三态列表。 */
const HOME_MODES = [
  { key: "video", mode: "视频生成", icon: MD_ICON.video, color: MD_COLOR.video },
  { key: "image", mode: "图片生成", icon: MD_ICON.image, color: MD_COLOR.image },
  { key: "agent", mode: "Agent 模式", icon: MD_ICON.agent, color: MD_COLOR.agent },
] as const;

/** chips 行的小星标：即梦那颗 ✳，比每个 chip 都画一条 SVG 更贴那张卡。 */
const SPARK = "✳";

function ComposerChip(props: {
  glyph: string;
  label: string;
  open: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`st-composer-chip ${props.open ? "is-open" : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        props.onClick();
      }}
    >
      <span className="st-composer-spark" aria-hidden="true">
        {props.glyph}
      </span>
      <span className="st-composer-chip-txt">{props.label}</span>
      <svg className="st-composer-caret" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4.2 6.6 8 10.2l3.8-3.6" />
      </svg>
    </button>
  );
}

/**
 * 参数胶囊点开的那一块：画幅 / 分辨率 / 时长三组并排，没有会员分级。
 *
 * 没有第四组「数量」——`studioGenerate` 的参数里没有 count，一单就出一条，
 * 摆一个选不到的「1个」上去只会骗人。
 */
function ComposerParamsPop(props: {
  ratio: string;
  res: string;
  secs: number;
  /** 出图没有时长这一组：摆一个不起作用的滑块只会骗人。 */
  timed?: boolean;
  resOptions?: readonly string[];
  onRatio: (v: string) => void;
  onRes: (v: string) => void;
  onSecs: (v: number) => void;
}) {
  const resOptions = props.resOptions ?? CARD_RES;
  return (
    <div className="st-composer-pop st-composer-pop--params" onClick={(e) => e.stopPropagation()}>
      <div className="st-composer-group">
        <div className="st-composer-pop-head">画幅</div>
        <div className="st-composer-grid">
          {CARD_RATIOS.map((v) => (
            <button
              key={v}
              type="button"
              className={`st-composer-opt ${v === props.ratio ? "is-on" : ""}`}
              onClick={() => props.onRatio(v)}
            >
              <b>{v}</b>
            </button>
          ))}
        </div>
      </div>
      <div className="st-composer-group">
        <div className="st-composer-pop-head">分辨率</div>
        <div className="st-composer-grid st-composer-grid--2">
          {resOptions.map((v) => (
            <button
              key={v}
              type="button"
              className={`st-composer-opt ${v === props.res ? "is-on" : ""}`}
              onClick={() => props.onRes(v)}
            >
              <b>{v}</b>
            </button>
          ))}
        </div>
      </div>
      {props.timed === false ? null : (
        <div className="st-composer-group">
          <div className="st-composer-pop-head">时长</div>
          <div className="st-composer-grid">
            {CARD_SECS.map((v) => (
              <button
                key={v}
                type="button"
                className={`st-composer-opt ${v === props.secs ? "is-on" : ""}`}
                onClick={() => props.onSecs(v)}
              >
                <b>{v}s</b>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 成品下面那张输入卡：改提示词和参数再生成一条。
 *
 * 参数全部来自记录本身（打开哪条就预填哪条），发送时原样交给 `studioGenerate`——
 * 和创作页那台机器是同一个入口，不另开一套。
 */
function ComposerCard(props: {
  initialPrompt: string;
  initialModel: string;
  initialRatio: string;
  initialRes: string;
  initialSecs: number;
  /** 这条记录是图还是片：决定模型清单、时长要不要摆。 */
  kind?: "image" | "video";
  busy: boolean;
  onSend: (p: { prompt: string; model: string; ratio: string; res: string; secs: number }) => void;
  /** 这张卡自带的参考素材：图片才真发给模型，视频/音频只在这条里预览。 */
  refs: StudioUploadItem[];
  onPickRefs: () => void;
  onRemoveRef: (rel: string) => void;
  /** 粘贴 / 拖进来的图片、文件、视频：和参考位同一个去处。 */
  onIngestFiles: (files: File[]) => void;
}) {
  const [prompt, setPrompt] = useState(props.initialPrompt);
  const [model, setModel] = useState(props.initialModel);
  const [ratio, setRatio] = useState(props.initialRatio);
  const [res, setRes] = useState(props.initialRes);
  const [secs, setSecs] = useState(props.initialSecs);
  const [pop, setPop] = useState<"model" | "params" | "skill" | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [grown, setGrown] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const isImage = props.kind === "image";
  const modelList = isImage ? IMAGE_MODELS : VIDEO_MODELS;

  useEffect(() => {
    if (pop === null) return;
    const close = () => setPop(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPop(null);
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [pop]);

  // 输入框跟着内容长高：默认最多 3 行，点放大后给到 8 行，不出内滚动条。
  useEffect(() => {
    const el = areaRef.current;
    if (el === null) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(grown ? 210 : 74, Math.max(grown ? 120 : 24, el.scrollHeight))}px`;
  }, [prompt, grown]);

  const canSend = prompt.trim() !== "" && !props.busy;
  const submit = () => {
    if (!canSend) return;
    props.onSend({ prompt: prompt.trim(), model, ratio, res, secs });
  };

  // 参考位摆不摆、能摆几个，跟着所选模型自己的能力走。
  const refCaps = studioRefCaps(model);
  const refFull = refCaps !== null && props.refs.length >= refCaps.max;
  const refTitle =
    refCaps === null
      ? ""
      : refFull
        ? `这个模型最多 ${refCaps.max} 张参考图`
        : `添加${refCaps.accepts.includes("image") ? "参考图" : "参考素材"}（最多 ${refCaps.max} 张）`;
  const pickRefs = () => {
    if (refFull) return;
    props.onPickRefs();
  };

  return (
    <div
      className={`st-composer${dragOver ? " is-drop" : ""}`}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData?.files ?? []);
        if (files.length === 0) return;
        e.preventDefault();
        props.onIngestFiles(files);
      }}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes("Files")) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        const files = Array.from(e.dataTransfer.files);
        setDragOver(false);
        if (files.length === 0) return;
        e.preventDefault();
        props.onIngestFiles(files);
      }}
    >
      {/* 首排：最左参考位，右边是提示词。参考位空着就是虚线 +，有货就排缩略图。 */}
      <div className="st-composer-row">
        {refCaps === null ? null : props.refs.length === 0 ? (
          <button
            type="button"
            className="st-composer-ref"
            title={refTitle}
            aria-label="添加参考图"
            onClick={pickRefs}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 3.4v9.2M3.4 8h9.2" />
            </svg>
          </button>
        ) : (
          <div
            className="st-composer-refs"
            role="button"
            tabIndex={0}
            title={`已选 ${props.refs.length} 个参考，点一下继续添加`}
            onClick={pickRefs}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                props.onPickRefs();
              }
            }}
          >
            {props.refs.slice(0, 4).map((r) => (
              <span
                key={r.rel}
                className="st-composer-thumb"
                title={
                  r.kind === "image" ? r.name : `只用图片当参考，视频仅预览：${r.name}`
                }
              >
                <RefThumb rel={r.rel} />
                <button
                  type="button"
                  className="st-composer-thumb-x"
                  title="移除这个参考"
                  aria-label={`移除 ${r.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onRemoveRef(r.rel);
                  }}
                >
                  ×
                </button>
              </span>
            ))}
            {props.refs.length > 4 ? (
              <i className="st-composer-thumb-more">+{props.refs.length - 4}</i>
            ) : null}
          </div>
        )}
        <textarea
          ref={areaRef}
          className="st-composer-prompt"
          rows={1}
          value={prompt}
          placeholder="说说想要什么画面；改完提示词点 ↑ 就再生成一版，旧的一版留着"
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
      </div>
      <button
        type="button"
        className={`st-composer-expand ${grown ? "is-on" : ""}`}
        title={grown ? "收起输入框" : "展开输入框"}
        aria-label={grown ? "收起输入框" : "展开输入框"}
        onClick={() => setGrown((v) => !v)}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M9.6 2.8h3.6v3.6M6.4 13.2H2.8V9.6M13.2 2.8 9.4 6.6M2.8 13.2l3.8-3.8" />
        </svg>
      </button>

      <div className="st-composer-bar">
        <div className="st-composer-chips">
          {/* 类型由这条记录的 kind 决定，不摆一个点不动的 ⌄ */}
          <span
            className={`st-composer-pill is-${isImage ? "image" : "video"}`}
            title={isImage ? "这个工作台直接出图，走 provider 生图" : "这个工作台直接出视频，走 provider 出片"}
          >
            <span className="st-composer-spark" aria-hidden="true">
              {SPARK}
            </span>
            {isImage ? "图片生成" : "视频生成"}
          </span>

          <div className="st-composer-slot">
            <ComposerChip
              glyph={SPARK}
              label={model === "" ? "默认模型" : modelLabel(model)}
              open={pop === "model"}
              onClick={() => setPop((p) => (p === "model" ? null : "model"))}
            />
            {pop === "model" ? (
              <div className="st-composer-pop" onClick={(e) => e.stopPropagation()}>
                <div className="st-composer-pop-head">{isImage ? "图片模型" : "视频模型"}</div>
                {modelList.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`st-composer-opt ${m.id === model ? "is-on" : ""}`}
                    onClick={() => {
                      setModel(m.id);
                      setPop(null);
                    }}
                  >
                    <b>{m.label}</b>
                    <small>
                      {m.sub} · {capsNote(m.id)}
                    </small>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="st-composer-slot">
            <button
              type="button"
              className={`st-composer-chip st-composer-chip--params ${pop === "params" ? "is-open" : ""}`}
              title="画幅 · 分辨率 · 时长"
              onClick={(e) => {
                e.stopPropagation();
                setPop((p) => (p === "params" ? null : "params"));
              }}
            >
              <span className="st-composer-seg">{ratio}</span>
              <span className="st-composer-seg">{res}</span>
              {isImage ? null : <span className="st-composer-seg">{secs}s</span>}
              <svg className="st-composer-caret" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4.2 6.6 8 10.2l3.8-3.6" />
              </svg>
            </button>
            {pop === "params" ? (
              <ComposerParamsPop
                ratio={ratio}
                res={res}
                secs={secs}
                timed={!isImage}
                {...(isImage ? { resOptions: CARD_RES_IMAGE } : {})}
                onRatio={setRatio}
                onRes={setRes}
                onSecs={setSecs}
              />
            ) : null}
          </div>

          {/* 技能走的是创作台那个真实面板，选了就开对应模板 */}
          <div className="st-composer-slot st-composer-slot--up">
            <button
              type="button"
              className={`st-composer-ico ${pop === "skill" ? "is-on" : ""}`}
              title="技能"
              aria-label="技能"
              onClick={(e) => {
                e.stopPropagation();
                setPop((p) => (p === "skill" ? null : "skill"));
              }}
            >
              <span aria-hidden="true">✦</span>
              <span className="st-composer-ico-txt">技能</span>
            </button>
            {pop === "skill" ? (
              <PopSkill
                onPickTpl={(tplKey) => {
                  setPop(null);
                  openTpl(tplKey);
                }}
              />
            ) : null}
          </div>
        </div>

        <div className="st-composer-acts">
          <button
            type="button"
            className={`st-send-btn st-composer-send ${canSend ? "is-ready" : ""}`}
            disabled={!canSend}
            title={props.busy ? "这一条还在生成" : "生成"}
            aria-label="生成"
            onClick={submit}
          >
            {props.busy ? (
              <span className="st-composer-spin" aria-hidden="true" />
            ) : (
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
                <path d="M8 12.6V4M4.4 7.6 8 4l3.6 3.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 项目包导入的浮层提示：标题一行，明细一行一条，别拼成一长句。 */
type PackNoteTone = "busy" | "ok" | "warn" | "error";
type PackNote = { tone: PackNoteTone; title: string; lines: string[] };

/** 提示条左侧的图标：转圈 / 勾 / 感叹 / 叉，跟着语气换颜色。 */
function PackNoteIcon({ tone }: { tone: PackNoteTone }) {
  const common = {
    width: 15,
    height: 15,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2.2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (tone === "busy") {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="8.6" strokeOpacity=".25" />
        <path d="M20.6 12a8.6 8.6 0 0 0-8.6-8.6" />
      </svg>
    );
  }
  if (tone === "ok") {
    return (
      <svg {...common}>
        <path d="m5 12.6 4.7 4.7L19.2 6.8" />
      </svg>
    );
  }
  if (tone === "warn") {
    return (
      <svg {...common}>
        <path d="M12 5.2v8.6" />
        <circle cx="12" cy="18.4" r="1.15" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="m7.2 7.2 9.6 9.6M16.8 7.2l-9.6 9.6" />
    </svg>
  );
}

export function StudioSessionView(props: SessionViewProps) {
  const ui = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const spec = activeSpec(ui);
  const page = activePage(ui);
  const topView = topViewOf(ui);
  const activeTpl = activeTplOf(ui);
  const genMode = genModeOf(ui);
  const ratio = ratioOf(ui);
  const resolution = resolutionOf(ui);
  const durationSec = durationSecOf(ui);
  const fps = fpsOf(ui);
  const count = genCountOf(ui);
  const videoModel = videoModelOf(ui);
  const imageModel = imageModelOf(ui);
  /** 出图模式下真正的模型：“图片生成”用图片清单，“视频生成”用视频清单。 */
  const stageKind: "image" | "video" = genMode === "图片生成" ? "image" : "video";
  const stageModel = stageKind === "image" ? imageModel : videoModel;
  const stageModelLabel =
    (IMAGE_MODELS.find((m) => m.id === stageModel) ?? VIDEO_MODELS.find((m) => m.id === stageModel))?.label ?? stageModel;
  const canvasNodes = canvasNodesOf(ui);
  /**
   * 短剧首页「我的短剧」：一部一卡，点哪张进哪张。卡是「一部短剧」不是某一集，
   * 所以镜数/字数/进度都跨这一部下面所有集汇总。
   */
  /**
   * 已出片：至少有一条跑完并且真落了文件。
   * 挑没挑版本（pick）是另一回事——没挑的镜已经有画面可看，不该算 0。
   */
  const hasFilm = (shot: Parameters<typeof shotState>[0]): boolean =>
    takesOf(shot, ui).some((j) => j.status === "done" && (j.relPath ?? "") !== "");
  /** 这一镜当前算数的成片：定过版就用定版，否则取最后一版；空串 = 还没出片。 */
  const filmRelOf = (shot: Parameters<typeof shotState>[0]): string => {
    const ids = shot.pick === undefined ? [...shot.takes].reverse() : [shot.pick];
    for (const id of ids) {
      const j = jobOf(id, ui);
      if (j !== undefined && j.status === "done" && (j.relPath ?? "") !== "") return j.relPath ?? "";
    }
    return "";
  };
  const dramaProjects: (V8HomeProject & { episodes: AssetEpisode[]; running: boolean })[] = dramasOf(ui).map((d) => {
    const eps = episodesOf(d);
    const cards = eps.flatMap((ep) => shotsOf(DRAMA_SPEC_ID, episodePage(d, ep), ui));
    const done = cards.filter(hasFilm).length;
    const words = eps.reduce(
      (n, ep) => n + scriptOf(DRAMA_SPEC_ID, episodePage(d, ep), ui).trim().length,
      0,
    );
    /**
     * 封面：自己设的上传封面 > 这一部里第一张出好的图 > 第一镜的首帧。
     * 都没有就留空显示占位图标——不去认领同一页上别的产物当门面。
     */
    let thumb = "";
    let thumbKind: "image" | "video" = "image";
    let filmOnly = "";
    if ((d.cover ?? "") !== "") {
      thumb = studioMediaUrl(d.cover ?? "");
      thumbKind = mediaKindOfRel(d.cover ?? "") === "video" ? "video" : "image";
    }
    for (const c of cards) {
      if (thumb !== "") break;
      if (!hasFilm(c)) {
        if (c.firstRel !== undefined) thumb = studioMediaUrl(c.firstRel);
        continue;
      }
      const ids = c.pick === undefined ? [...c.takes].reverse() : [c.pick];
      for (const id of ids) {
        const j = jobOf(id, ui);
        const rel = j?.relPath ?? "";
        if (rel === "") continue;
        if ((j?.kind ?? mediaKindOfRel(rel)) === "image") {
          thumb = studioMediaUrl(rel);
          break;
        }
        /* 只有成片、没静帧：先记下，整部都没图时拿它当封面（播放器直接停在第一帧） */
        if (filmOnly === "") filmOnly = rel;
      }
      if (thumb === "" && c.firstRel !== undefined) thumb = studioMediaUrl(c.firstRel);
    }
    if (thumb === "" && filmOnly !== "") {
      thumb = studioMediaUrl(filmOnly);
      thumbKind = "video";
    }
    return {
      id: d.id,
      title: d.name,
      sub:
        cards.length === 0
          ? words === 0
            ? "刚开 · 还没有正文"
            : `${words.toLocaleString()} 字 · 还没拆镜`
          : `${eps.length} 集 · ${cards.length} 镜 · ${done} 已出片`,
      thumb,
      thumbKind,
      pct:
        cards.length === 0
          ? Math.min(100, Math.round((words / 3000) * 100))
          : Math.round((done / cards.length) * 100),
      eps: `${eps.length} 集`,
      pinned: (d.pinned ?? 0) > 0,
      /* 只有真有镜在跑才亮黄点：以前那颗点是一直亮的。 */
      running: eps.some((ep) =>
        shotsOf(DRAMA_SPEC_ID, episodePage(d, ep), ui).some((s) => shotState(s, ui) === "run"),
      ),
      /* 按集播放用：每集按分镜顺序把已出片的镜排好，空镜跳过不占位。 */
      episodes: eps.map((ep) => ({
        id: ep.id,
        name: ep.name,
        rels: shotsOf(DRAMA_SPEC_ID, episodePage(d, ep), ui)
          .slice()
          .sort((a, b) => a.no - b.no)
          .map(filmRelOf)
          .filter((rel) => rel !== ""),
      })),
    };
  });
  /** 正在看的这一部、第几集：集是页，每集自己的草稿/分镜/成片各管各的。 */
  const openDrama = dramaById(page.id, ui) ?? episodeOf(page.id, ui)?.drama ?? null;
  const openEps = openDrama === null ? [] : episodesOf(openDrama);
  const openEpAt = Math.max(
    0,
    openDrama === null ? 0 : openEps.findIndex((ep) => episodePage(openDrama, ep) === page.id),
  );
  /** 顶栏集列表：每集的镜数与已出片数，切集一眼看出哪集没做完。 */
  const openEpList =
    openDrama === null
      ? []
      : openEps.map((ep) => {
          const pid = episodePage(openDrama, ep);
          const cards = shotsOf(DRAMA_SPEC_ID, pid, ui);
          return {
            id: pid,
            name: ep.name,
            shots: cards.length,
            done: cards.filter(hasFilm).length,
          };
        });

  const [openPop, setOpenPop] = useState<"type" | "skill" | "settings" | "model" | "mode" | "ref" | null>(null);
  /**
   * 「进了某一部的详情」入 store 而不是本地 state：
   * 点侧栏「短剧工作室」这个菜单时能把它关回去，回到短剧列表。
   */
  const v8Entered = dramaOpenOf(ui);
  const setV8Entered = (on: boolean) => setDramaOpen(on);

  /**
   * 进哪一部就把素材作用域设成哪一部：之后的上传、解包、出图都会落到
   * `素材/<名称-id>/`、`产物/<名称-id>/`，不再和别的剧共用一个目录。
   * 回到首页就清掉，那里的入口照旧往工作区根写。
   */
  const scopedDramaDir = openDrama === null ? null : dramaDirOf(openDrama.id, openDrama.name);
  useEffect(() => {
    setStudioDramaScope(v8Entered ? scopedDramaDir : null);
    return () => setStudioDramaScope(null);
  }, [v8Entered, scopedDramaDir]);
  const [expanded, setExpanded] = useState(false);
  const [gen, setGen] = useState<GenState>({ status: "idle" });
  /**
   * 「是不是短剧镜头」只看这一单有没有被某个镜头的 take 引用。
   * 旧记录直接跑在短剧第一集那一页上、却没绑镜头；按 pageId / specId 排都会把它们
   * 当成短剧片子排掉，用户那边就是“我的视频没了”。
   */
  const shotJobIds = new Set<string>();
  for (const d of dramasOf(ui)) {
    for (const ep of episodesOf(d)) {
      for (const s of shotsOf(DRAMA_SPEC_ID, episodePage(d, ep), ui)) {
        for (const t of s.takes) shotJobIds.add(t);
      }
    }
  }
  const freeJobs = jobsOf(ui).filter(
    (j) => (j.status === "done" || j.status === "running") && !shotJobIds.has(j.id),
  );
  const isImageJob = (j: { kind?: string; relPath?: string }): boolean =>
    (j.kind ?? mediaKindOfRel(j.relPath ?? "")) === "image";
  /* 首页只摆看得见的东西：还在跑的那条没有文件，卡片只能是一块空壳。 */
  const doneJobs = freeJobs.filter((j) => j.status === "done");
  const recentVideo = doneJobs.filter((j) => !isImageJob(j)).slice(0, 4);
  const recentImage = doneJobs.filter((j) => isImageJob(j)).slice(0, 4);
  /** 主进程每秒推的进度心跳：卡片靠它显阶段和已用时长。带上 jobId，别的单的尾巴改不乱这一单。 */
  /* 心跳按 jobId 存：同时可能有好几单在跑（排队 + 当前），每个栏目得看得见自己的进度。 */
  const [beats, setBeats] = useState<Record<string, { stage: string; elapsedMs: number }>>({});
  /** 打开的是哪一条对话：侧栏点进来、或者刚点生成。 */
  const openedJob = jobOf(ui.openJobId ?? "", ui);
  /** 打开的这一版属于哪条会话；「版本」面板与「再生成一版」都跟着它。 */
  const openedThread = openedJob === undefined ? "" : threadOf(openedJob);
  const threadVersions = openedThread === "" ? [] : jobsOfThread(openedThread, ui);
  const jobRunning = openedJob?.status === "running";
  /**
   * 新的一轮排在最上面：发完一次生成得把人带回顶，
   * 不然还停在上一轮的画面里，看不出又来了一版。
   * 只是某轮从「生成中」变「已出片」不动滚动。
   */
  const feedRef = useRef<HTMLDivElement | null>(null);
  const feedSeen = useRef<{ thread: string; len: number }>({ thread: "", len: 0 });
  useEffect(() => {
    const prev = feedSeen.current;
    feedSeen.current = { thread: openedThread, len: threadVersions.length };
    const switched = prev.thread !== openedThread;
    const added = threadVersions.length > prev.len && !switched;
    if (!switched && !added) return;
    const el = feedRef.current;
    if (el === null) return;
    window.requestAnimationFrame(() => {
      el.scrollTo({ top: 0, behavior: switched ? "auto" : "smooth" });
    });
  }, [openedThread, threadVersions.length]);

  const draft = draftOf(spec.id, page.id, ui);
  /**
   * 分镜是这一页的项目结构，不是生成流水。
   * 以前这里讲页就 adoptLegacyShots 把历史生成记录全部当成镜头 ——
   * 结果同一 page 下跑过的不同主题试片（骑鹅、胖虎、白雪公主）全变成分镜表里的镜。
   * 现在不自动导入：镜只能来自拆剧本 / 新建一镜，老记录想看就去对话里看。
   */
  const pageShots = shotsOf(spec.id, page.id, ui);
  /** 一页镜头 → 界面用的片子。生成屏按集展开，每集都要一份，所以按页取。 */
  const dramaShotsOf = (pid: string): DramaShot[] => shotsOf(spec.id, pid, ui).map((s) => {
    const takes = takesOf(s, ui);
    const picked = s.pick === undefined ? undefined : jobOf(s.pick, ui);
    const shown = picked ?? [...takes].reverse().find((j) => j.relPath !== undefined);
    // 失败的那条 take 没有 relPath，拿不到它就会只显示「失败」两个字。
    const latest = takes.length > 0 ? takes[takes.length - 1] : undefined;
    const meta = shown ?? latest;
    const st = shotState(s, ui);
    const brief = s.brief.trim();
    const scene = (s.scene ?? "").trim();
    return {
      id: s.id,
      no: s.no,
      // 卡片第一行放场次：brief 前 12 字本来就是同一句，会跟下面的画面描述重复两遗。
      title: scene !== "" ? scene : brief === "" ? `镜头 ${s.no}` : brief.slice(0, 12),
      brief,
      line: s.line ?? "",
      ...(s.who === undefined ? {} : { who: s.who }),
      ...(s.action === undefined ? {} : { action: s.action }),
      ...(s.detail === undefined ? {} : { detail: s.detail }),
      ...(scene === "" ? {} : { scene }),
      ...(s.light === undefined ? {} : { light: s.light }),
      ...(s.sound === undefined ? {} : { sound: s.sound }),
      dur: `${s.dur}s`,
      ratio: meta?.ratio ?? ratio,
      model: meta?.model ?? videoModel,
      state:
        st === "empty"
          ? "wait"
          : st === "run"
            ? "run"
            : st === "done"
              ? "done"
              : st === "ready"
                ? "ready"
                : "fail",
      takes: takes.length,
      variants: takes.map((j) => ({
        id: j.id,
        state: j.status === "done" && j.relPath !== undefined ? "done" : j.status === "running" ? "run" : "fail",
        picked: s.pick === j.id,
        ...(j.relPath === undefined ? {} : { relPath: j.relPath }),
      })),
      ...(s.key === true ? { key: true } : {}),
      ...(s.size === undefined ? {} : { size: s.size }),
      ...(s.angle === undefined ? {} : { angle: s.angle }),
      ...(s.move === undefined ? {} : { move: s.move }),
      ...(shown?.relPath === undefined ? {} : { relPath: shown.relPath }),
      ...(latest?.error === undefined ? {} : { error: latest.error }),
      ...(s.firstRel === undefined ? {} : { firstRel: s.firstRel }),
      ...(s.lastRel === undefined ? {} : { lastRel: s.lastRel }),
      ...(latest?.status === "running"
        ? {
            runJobId: latest.id,
            ...(latest.startedAt === undefined
              ? { runQueued: true }
              : {
                  runStartedAt: latest.startedAt,
                  runEstMs: estimateMs(latest.secs > 0 ? latest.secs : s.dur, latest.res, latest.model),
                }),
          }
        : {}),
    };
  });
  const dramaShots: DramaShot[] = dramaShotsOf(page.id);
  /** 生成屏的手风琴：每集一份镜头表，勾选可以跨集累积。 */
  const episodeShots =
    openDrama === null
      ? []
      : openEps.map((ep) => {
          const pid = episodePage(openDrama, ep);
          return { pageId: pid, name: ep.name, shots: dramaShotsOf(pid) };
        });
  const carry = carryOn(spec.id, page.id, ui);
  const filled = draft.trim().length > 0;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /**
   * 输入框高度跟内容走：空的时候两行，写多少长多少。
   * 以前固定 rows=5，只写两行时下面就是一大块空白——展开只抬高上限，不再预占行数。
   */
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const cap = expanded ? 340 : 168;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, cap)}px`;
    el.style.overflowY = el.scrollHeight > cap ? "auto" : "hidden";
  }, [draft, expanded]);
  /** 上一单的提示词：「再生成一版」不用用户重新打一遍。 */
  const lastPrompt = useRef("");
  /** 上一次提交：同会话 + 同参数在 RESUBMIT_GUARD_MS 内再来一次就忽略。 */
  const lastSubmit = useRef<{ key: string; at: number }>({ key: "", at: 0 });
  /** 同一毫秒内可能提交好几单（批量）：jobId 得带序号，不能只靠时间戳。 */
  const genSeq = useRef(0);
  /** 批量队列里已经交出去的 jobId：停下时按这个逐个退队。 */
  const batchJobs = useRef<string[]>([]);
  const runCount = props.chat.conversation.runs.length;
  const prevRuns = useRef(runCount);
  useEffect(() => {
    if (prevRuns.current === 0 && runCount > 0) setTopView("chat");
    prevRuns.current = runCount;
  }, [runCount]);

  // 主进程的进度心跳：全收下来，用的那一刻再按 jobId 挑（见 liveBeat），
  // 这样切走再切回来的记录也能显真实阶段。
  useEffect(() => {
    return onDesktopEvent((ev) => {
      if (ev.type === "studio:progress") {
        /* 「绘制中 / 创作中」才是真开跑。排队的单不记起点，否则百分比从排队那一刻就开爬。
           起点存在 job 记录里：以前放组件内存，切屏回来就没了，进度会从 0 重爬。 */
        if (ev.stage === "绘制中" || ev.stage === "创作中") markJobStarted(ev.jobId, Date.now());
        setBeats((prev) => ({ ...prev, [ev.jobId]: { stage: ev.stage, elapsedMs: ev.elapsedMs } }));
        /* 重开窗口后持久化里那单被当成了「中断」（当时确实没人知道它还在跑）。
           心跳每秒都在证明它没断，那就把状态改回来，卡片继续画进度而不是让人重跑。 */
        const stuck = jobOf(ev.jobId);
        if (stuck !== undefined && (stuck.status === "interrupted" || stuck.status === "failed")) {
          patchJob(ev.jobId, { status: "running" });
        }
        return;
      }
      /* 一单跑完了。自己发起的单已经拿到返回值，这里重复补一次也无害；
         刷新断掉那次返回值的单，靠这一下当场接上成片，不用等轮询到账本。 */
      if (ev.type === "studio:result") {
        setBeats((prev) => {
          if (prev[ev.jobId] === undefined) return prev;
          const next = { ...prev };
          delete next[ev.jobId];
          return next;
        });
      }
      if (ev.type === "studio:result" && ev.ok && ev.relPath !== undefined) {
        patchJob(ev.jobId, {
          status: "done",
          relPath: ev.relPath,
          ...(ev.bytes === undefined ? {} : { bytes: ev.bytes }),
          ...(ev.elapsedMs === undefined ? {} : { elapsedMs: ev.elapsedMs }),
          ...(ev.actualSecs === undefined ? {} : { actualSecs: ev.actualSecs }),
          ...(ev.note === undefined ? {} : { note: ev.note }),
        });
      }
    });
  }, []);

  // 换了对话就把上一单的本地状态作废：残留的 gen 会把新对话误判成「还在跑」。
  // 心跳不用清：它按 jobId 存，每一栏取自己那条。
  useEffect(() => {
    setGen((g) => (g.status === "running" && g.jobId !== ui.openJobId ? { status: "idle" } : g));
  }, [ui.openJobId]);

  // 计时每半秒自己推进：不等心跳，网络慢的时候秒数也不能卡住。
  const [, tickClock] = useState(0);
  useEffect(() => {
    if (gen.status !== "running" && !jobRunning) return;
    const t = setInterval(() => tickClock((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [gen.status, jobRunning]);

  // 侧栏点了一条历史：那张卡不再摆回创作页，而是当一条对话打开（openJob 已经换了视图）。

  const prevSelected = useRef(props.selectedSessionRootRunId);
  useEffect(() => {
    const changed = props.selectedSessionRootRunId !== prevSelected.current;
    prevSelected.current = props.selectedSessionRootRunId;
    if (changed && props.selectedSessionRootRunId !== null) setTopView("chat");
  }, [props.selectedSessionRootRunId]);

  useEffect(() => {
    if (!openPop) return;
    const close = () => setOpenPop(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenPop(null);
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [openPop]);

  const sendWithSettings = (text: string, mode: UiMode, modelId: string, options: SendOptions) => {
    const trimmed = text.trim();
    if (trimmed === "") return;
    const base = withSettings(trimmed, spec.id, page.id, page, getSnapshot());
    const extra = carry ? `\n【创作参数】${genMode} · ${ratio} · ${resolution} · ${durationSec}s` : "";
    props.onSend(`${base}${extra}`, mode, modelId, options);
  };

  const sendStage = () => {
    const prompt = draft.trim();
    if (prompt === "") return;
    if (genMode === "视频生成" || genMode === "图片生成") {
      // 写一句新的发送就是一次新创作：新会话由 jobId 自己当线程 id。
      // （「再来一版」不走这条路，它直接沿用上一版那条会话，见 replay。）
      void runDirectGenerate(prompt);
      return;
    }
    sendWithSettings(prompt, props.chat.mode, props.chat.modelId, NO_ATTACH);
    setDraft(spec.id, page.id, "");
    setTopView("chat");
  };

  /** 舞台级参考素材：和画布节点一样落进工作区 `素材/`，生成时当参考图带上。 */
  const [stageRefs, setStageRefs] = useState<StudioUploadItem[]>([]);
  /** 主进程说这一单真的还在跑：`null` = 还没问到，先按「还在跑」画，别闪一下失败。 */
  const [remoteAlive, setRemoteAlive] = useState<boolean | null>(null);
  /** 正在放大看的舞台素材。 */
  const [zoomRef, setZoomRef] = useState<string | null>(null);
  // 参考图悬停预览：鼠标停 200ms 才出，位置按缩略图实时算，踏过去就取消。
  const [peekRef, setPeekRef] = useState<{ rel: string; x: number; y: number } | null>(null);
  /** 首页点开的那部短剧：按集播，不进分镜页。 */
  const [dramaPlay, setDramaPlay] = useState<string | null>(null);
  const dropDrama = (id: string) => {
    removeDrama(id);
    setDramaPlay((v) => (v === id ? null : v));
  };
  const peekTimerRef = useRef<number | null>(null);
  const peekIn = (rel: string, el: HTMLElement) => {
    if (peekTimerRef.current !== null) window.clearTimeout(peekTimerRef.current);
    peekTimerRef.current = window.setTimeout(() => {
      const box = el.getBoundingClientRect();
      setPeekRef({ rel, x: Math.min(box.right + 12, window.innerWidth - 276), y: box.top });
    }, 200);
  };
  const peekOut = () => {
    if (peekTimerRef.current !== null) window.clearTimeout(peekTimerRef.current);
    peekTimerRef.current = null;
    setPeekRef(null);
  };
  /**
   * 卡片里就地预览：悬停在作品缩略图上，就在这块画面里静音循环播，
   * 不另开一层浮在右边的预览窗。
   */
  const [liveRel, setLiveRel] = useState<string | null>(null);
  const liveTimerRef = useRef<number | null>(null);
  const liveIn = (rel: string) => {
    if (liveTimerRef.current !== null) window.clearTimeout(liveTimerRef.current);
    liveTimerRef.current = window.setTimeout(() => setLiveRel(rel), 160);
  };
  const liveOut = () => {
    if (liveTimerRef.current !== null) window.clearTimeout(liveTimerRef.current);
    liveTimerRef.current = null;
    setLiveRel(null);
  };
  useEffect(
    () => () => {
      if (peekTimerRef.current !== null) window.clearTimeout(peekTimerRef.current);
      if (liveTimerRef.current !== null) window.clearTimeout(liveTimerRef.current);
    },
    [],
  );
  // 切视图（回创作台、进会话、开大图）会让触发 hover 的那张卡直接卸载，
  // pointerleave 不会再来一次，浮层得跟着收掉。
  useEffect(() => {
    peekOut();
    liveOut();
  }, [topView, zoomRef]);

  /** 输入卡导完包给用户一句人话：卡建了几张、剧本进没进。 */
  const [packNote, setPackNote] = useState<PackNote | null>(null);

  /**
   * 把一个项目包铺进某个项目。
   *
   * 首页导入 = 新开一部剧，卡片菜单「更新剧本」= 铺进已有的那部；两处都走这里，
   * 所以目标项目和目标页由调用方给，不看当前打开的是哪一集。
   */
  const ingestPack = async (
    pack: StudioProjectPackResult,
    target?: {
      projectId: string;
      pageId: string;
      drama?: StudioDrama;
      label?: string;
      /** 更新剧本：包里有的集直接盖掉原正文；不传则只往空集里落。 */
      overwriteScript?: boolean;
    },
  ): Promise<void> => {
    const projectId = target?.projectId ?? openDrama?.id ?? page.id;
    const pageId = target?.pageId ?? page.id;
    const drama = target?.drama ?? dramaById(projectId, ui);
    /* 设定屏的「风格」「题材」是两个标签：包里写的是名单上的名字就直接选中，
       风格写成一整句描述则仍当提示词用——旧包不会因此丢句子。 */
    const styleLabel = pack.styleLabel.trim();
    const knownStyle =
      styleLabel === "" ? null : (V8_STYLES.find((s) => s.name === styleLabel || s.short === styleLabel) ?? null);
    const packToApply =
      styleLabel === "" || knownStyle !== null
        ? pack
        : { ...pack, style: [pack.style, styleLabel].filter((one) => one !== "").join("\n\n") };
    const { made, merged, error } = applyPackToProject(projectId, packToApply);
    const lines: string[] = [];
    const cardBits: string[] = [];
    if (made > 0) cardBits.push(`新建 ${made} 张`);
    if (merged > 0) cardBits.push(`更新 ${merged} 张`);
    if (cardBits.length > 0) lines.push(`卡片 ${cardBits.join("、")}`);
    if (error !== undefined) lines.push(`卡片没存进去：${error}`);
    if (made === 0 && merged === 0 && error === undefined) {
      lines.push(`包里没认出卡（角色 ${pack.roles.length}、场景 ${pack.scenes.length}、道具 ${pack.props.length}）`);
    }
    const head = pack.script[0];
    const hasText = scriptOf(spec.id, pageId, ui).trim() !== "";
    if (head !== undefined && hasText && target?.overwriteScript !== true) {
      lines.push(`包里有 ${pack.script.length} 集，这一集已经有稿子，没动`);
    } else if (head !== undefined) {
      const first = drama ?? dramaById(projectId, ui);
      const pages = first === null ? [pageId] : episodesOf(first).map((e) => episodePage(first, e));
      let written = 0;
      for (const one of pack.script) {
        let pid = pages[written];
        if (pid === undefined) {
          const ep = addEpisode(projectId);
          if (ep === null || first === null) break;
          pid = episodePage(first, ep);
          pages.push(pid);
        }
        setScriptText(spec.id, pid, one.text);
        written += 1;
      }
      /* addEpisode 会把当前页切到新集，回到第一集，进去看到的是开头。 */
      if (written > 0 && pages[0] !== undefined) openPage(spec.id, pages[0]);
      const names = pack.script.slice(0, written).map((s) => s.name);
      const tail = names.length > 3 ? `等 ${written} 集` : names.join("、");
      lines.push(written > 0 ? `剧本 ${written} 集（${tail}）` : `剧本《${head.name}》已落进来`);
    }
    /* 封面图主进程已经落盘到 素材/封面/<项目名>-封面.png，这一步是把它接到这一部上。
       自己设过封面就不抢：导入不该把用户挑的封面换掉。例外是「更新剧本」——
       那是用户主动拿一份新包覆盖这一部，包里带封面就是要换。 */
    if (pack.cover !== null) {
      const had = (drama?.cover ?? "") !== "";
      if (!had || target?.overwriteScript === true) {
        setDramaCover(projectId, pack.cover);
        lines.push(had ? "封面换成包里那张" : "封面已就位");
      } else {
        lines.push("封面没换（这一部已经设过了）");
      }
    }
    /* 题材与风格只补空位：用户自己选过的不动，跟卡片、提示词的规矩一致。 */
    const now = drama ?? dramaById(projectId, ui);
    const specPatch: { genre?: string; style?: string } = {};
    if (knownStyle !== null && (now?.style ?? "").trim() === "") specPatch.style = knownStyle.name;
    const genre = pack.genre.trim();
    if (genre !== "" && (now?.genre ?? "").trim() === "") specPatch.genre = genre;
    if (specPatch.style !== undefined || specPatch.genre !== undefined) {
      setDramaSpec(projectId, specPatch);
      if (specPatch.style !== undefined) lines.push(`风格「${specPatch.style}」`);
      if (specPatch.genre !== undefined) {
        const inLib = V8_GENRES.some((g) => g.name === specPatch.genre);
        lines.push(inLib ? `题材「${specPatch.genre}」` : `题材「${specPatch.genre}」（不在题材库里，可以到设定屏换一个）`);
      }
    } else if (knownStyle === null && styleLabel !== "") {
      lines.push(`风格「${styleLabel}」不在风格名单里，已当风格句并入全局提示词`);
    }
    if (pack.warnings.length > 0) {
      for (const w of pack.warnings.slice(0, 3)) lines.push(w);
      if (pack.warnings.length > 3) lines.push(`还有 ${pack.warnings.length - 3} 项没进来`);
    }
    const nothing = lines.length === 0;
    const note: PackNote = {
      tone: error !== undefined ? "error" : pack.warnings.length > 0 ? "warn" : "ok",
      title: nothing ? "项目包解开了，但没有新东西" : (target?.label ?? "项目包已导入"),
      lines,
    };
    setPackNote(note);
    /* 首页拖包时人还不在项目里，提示得停久一点，够时间读清楚。 */
    window.setTimeout(() => setPackNote((cur) => (cur === note ? null : cur)), 8000);
  };

  /** 首页导入的包是一整部剧：新开一部，再把包里的物料铺进去。 */
  const newDramaFromPack = async (files: readonly File[]): Promise<void> => {
    setPackNote({ tone: "busy", title: "正在解项目包…", lines: ["剧本、角色、场景、道具正在分拣"] });
    const pack = await importProjectPackFiles(files);
    if (pack.canceled) {
      setPackNote(null);
      return;
    }
    if (pack.error !== undefined) {
      setPackNote({ tone: "error", title: "项目包没解开", lines: [pack.error] });
      return;
    }
    const raw = (files[0]?.name ?? "").replace(/\.zip$/i, "").trim();
    const drama = createDrama(raw === "" ? "未命名短剧" : raw);
    await ingestPack(pack, {
      projectId: drama.id,
      pageId: drama.id,
      drama,
      label: `已新建《${drama.name}》`,
      overwriteScript: true,
    });
  };

  /** 卡片菜单「更新剧本」：选 zip 或文件夹，铺进这部剧，不新建。 */
  const updatePackFromDialog = async (id: string): Promise<void> => {
    /* 这个入口就是冲着项目包来的：accept 给 "pack"，对话框只亮 zip，
       不再把图片、视频排在前面让 zip 变灰。文件夹照样能选。 */
    const res = await pickStudioUpload("pack");
    if (res.canceled) return;
    if (res.pack === undefined) {
      setPackNote({
        tone: "warn",
        title: "这里要选项目包",
        lines: ["zip 或整个文件夹；单张图请进项目后再放"],
      });
      return;
    }
    const drama = dramaById(id, ui);
    const head = drama === null ? undefined : episodesOf(drama)[0];
    if (drama === null || head === undefined) return;
    setPackNote({ tone: "busy", title: "正在解项目包…", lines: ["剧本、角色、场景、道具正在分拣"] });
    await ingestPack(res.pack, {
      projectId: id,
      pageId: episodePage(drama, head),
      drama,
      label: `《${drama.name}》更新`,
      overwriteScript: true,
    });
  };

  /** 拖进来/选进来的是 zip 就按项目包走；返回 true 表示这个文件已经被吃掉了。 */
  const ingestZipIfAny = async (files: readonly File[]): Promise<boolean> => {
    if (!files.some((f) => /\.zip$/i.test(f.name ?? ""))) return false;
    /* 解包加落盘要一两秒，先回一句，否则拖完半天没东西看起来像没反应。 */
    setPackNote({ tone: "busy", title: "正在解项目包…", lines: ["剧本、角色、场景、道具正在分拣"] });
    const pack = await importProjectPackFiles(files);
    if (pack.canceled) return true;
    if (pack.error !== undefined) {
      setPackNote({ tone: "error", title: "项目包没解开", lines: [pack.error] });
      return true;
    }
    await ingestPack(pack);
    return true;
  };

  const pickStageRefs = async () => {
    const res = await pickStudioUpload("all");
    if (res.pack !== undefined) {
      await ingestPack(res.pack);
      return;
    }
    if (res.items.length === 0) return;
    setStageRefs((prev) => {
      const seen = new Set(prev.map((x) => x.rel));
      return [...prev, ...res.items.filter((x) => !seen.has(x.rel))];
    });
  };

  /** 拖拽进输入卡时亮一下，否则拖到一半松手谁也不知道会去哪。 */
  const [refDragOver, setRefDragOver] = useState(false);

  /**
   * 粘贴 / 拖放 / 录音进来的素材：和参考槽同一个去处。
   *
   * 图片会真的进生成请求，音视频先落在 `素材/`（生成链路目前只吃图片参考）。
   */
  const ingestStageFiles = async (files: readonly File[]) => {
    if (files.length === 0) return;
    if (await ingestZipIfAny(files)) return;
    const res = await importStudioFiles(files, "all");
    if (res.items.length === 0) return;
    setStageRefs((prev) => {
      const seen = new Set(prev.map((x) => x.rel));
      return [...prev, ...res.items.filter((x) => !seen.has(x.rel))];
    });
  };

  /** 输入卡自己带的参考：只在这条对话里用，选中就贴在卡里。 */
  const [composerRefs, setComposerRefs] = useState<StudioUploadItem[]>([]);

  /** 对比层里并排看哪两版；null = 关着。 */
  const [cmpPair, setCmpPair] = useState<{ a: string; b: string } | null>(null);

  const pickComposerRefs = async () => {
    const res = await pickStudioUpload("all");
    if (res.pack !== undefined) {
      await ingestPack(res.pack);
      return;
    }
    if (res.items.length === 0) return;
    setComposerRefs((prev) => {
      const seen = new Set(prev.map((x) => x.rel));
      return [...prev, ...res.items.filter((x) => !seen.has(x.rel))].slice(0, 6);
    });
  };

  /** 粘贴 / 拖放进会话输入卡：和首页同一个入口，只是落到这条对话自己的参考位。 */
  const ingestComposerFiles = async (files: readonly File[]) => {
    if (files.length === 0) return;
    if (await ingestZipIfAny(files)) return;
    const res = await importStudioFiles(files, "all");
    if (res.items.length === 0) return;
    setComposerRefs((prev) => {
      const seen = new Set(prev.map((x) => x.rel));
      return [...prev, ...res.items.filter((x) => !seen.has(x.rel))].slice(0, 6);
    });
  };

  const removeComposerRef = (rel: string) => {
    setComposerRefs((prev) => prev.filter((r) => r.rel !== rel));
  };

  /**
   * 首页那排生成设置：模型、参考模式、单镜时长。
   *
   * 改一个就写进工作台：模型/时长进全局设定，参考模式进本集节点参数，
   * 回工作台看到的是同一份值，不会出现首页说 15 秒、出片却 5 秒。
   */
  const [v8RefMode, setV8RefMode] = useState("全能参考");
  const v8Gen: V8Gen = { model: videoModel, refMode: v8RefMode, duration: durationSec };
  const patchV8Gen = (patch: Partial<V8Gen>) => {
    if (patch.model !== undefined) setVideoModel(patch.model);
    if (patch.duration !== undefined) setDurationSec(patch.duration);
    if (patch.refMode !== undefined) {
      setV8RefMode(patch.refMode);
      setParam(spec.id, page.id, "ref", patch.refMode);
    }
  };

  /**
   * 参考素材只属于这一次输入：换页、换对话、发完一单都清掉。
   *
   * 它以前挂在组件上从不清，还会从历史记录里往回填（打开旧对话就把那单的图摆回输入卡），
   * 于是上一单的素材会一直跟着，隔几条对话回来还摊在那儿，像永远删不掉。
   */
  const refOwner = `${spec.id}\u0000${page.id}\u0000${openedThread}`;
  const refOwnerRef = useRef(refOwner);
  useEffect(() => {
    if (refOwnerRef.current === refOwner) return;
    refOwnerRef.current = refOwner;
    setStageRefs([]);
    setComposerRefs([]);
  }, [refOwner]);

  /**
   * 出片：参数默认取创作页的设定，传了 `over` 就用传进来的
   * （对话页的输入卡改了模型/画幅/分辨率/时长，改的是那一单，不是把创作页设定偷走）。
   */
  const runDirectGenerate = async (
    prompt: string,
    over?: { model?: string; ratio?: string; res?: string; secs?: number; fps?: number },
    opts?: {
      shotId?: string;
      /** 这一单归哪一集：跨集批量时每单得落回自己那一集，不能全记在当前页。 */
      pageId?: string;
      stay?: boolean;
      keepDraft?: boolean;
      refs?: readonly string[];
      /** 这一单的参考怎么用：带首帧时必须显式说「首帧」，否则首帧只会当普通参考，片头就不锁。 */
      refMode?: string;
      lastFrame?: string;
      /** 首帧：ComfyUI 那条接节点 `first_frame` 口，续拍从这一帧开始。 */
      firstFrame?: string;
      /** 上一镜的 jobId：主进程在轮到这一单时抽它的末帧，当本镜起幅。 */
      relayFrom?: string;
      threadId?: string;
      /**
       * 批量队列里的一单：不抢全局舞台状态，也不因「已经有一单在跑」被丢出去。
       *
       * 批量以前是一镜一镜 await 着跑，前一个不出图，后 33 个根本还没提交，
       * 队列面板只能看到一条。现在全部一次性交给主进程队列，它自己串行排队。
       */
      batch?: boolean;
      /** 刚拿到 jobId 就回调一次：批量停下时要能按名单退队。 */
      onJobId?: (jobId: string) => void;
    },
  ): Promise<string | undefined> => {
    /* 已经有单在跑时，这一单排队接在后面，只是不接管右侧舞台。
       以前这里直接 `return`：点「生成这一镜」既不排队也不给任何提示，
       看着就像按钮坏了——队列明明是串行的，没有理由把后来的单丢掉。 */
    const ownsStage = opts?.batch !== true && gen.status !== "running";
    // 出图/出片是两条不同的接口，模型清单也不共用：这里定一次，下面全程用它。
    const kind: "image" | "video" = genMode === "图片生成" ? "image" : "video";
    const useModel = over?.model ?? (kind === "image" ? imageModel : videoModel);
    const useRatio = over?.ratio ?? ratio;
    const useRes = over?.res ?? resolution;
    const useSecs = over?.secs ?? durationSec;
    const useFps = over?.fps ?? fps;
    lastPrompt.current = prompt;
    const jobId = `stage-${Date.now().toString(36)}-${(genSeq.current++).toString(36)}`;
    opts?.onJobId?.(jobId);
    // 这一单归哪条会话：新写一句就是它自己（threadId 用这一版的 id，天然唯一）；
    // 「再生成一版」「重试」「在对话里重发」沿用上一版那条；
    // 分镜的一镜固定是 `shot:<id>`——同一镜跑多少次都只是同一条会话里的版本。
    const threadId = opts?.threadId ?? (opts?.shotId === undefined ? jobId : `shot:${opts.shotId}`);
    // 同一句话、同一套参数落在同一条会话里，就只该有一条在跑的记录。
    // 双击、回车的重复事件，以及「这版还在跑又点一次」，都在这里拦住。
    const submitKey = [threadId, kind, useModel, useRatio, useRes, String(useSecs), prompt.trim()].join("\u0000");
    const twin = jobsOfThread(threadId, ui).find(
      (j) =>
        j.status === "running" &&
        j.prompt.trim() === prompt.trim() &&
        j.kind === kind &&
        j.model === useModel &&
        j.ratio === useRatio &&
        j.res === useRes &&
        j.secs === useSecs,
    );
    if (twin !== undefined) {
      // 已经在跑了：把界面拉到那一版上，不再多排一单。
      // stay=true（分镜屏单镜）时界面上什么都不会变，所以要把「没提交」回给调用方，
      // 否则用户看到的就是「点了没反应」。
      if (opts?.stay !== true) openJob(twin.id);
      lastSubmit.current = { key: submitKey, at: Date.now() };
      return opts?.stay === true ? undefined : twin.id;
    }
    if (lastSubmit.current.key === submitKey && Date.now() - lastSubmit.current.at < RESUBMIT_GUARD_MS) {
      return undefined;
    }
    lastSubmit.current = { key: submitKey, at: Date.now() };
    // 首帧与人物定妆排在前面（顺序就是提示词里那个编号），手挂的参考接在后面。
    // 首帧锁定片头、人物图管住换脸，两件事各管一段，不能互相取代。
    // 但调用方已经把「首帧 + 人脸 + 声线」按提示词编号排好时，就不能再往里插：
    // 多一张手挂图，后面每张的脸和提示词编号就会错开。
    const manualRefs =
      opts?.refs !== undefined && opts.refs.length > 0
        ? []
        : [
            ...new Set([...stageRefs, ...composerRefs].filter((r) => r.kind === "image").map((r) => r.rel)),
          ];
    const imageRefs = [...new Set([...(opts?.refs ?? []), ...manualRefs])];
    /* 图和声线分开封顶：一律砍到 4 项的话，六张脸就把后面的声线全挤掉，
       而提示词里还标着 `<Audio n>` 与 `<Picture n>`——strict 校验会直接报错整片不发。
       保留原顺序（首帧 → 人脸 → 声线），因为那就是提示词编号的顺序。 */
    let imgUsed = 0;
    let audUsed = 0;
    const refsSent = imageRefs.filter((rel) => {
      if (isAudioRef(rel)) return ++audUsed <= MAX_REF_AUDIOS;
      return ++imgUsed <= MAX_REF_IMAGES;
    });
    setBeats((prev) => ({ ...prev, [jobId]: { stage: "排队", elapsedMs: 0 } }));
    if (ownsStage) {
      setGen({
        status: "running",
        jobId,
        kind,
        model: useModel,
        ratio: useRatio,
        secs: useSecs,
        res: useRes,
        refs: refsSent.length,
        startedAt: Date.now(),
      });
    }
    // 先落一条记录再开跑：侧栏马上就有一条对话，中途关窗口也是「中断」而不是凭空消失。
    addJob({
      id: jobId,
      threadId,
      specId: spec.id,
      pageId: opts?.pageId ?? page.id,
      prompt,
      kind,
      model: useModel,
      ratio: useRatio,
      res: useRes,
      secs: useSecs,
      createdAt: Date.now(),
      status: "running",
      // 只有对话里发起的才算对话；短剧创作页 / 分镜页的留在自己的页面里看。
      // 老记录没有 inChat，所以新记录必须显式写布尔值，不能靠「不写」隐式表示不进对话。
      inChat: opts?.stay !== true,
      // 参考图跟着记录走：切回这条对话时输入卡要把它们重新摆出来。
      // 声线不进去：那栏是图片缩略图，塞音频只会换来一排破图。
      ...(refsSent.some((rel) => !isAudioRef(rel)) ? { refPaths: refsSent.filter((rel) => !isAudioRef(rel)) } : {}),
    });
    // 分镜页点出来的生成属于某一镜：挂成这镜的 take，而不是又长出一镜。
    if (opts?.shotId !== undefined) attachTake(spec.id, opts?.pageId ?? page.id, opts.shotId, jobId);
    // 短剧页发起的生成留在分镜页看进度；创作页、对话页发起的还是进那条对话。
    if (opts?.stay !== true) openJob(jobId);
    const out = await studioGenerate({
      prompt,
      kind,
      model: useModel,
      // 图片没有时长、帧率这两个参数：传下去只会让接口多两个莫名其妙的字段。
      ...(kind === "image" ? {} : { duration: useSecs, fps: useFps, steps: stepsOfQuality() }),
      aspectRatio: aspectOf(useRatio),
      resolution: resolutionParam(useRes),
      jobId,
      ...(refsSent.length > 0 ? { refs: refsSent, refMode: opts?.refMode ?? refModeOf() } : {}),
      ...(opts?.lastFrame === undefined || opts.lastFrame === "" ? {} : { lastFrame: opts.lastFrame }),
      ...(opts?.firstFrame === undefined || opts.firstFrame === "" ? {} : { firstFrame: opts.firstFrame }),
      ...(opts?.relayFrom === undefined || opts.relayFrom === "" ? {} : { relayFrom: opts.relayFrom }),
    });
    setBeats((prev) => {
      if (prev[jobId] === undefined) return prev;
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
    if (out.canceled === true) {
      if (ownsStage) setGen({ status: "failed", canceled: true, error: "已停止" });
      patchJob(jobId, {
        status: "canceled",
        error: "已停止",
        ...(out.elapsedMs === undefined ? {} : { elapsedMs: out.elapsedMs }),
      });
      return jobId;
    }
    if (!out.ok || out.relPath === undefined) {
      const error = out.error ?? "生成失败，已可转交 Agent 会话处理";
      if (ownsStage) setGen({ status: "failed", error });
      patchJob(jobId, {
        status: "failed",
        error,
        ...(out.elapsedMs === undefined ? {} : { elapsedMs: out.elapsedMs }),
      });
      return jobId;
    }
    const relPath = out.relPath;
    const bytes = out.bytes;
    const honesty = {
      ...(bytes === undefined ? {} : { bytes }),
      ...(out.elapsedMs === undefined ? {} : { elapsedMs: out.elapsedMs }),
      ...(out.actualSecs === undefined ? {} : { actualSecs: out.actualSecs }),
      ...(out.note === undefined ? {} : { note: out.note }),
    };
    if (ownsStage) setGen({ status: "done", relPath, ...honesty });
    patchJob(jobId, { status: "done", relPath, ...honesty });
    // 创作框里那句话发出去就清掉；剧本正文存在 scripts 里，不跟着清。
    if (opts?.keepDraft !== true) setDraft(spec.id, opts?.pageId ?? page.id, "");
    return jobId;
  };

  /**
   * 工作台的动作。剧本拆镜、批量出片、导出都是真改数据或真调接口：
   * 拆出来的镜进同一份 shots，批量跑的是同一套生成通道，导出落的是真文件。
   */
  const v8SplitShots = (text: string, picked?: readonly ShotSeed[]): number => {
    const seeds = picked === undefined ? splitScript(text) : picked;
    if (seeds.length === 0) return 0;
    // 已经出过片的镜不能因为重新拆镜就丢，先拎出来再接新镜。
    const keep = shotsOf(spec.id, page.id).filter((s) => s.takes.length > 0);
    resetShots(spec.id, page.id);
    for (const s of keep) addShot(spec.id, page.id, s);
    for (const s of seeds) addShot(spec.id, page.id, s);
    return seeds.length;
  };

  const v8BatchStop = useRef(false);

  /** 顺序跑：一镜一条，跑完再下一镜，队里不堆并发请求。
   *
   * `keyframes` 打开时先给每镜出首帧（有 `change` 的再出尾帧），再拿首帧当参考出片：
   * 纯文字出片每镜都在重新想象画面，人物会悄悄变脸；有了首帧，镜头之间才接得上。
   */
  /**
   * 一句台词要念多久：中文日常口播约 4 字/秒，再留 0.8 秒起手和收尾。
   * H3 的音频与视频是同一个采样器等长出片的，镜头比台词短，模型只能把话压快，
   * 听感就是「特别快、听不清」。所以镜头时长最少给到这句话念得完的长度。
   *
   * 上限是 5 秒：H3 硬顶 124 帧≈5.17 秒（主进程 `comfyFrames`），写再大也只出这么长。
   * 超过这个长度的台词应该在拆镜时已经按标点切开（`scriptOps` 的 `SPEECH_CHARS`）。
   */
  const speechSecOf = (line: string | undefined): number => {
    const n = (line ?? "").replace(/\s+/g, "").length;
    if (n === 0) return 0;
    return Math.min(5, Math.ceil(n / 4 + 0.8));
  };

  /**
   * 这一单出多长：镜头自己写的 `dur` 和台词念得完的长度取大者，再钳到 H3 的 124 帧。
   *
   * 以前只在台词比全局时长更长时才覆盖，于是 2 秒的空镜也按全局 5 秒满帧出片——
   * 每镜都跑满 124 帧，慢一倍多，动作还被摊在 5.2 秒里显得拖沓。
   */
  const secsOfShot = (shot: { dur?: unknown; line?: string } | undefined): number => {
    if (shot === undefined) return durationSec;
    const secs = Math.max(shotSec(shot.dur), speechSecOf(shot.line));
    return secs > 0 ? Math.min(5, secs) : durationSec;
  };

  const v8BatchGenerate = async (
    items: readonly { id: string; prompt: string; refs?: readonly string[]; pageId?: string }[],
    opts?: { keyframes?: boolean; relay?: boolean },
  ) => {
    v8BatchStop.current = false;
    /** 这一镜在哪一集：不传就是当前页。 */
    const pageOf = (it: { pageId?: string }) => it.pageId ?? page.id;
    const shotOf = (id: string, pid: string) =>
      pid === page.id ? pageShots.find((s) => s.id === id) : shotsOf(spec.id, pid, ui).find((s) => s.id === id);
    /** 这一镜出场人物的定妆图：与提示词里写的编号同序，首帧（如果有）排在最前面。 */
    const castOf = (it: { refs?: readonly string[] }) => it.refs ?? [];
    if (opts?.keyframes === true && items.length > 0) {
      const cardRefs = [
        ...new Set([
          ...items.flatMap((it) => castOf(it)),
          ...[...stageRefs, ...composerRefs].filter((r) => r.kind === "image").map((r) => r.rel),
        ]),
      ];
      const out = await drawStudioKeyframes({
        shots: items.map((it) => {
          const shot = shotOf(it.id, pageOf(it));
          return {
            id: it.id,
            prompt: it.prompt,
            ...(shot?.change === undefined ? {} : { change: shot.change }),
            ...(shot?.firstRel === undefined ? {} : { firstRel: shot.firstRel }),
            ...(shot?.lastRel === undefined ? {} : { lastRel: shot.lastRel }),
          };
        }),
        ...(cardRefs.length > 0 ? { refs: cardRefs } : {}),
        aspectRatio: aspectOf(ratio),
        resolution: resolutionParam(resolution),
      });
      // 每出一张就落盘：中途停掉，已经出来的关键帧下次能直接用，不白花。
      const pidOf = new Map(items.map((it) => [it.id, pageOf(it)]));
      for (const d of out.done) {
        updateShot(spec.id, pidOf.get(d.id) ?? page.id, d.id, {
          ...(d.firstRel === undefined ? {} : { firstRel: d.firstRel }),
          ...(d.lastRel === undefined ? {} : { lastRel: d.lastRel }),
        });
      }
    }
    /*
     * 一次性全交出去：主进程的队列本来就是 FIFO 串行的，交得早只是排队早。
     * 以前这里一镜一镜 await，第一个不出图，后 33 个根本没进过队列——
     * 界面写「34 排队中」，队列面板里却永远只有一条。
     */
    batchJobs.current = [];
    const pending: Promise<unknown>[] = [];
    /* 接力按链走：同集、同场、且排在一起的镜才接得上。跨场硬切是剪辑常识，
       隔着场把人接上去反而更假；同场里场为空的两镜按同场处理。 */
    const relay = opts?.relay === true;
    let chainKey: string | undefined;
    let lastJobId: string | undefined;
    for (const it of items) {
      if (v8BatchStop.current) break;
      const pid = pageOf(it);
      const shot = shotOf(it.id, pid);
      const key = `${pid}\u0000${(shot?.scene ?? "").trim()}`;
      /* 只有同一条链上、且上一镜真的交出去了，才接力；链头自己起幅。 */
      const relayFrom = relay && key === chainKey && lastJobId !== undefined ? lastJobId : undefined;
      /* 台词念不完就把这一单的时长抬到够念：全局那个 5 秒是给空镜的，不适用于有长对白的镜。 */
      pending.push(
        runDirectGenerate(it.prompt, { secs: secsOfShot(shot) }, {
          stay: true,
          shotId: it.id,
          pageId: pid,
          keepDraft: true,
          batch: true,
          onJobId: (id) => {
            batchJobs.current.push(id);
            /* 下一镜要拿它去抽末帧：同步回调，下一轮循环就能用上。 */
            lastJobId = id;
          },
          ...(shot?.firstRel === undefined && castOf(it).length === 0
            ? {}
            : {
                refs: [...(shot?.firstRel === undefined ? [] : [shot.firstRel]), ...castOf(it)],
                /* 首帧在第一位：说「首帧」才能锁住片头，不然它只是一张普通参考。 */
                refMode: shot?.firstRel === undefined ? undefined : "首帧",
              }),
          ...(shot?.lastRel === undefined ? {} : { lastFrame: shot.lastRel }),
          /* ComfyUI 那条有真首帧口：把镜首帧单独递过去；refs 里那张照样留着——
             它管「长得像」，这一张管「从这一帧开始」。 */
          ...(shot?.firstRel === undefined ? {} : { firstFrame: shot.firstRel }),
          /* 接力帧在主进程那边抢帧位：它才是上一镜真实末帧。 */
          ...(relayFrom === undefined ? {} : { relayFrom }),
        }),
      );
      chainKey = key;
    }
    /* 全部归位才算这一批结束；中途停下时，没轮到的那几单会被主进程直接跳过。 */
    await Promise.allSettled(pending);
  };

  const v8ExportScript = (text: string) => {
    const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${spec.name === "" ? "剧本" : `${spec.name}-剧本`}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  /** 卡片上的「停止」：断请求、退队列，已经落盘的产物不动。 */
  const stopGenerate = async (jobId: string) => {
    /* 先落实话：排队中的单要等前面跑完才轮到被跳过，这段时间界面还在写「创作中」，
       看着像点了没反应。主进程随后的真实结果会盖掉这个状态。 */
    patchJob(jobId, { status: "canceled", error: "已停止" });
    setBeats((prev) => {
      if (prev[jobId] === undefined) return prev;
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
    if (gen.status === "running" && gen.jobId === jobId) setGen({ status: "failed", canceled: true, error: "已停止" });
    await cancelStudioGenerate(jobId);
  };

  /** 分镜页右栏的「停止」：这一镜最新那单还挂着，就按 jobId 停。 */
  const stopShot = (shotId: string): void => {
    const shot = pageShots.find((s) => s.id === shotId);
    if (shot === undefined) return;
    const live = [...takesOf(shot, ui)].reverse().find((j) => j.status === "running");
    if (live === undefined) return;
    void stopGenerate(live.id);
  };

  // 画布节点：每个节点自己跑一次 provider job，用节点自己的参数（composer 上改）。
  const runCanvasNode = async (id: string) => {
    const node = canvasNodes.find((n) => n.id === id);
    const prompt = node?.prompt.trim() ?? "";
    if (prompt === "") {
      patchCanvasNode(id, { status: "failed", error: "先写清楚这一格要生成什么" });
      return;
    }
    const p = node?.params;
    // 图片节点的产物是图，模型也得是图片模型：两者混在一起只会在第一跳就被拒。
    const kind: "image" | "video" = node?.kind === "image" ? "image" : "video";
    const model = p?.model ?? (kind === "image" ? imageModel : videoModel);
    const useRatio = p?.ratio ?? ratio;
    const useRes = p?.res ?? resolution;
    const useSecs = p?.dur ?? durationSec;
    /**
     * 短剧画布上的格子挂着镜头：跑一次就是这一镜多一条 take，
     * 所以得建一条生成记录（扔进侧栏对话里），产物才能回到分镜页的 take 列。
     * 自由画布的格子没有镜头，就不建记录，别把对话列表刷满。
     */
    const shotId = node?.shotId;
    const jobId = shotId !== undefined ? `cv-${Date.now().toString(36)}` : undefined;
    patchCanvasNode(id, { status: "running", error: undefined });
    if (jobId !== undefined && shotId !== undefined) {
      addJob({
        id: jobId,
        // 画布格子挂的就是某一镜：同一镜跑多少次都只是同一条会话里的版本。
        threadId: `shot:${shotId}`,
        specId: spec.id,
        pageId: page.id,
        prompt,
        kind,
        model,
        ratio: useRatio,
        res: useRes,
        secs: useSecs,
        createdAt: Date.now(),
        status: "running",
        // 画布格子的产物在画布和分镜 take 里看，不进侧栏对话列表。
        inChat: false,
        ...(p !== undefined && p.refPaths.length > 0 ? { refPaths: [...p.refPaths] } : {}),
      });
      attachTake(spec.id, page.id, shotId, jobId);
    }
    const out = await studioGenerate({
      prompt,
      kind,
      model,
      ...(kind === "image" ? {} : { duration: useSecs, steps: stepsOfQuality() }),
      aspectRatio: aspectOf(useRatio),
      resolution: resolutionParam(useRes),
      ...(p !== undefined && p.refPaths.length > 0 ? { refs: p.refPaths, refMode: p.ref } : {}),
      ...(jobId !== undefined ? { jobId } : {}),
    });
    if (!out.ok || out.relPath === undefined) {
      if (jobId !== undefined) patchJob(jobId, { status: "failed", error: out.error ?? "生成失败" });
      patchCanvasNode(id, { status: "failed", error: out.error ?? "生成失败" });
      return;
    }
    if (jobId !== undefined) patchJob(jobId, { status: "done", relPath: out.relPath });
    patchCanvasNode(id, { status: "done", relPath: out.relPath, error: undefined });
  };

  const applyPromptToStage = (text: string) => {
    setDraft(spec.id, page.id, text);
    setTopView("create");
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  /**
   * 资产页的「作参考」：把这一条挂到舞台的参考位，再跳回创作页。
   * 图片/视频都进参考位（视频可当风格或首帧参考）；音频同理，模型不收的会自己报错。
   */
  const useAssetAsRef = (item: StudioAssetItem) => {
    setStageRefs((prev) =>
      prev.some((r) => r.rel === item.rel)
        ? prev
        : [...prev, { rel: item.rel, name: item.name, kind: item.kind, bytes: item.bytes }],
    );
    setTopView("create");
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const heroCopy =
    spec.id === "design-studio"
      ? {
          lead: "今天想设计一个",
          em: "什么样的视觉",
        }
      : spec.id === "writing-studio"
        ? {
            lead: "今天想写一个",
            em: "什么样的故事",
          }
        : {
            lead: "今天想拍一个",
            em: "什么样的镜头",
          };

  /** 本页刚点的那一单：gen 对得上才算「我在跑」。 */
  const localRun =
    openedJob !== undefined && gen.status === "running" && gen.jobId === openedJob.id ? gen : undefined;
  /** 心跳说的正是这一单才作数。 */
  const liveBeat = openedJob === undefined ? null : (beats[openedJob.id] ?? null);
  /**
   * 这条对话还在跑吗。要么本页的 gen 对得上，要么记录说 running 且这一单还有心跳。
   * 只凭记录说 running 不算数：应用重启后记录会一直挂着 running，卡片就永远停在「排队」。
   * createdAt 更不能当证据 —— 它就是「已等 0:00」的来源。
   */
  const jobAlive =
    localRun !== undefined || remoteAlive === true || (jobRunning && liveBeat !== null) || (jobRunning && remoteAlive === null);
  const runStartAt = localRun?.startedAt ?? openedJob?.createdAt ?? 0;
  /**
   * 记录说在跑，但本页没在跑（切过创作台/皮肤）：不问青红皁白就等心跳是不行的——
   * 心跳订阅刚重建时会断一拍，2 秒宽限不够，会把真在跑的单误标成「已中断」。
   * 所以直接问主进程：真在跑就继续画进度，不在跑了才落成中断。
   */
  useEffect(() => {
    if (openedJob === undefined || !jobRunning || localRun !== undefined) {
      setRemoteAlive(localRun !== undefined ? true : null);
      return;
    }
    const id = openedJob.id;
    setRemoteAlive(null);
    let stop = false;
    const check = async () => {
      const active = await studioActiveJobs();
      if (stop) return;
      const running = active.includes(id);
      if (running) {
        setRemoteAlive(true);
        return;
      }
      /* 主进程已经不在跑了：它可能早就把成片写进磁盘，只是窗口刷新丢了那次返回值。
         先问账本，认到成片就补成已出片，认不到才落成中断。 */
      const done = (await studioJobResults()).find((r) => r.jobId === id);
      if (stop) return;
      setRemoteAlive(false);
      if (done !== undefined && done.ok && done.relPath !== undefined) {
        patchJob(id, {
          status: "done",
          relPath: done.relPath,
          ...(done.bytes === undefined ? {} : { bytes: done.bytes }),
          ...(done.elapsedMs === undefined ? {} : { elapsedMs: done.elapsedMs }),
          ...(done.actualSecs === undefined ? {} : { actualSecs: done.actualSecs }),
          ...(done.note === undefined ? {} : { note: done.note }),
        });
        return;
      }
      patchJob(id, { status: "interrupted" });
    };
    void check();
    const timer = setInterval(() => void check(), 3000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [jobRunning, openedJob?.id, localRun !== undefined]);
  /**
   * 整个会话对一次账：窗口刷新会把「正在等结果」的单打成中断/失败，但主进程早就把成片
   * 写进磁盘了。账本里认到的补成已出片，没认到的不动（真的没出片就还是它原来的样子）。
   *
   * 已经查过的 id 不重复查：threadVersions 每次渲染都是新数组，不拦会每秒发一次 IPC。
   */
  const ledgerChecked = useRef<Set<string>>(new Set());
  useEffect(() => {
    const targets = threadVersions.filter(
      (j) => j.status !== "done" && j.status !== "canceled" && !ledgerChecked.current.has(j.id),
    );
    if (targets.length === 0) return;
    let stop = false;
    void (async () => {
      const [results, active] = await Promise.all([studioJobResults(), studioActiveJobs()]);
      if (stop) return;
      const byId = new Map(results.map((r) => [r.jobId, r]));
      for (const j of targets) {
        const r = byId.get(j.id);
        if (r !== undefined && r.ok && r.relPath !== undefined) {
          ledgerChecked.current.add(j.id);
          patchJob(j.id, {
            status: "done",
            relPath: r.relPath,
            ...(r.bytes === undefined ? {} : { bytes: r.bytes }),
            ...(r.elapsedMs === undefined ? {} : { elapsedMs: r.elapsedMs }),
          });
          continue;
        }
        /* 主进程还在跑就先不记账：等它跑完再认，不然这一轮就永远查不到了。 */
        if (active.includes(j.id)) continue;
        ledgerChecked.current.add(j.id);
        /* 不在跑也没结果：这就是真断了。别让卡片永远停在「生成中」转圈。 */
        if (j.status === "running") patchJob(j.id, { status: "interrupted" });
      }
    })();
    return () => {
      stop = true;
    };
  }, [threadVersions]);
  const runSecs = localRun?.secs ?? openedJob?.secs ?? 5;
  const runRes = localRun?.res ?? openedJob?.res ?? "";
  const runModel = localRun?.model ?? openedJob?.model ?? "";
  /** 计时以本地时钟为准：心跳没到、或主进程压根没推，秒数也不能卡在 0:00。 */
  const liveElapsed = jobAlive ? Math.max(liveBeat?.elapsedMs ?? 0, Date.now() - runStartAt) : 0;
  /** 阶段：心跳报过真实阶段就用它，没报过就按「刚开始 = 排队」说，绝不编百分比。 */
  const liveStage =
    liveBeat !== null && liveBeat.elapsedMs > 0
      ? liveBeat.stage
      : liveElapsed < 1500
        ? "排队"
        : isImageModel(runModel)
          ? "绘制中"
          : "创作中";
  /** 进度条：按预估时长线性走，96% 封顶等真实结果（接口不吐步数）。 */
  const livePct = jobAlive
    ? Math.min(96, Math.round((liveElapsed / Math.max(1, estimateMs(runSecs, runRes, runModel))) * 100))
    : 0;
  /** 这一屏现在该显什么：还在跑 / 有成品 / 没成品。失联的 running 归到「没成品」。 */
  const doneRelPath = openedJob !== undefined && openedJob.status === "done" ? openedJob.relPath : undefined;
  /** 幕布画幅：记录里的比例，解析不出来按 16:9。 */
  const curtainState: "running" | "done" | "failed" = jobAlive
    ? "running"
    : doneRelPath !== undefined
      ? "done"
      : "failed";
  /** 失败原因：只说真话，不编「已完成」。 */
  const failText =
    openedJob === undefined
      ? ""
      : openedJob.status === "running"
        ? "这条生成已不在运行（应用重启或任务已结束），没有产物。"
        : openedJob.status === "interrupted"
          ? "这次生成被中断了（窗口关掉或进程退出），没有产物。"
          : openedJob.status === "canceled"
            ? "已停止：请求断了，没有产物。"
            : (openedJob.error ?? "这次没有出片。");
  /** 状态行只放一句：原文（可能是整段 HTTP 400）留给 title，别挤成一行截断。 */
  const stageText = liveStage.endsWith("中") ? liveStage : `${liveStage}中`;
  /**
   * 对话里的「再来一版」：就地再跑一单。
   *
   * 以前是把提示词填回创作页再提交（用户得自己跳回来按发送），现在参数和提示词
   * 都直接取自这一版，新的一单照样落在这条会话里，一眼能看到两版对比。
   */
  const replay = (
    job: { prompt: string; model: string; ratio: string; res: string; secs: number },
    threadId?: string,
  ) => {
    const prompt = job.prompt.trim();
    if (prompt === "") return;
    void runDirectGenerate(
      prompt,
      {
        ...(job.model === "" ? {} : { model: job.model }),
        ...(job.ratio === "" ? {} : { ratio: job.ratio }),
        ...(job.res === "" ? {} : { res: job.res }),
        ...(job.secs > 0 ? { secs: job.secs } : {}),
      },
      threadId === undefined ? undefined : { threadId },
    );
  };

  return (
    <div className={`st-stage-wrap ${topView === "chat" ? "is-chat" : ""}`}>
      {/* 项目包提示挂在外层：首页拖包进来也要看得到结果，不能只在聊天视图里说。 */}
      {packNote === null ? null : (
        <div className="st-pack-note" data-tone={packNote.tone} role="status" aria-live="polite">
          <span className="st-pack-note-ic" aria-hidden="true">
            <PackNoteIcon tone={packNote.tone} />
          </span>
          <div className="st-pack-note-body">
            <p className="st-pack-note-title">{packNote.title}</p>
            {packNote.tone === "ok" || packNote.lines.length === 0 ? null : (
              <ul className="st-pack-note-list">
                {packNote.lines.slice(0, 2).map((line, i) => (
                  <li key={`${i}-${line}`}>{line}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      {topView === "chat" ? (
        openedJob !== undefined ? (
          <section className="st-view is-chat-view" data-job-chat={openedJob.id}>
            <div className="st-dp">
              <header className="st-dp-head">
                <button type="button" className="st-dp-back" onClick={() => closeJob()}>
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M10.8 4.8 5.4 12l5.4 7.2" />
                  </svg>
                  回创作台
                </button>
                <div className="st-dp-title">
                  <span className="st-dp-ht" title={openedJob.prompt}>
                    {openedJob.prompt === "" ? spec.name : openedJob.prompt}
                  </span>
                </div>
              </header>

              <div className="st-dp-feed" ref={feedRef}>
                {threadVersions.map((j, i) => {
                  const nth = threadVersions.length - i;
                  const isCur = j.id === openedJob.id;
                  const shot =
                    j.status === "done" && j.relPath !== undefined && j.relPath !== "" ? j.relPath : undefined;
                  const live = isCur ? curtainState === "running" : j.status === "running";
                  const failed = shot === undefined && (isCur ? curtainState === "failed" : j.status === "failed");
                  const prev = i + 1 < threadVersions.length ? threadVersions[i + 1] : undefined;
                  const jModel = modelLabel(j.model === "" ? videoModel : j.model);
                  const jRes = j.res === "" ? resolution : j.res;
                  const jSecs = j.secs > 0 ? j.secs : durationSec;
                  // 请求 13 秒、显存只能出 3 秒时，界面必须显示 3：角标和参数行都照成片的实际时长写。
                  const jRealSecs = j.actualSecs !== undefined && j.actualSecs > 0 ? j.actualSecs : jSecs;
                  const jCut = j.actualSecs !== undefined && j.actualSecs > 0 && j.secs > 0 && j.actualSecs < j.secs - 0.5;
                  /* 排队中的单也在跑（主进程一次只跑一单，但队列里可以站着好几单），
                     每栏自己的心跳算自己的进度，不能全挂到当前打开的那一单上。 */
                  const jBeat = beats[j.id];
                  const ownElapsed = isCur ? liveElapsed : (jBeat?.elapsedMs ?? 0);
                  const ownPct = isCur
                    ? livePct
                    : jBeat === undefined
                      ? null
                      : Math.max(
                          1,
                          Math.min(
                            96,
                            Math.round(
                              (ownElapsed /
                                Math.max(1, estimateMs(jSecs, jRes, j.model === "" ? videoModel : j.model))) *
                                100,
                            ),
                          ),
                        );
                  const ownStage = isCur
                    ? stageText
                    : jBeat === undefined
                      ? "排队中"
                      : jBeat.stage.endsWith("中")
                        ? jBeat.stage
                        : `${jBeat.stage}中`;
                  const refs = j.refPaths ?? [];
                  const failReason = isCur ? failText : (j.error ?? "");
                  const state = shot !== undefined ? "done" : failed ? "failed" : "running";
                  const box = ratioBox(j.ratio);
                  return (
                    <article key={j.id} className={`st-rnd is-${state}${isCur ? " is-on" : ""}`}>
                      <span className="st-rnd-rail" aria-hidden="true">
                        <b className="st-rnd-nth">{String(nth).padStart(2, "0")}</b>
                      </span>
                      <div className="st-rnd-h">
                        <span className="st-rnd-time">{shortTime(j.createdAt)}</span>
                        <span className={`st-rnd-state is-${state}`}>
                          {state === "done" ? "已出片" : state === "failed" ? "失败" : ownPct === null ? "生成中" : `${ownPct}%`}
                        </span>
                        <span className="st-rnd-spacer" />
                        {prev === undefined ? null : (
                          <button type="button" className="st-rnd-btn" onClick={() => setCmpPair({ a: prev.id, b: j.id })}>
                            对比上一轮
                          </button>
                        )}
                        {isCur ? null : (
                          <button type="button" className="st-rnd-btn" onClick={() => openJob(j.id)}>
                            用这版改
                          </button>
                        )}
                      </div>
                      <div className="st-rnd-b">
                        <div
                          className={`st-rnd-media is-${box.shape}`}
                          style={{ "--rnd-ar": box.css, "--rnd-num": box.num } as CSSProperties}
                        >
                          {shot === undefined ? null : (
                            <div className="st-rnd-frame">
                              <ResultPreview rel={shot} />
                              <span className="st-rnd-chip">
                                {j.ratio} · {jRes}
                              </span>
                              {(j.kind ?? "video") === "image" ? null : (
                                <span className={`st-rnd-chip is-dur${jCut ? " is-cut" : ""}`} title={jCut ? `请求 ${jSecs} 秒，显存只能出 ${Math.round(jRealSecs)} 秒` : undefined}>
                                  {Math.round(jRealSecs)}s
                                </span>
                              )}
                            </div>
                          )}
                          {shot !== undefined ? null : failed ? (
                            <div className="st-rnd-hint is-err">
                              <b>这一单没有出片</b>
                              <span title={failReason}>{failReason === "" ? "生成失败" : failReason}</span>
                            </div>
                          ) : (
                            <div className="st-rnd-hint is-live">
                              <div className="st-rnd-ring" style={{ "--p": ownPct ?? 0 } as CSSProperties}>
                                <b>{ownPct === null ? "…" : `${ownPct}%`}</b>
                              </div>
                              <span className="st-rnd-stage">{ownStage}</span>
                              {ownElapsed > 0 ? (
                                <span className="st-rnd-wait">已等 {Math.round(ownElapsed / 1000)}s</span>
                              ) : null}
                              <div className="st-rnd-bar" style={{ "--p": ownPct ?? 0 } as CSSProperties}>
                                <i />
                              </div>
                            </div>
                          )}
                        </div>
                        <div className="st-rnd-info">
                          <div className="st-rnd-block">
                            <span className="st-rnd-k">提示词</span>
                            <p className="st-rnd-prompt" title={j.prompt}>
                              {j.prompt}
                            </p>
                          </div>
                          <dl className="st-rnd-meta">
                            <div>
                              <dt>模型</dt>
                              <dd>{jModel}</dd>
                            </div>
                            <div>
                              <dt>画幅</dt>
                              <dd>{j.ratio}</dd>
                            </div>
                            <div>
                              <dt>规格</dt>
                              <dd>{jRes}</dd>
                            </div>
                            <div>
                              <dt>时长</dt>
                              <dd>
                                {(j.kind ?? "video") === "image"
                                  ? "—"
                                  : jCut
                                    ? `${jSecs}s → 实出 ${Math.round(jRealSecs)}s`
                                    : `${jSecs}s`}
                              </dd>
                            </div>
                          </dl>
                          <div className="st-rnd-block">
                            <span className="st-rnd-k">素材</span>
                            {refs.length === 0 ? (
                              <span className="st-rnd-noref">无</span>
                            ) : (
                              <div className="st-rnd-refs">
                                {refs.map((rel) => (
                                  <span
                                    key={rel}
                                    className="st-rnd-ref"
                                    style={{ backgroundImage: `url(${studioMediaUrl(rel)})` }}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                          {j.note === undefined || j.note === "" ? null : <div className="st-rnd-note">{j.note}</div>}
                          <div className="st-rnd-acts">
                            {shot === undefined ? null : (
                              <button type="button" className="st-rnd-btn" onClick={() => setZoomRef(shot)}>
                                看大图
                              </button>
                            )}
                            {isCur && live ? (
                              <button type="button" className="st-rnd-btn is-stop" onClick={() => void stopGenerate(j.id)}>
                                <svg viewBox="0 0 12 12" aria-hidden="true">
                                  <rect x="3.4" y="3.4" width="5.2" height="5.2" rx="1.1" />
                                </svg>
                                停止
                              </button>
                            ) : null}
                            <button type="button" className="st-rnd-btn is-primary" disabled={live} onClick={() => replay(j, openedThread)} title={live ? "这一版还在跑，等它出片" : "不改提示词，用同一套参数再生成一版"}>
                              <svg viewBox="0 0 12 12" aria-hidden="true">
                                <path d="M9.6 4.5A4.1 4.1 0 1 0 10.2 7.4" />
                                <path d="M9.8 1.7v3.1H6.7" />
                              </svg>
                              再来一版
                            </button>
                          </div>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>

                  <div className="st-dp-composer">
                    <ComposerCard
                      key={openedJob.id}
                      initialPrompt={openedJob.prompt}
                      initialModel={openedJob.model === "" ? videoModel : openedJob.model}
                      initialRatio={aspectOf(openedJob.ratio) ?? ratio}
                      initialRes={openedJob.res === "" ? resolution : openedJob.res}
                      initialSecs={openedJob.secs > 0 ? openedJob.secs : durationSec}
                      kind={openedJob.kind ?? "video"}
                      busy={curtainState === "running"}
                      onSend={(p) =>
                        void runDirectGenerate(p.prompt, p, { threadId: openedThread })
                      }
                      refs={composerRefs}
                      onPickRefs={() => void pickComposerRefs()}
                      onRemoveRef={removeComposerRef}
                      onIngestFiles={(files) => void ingestComposerFiles(files)}
                    />
                  </div>
                {cmpPair === null ? null : (() => {
                  const cmpA = threadVersions.find((j) => j.id === cmpPair.a);
                  const cmpB = threadVersions.find((j) => j.id === cmpPair.b);
                  if (cmpA === undefined || cmpB === undefined) return null;
                  return createPortal(
                    <CompareLayer
                      a={cmpA}
                      b={cmpB}
                      label={(m) => modelLabel(m === "" ? videoModel : m)}
                      onClose={() => setCmpPair(null)}
                    />,
                    document.body,
                  );
                })()}
            </div>
          </section>
        ) : (
        <section className="st-view is-chat-view">
          <div className="st-chat-view">
            <div className="st-chat-head">
              <button type="button" className="st-back-btn" onClick={() => setTopView("create")}>
                ‹ 回创作台
              </button>
              <span className="st-chat-title">
                {spec.name} · {genMode}
              </span>
              <button
                type="button"
                className={`st-carry-btn ${carry ? "is-on" : ""}`}
                onClick={() => setCarry(spec.id, page.id, !carry)}
              >
                {carry ? `设定已附带（${ratio} · ${resolution} · ${durationSec}s）` : "设定未附带"}
              </button>
              <button type="button" className="st-back-btn" onClick={props.onNewSession}>
                + 新会话
              </button>
            </div>
            <div className="st-chat-body">
              <StudioAgentStage
                session={props}
                jobs={jobsOfPage(spec.id, page.id, ui)}
                genMode={genMode}
                ratio={ratio}
                resolution={resolution}
                durationSec={durationSec}
                modelLabel={stageModelLabel}
                onSend={sendWithSettings}
              />
            </div>
          </div>
        </section>
        )
      ) : topView === "canvas" ? (
        <section className="st-view">
          <CanvasView
            nodes={canvasNodes}
            edges={canvasEdgesOf(ui)}
            onAddNode={({ kind, prompt, x, y, params }) => addCanvasNode({ kind, prompt, x, y, params })}
            onMoveNode={(id, x, y) => patchCanvasNode(id, { x, y })}
            onPromptNode={(id, prompt) => patchCanvasNode(id, { prompt })}
            onParamsNode={(id, patch) => {
              const cur = canvasNodes.find((n) => n.id === id);
              if (!cur) return;
              patchCanvasNode(id, { params: { ...cur.params, ...patch } });
            }}
            onRunNode={(id) => void runCanvasNode(id)}
            onRemoveNode={(id) => removeCanvasNode(id)}
            onLinkNodes={(from, to) => linkCanvasNodes(from, to)}
            onUnlinkNodes={(from, to) => unlinkCanvasNodes(from, to)}
            projectName={openCanvasDocOf(ui)?.name}
          />
        </section>
      ) : topView === "tools" ? (
        <section className="st-view">
          <ToolsView
            onUsePrompt={(text) => applyPromptToStage(text)}
            onNewWorkflow={() => {
              clearCanvas();
              setTopView("canvas");
            }}
          />
        </section>
      ) : topView === "explore" ? (
        <section className="st-view">
          <ExploreView onUsePrompt={(text) => applyPromptToStage(text)} />
        </section>
      ) : topView === "assets" ? (
        <section className="st-view">
          <AssetsView
            onUseAsRef={useAssetAsRef}
            onCreate={() => setTopView("create")}
            canvases={canvasDocsOf(ui)}
            onOpenCanvas={(id) => {
              loadCanvasDoc(id);
              setTopView("canvas");
            }}
            onNewCanvas={() => {
              clearCanvas();
              setTopView("canvas");
            }}
            onRemoveCanvas={(id) => removeCanvasDoc(id)}
            onRenameCanvas={(id, name) => renameCanvasDoc(id, name)}
            dramas={dramaProjects}
            onRemoveDrama={(id) => dropDrama(id)}
            onOpenDrama={(id) => {
              const d = dramaById(id, ui);
              const first = d === null ? undefined : episodesOf(d)[0];
              if (d === null || first === undefined) return;
              openTpl("story");
              openPage(DRAMA_SPEC_ID, episodePage(d, first));
              setV8Entered(true);
            }}
          />
        </section>
      ) : topView === "tpl" ? (
        <section className="st-view">
          {activeTpl === "story" ? (
            v8Entered ? (
            <StudioV8Workbench
              projectName={openDrama?.name ?? spec.name}
              cover={openDrama?.cover ?? null}
              projectId={openDrama?.id ?? page.id}
              episodeTitle={openEps[openEpAt]?.name ?? "第 1 集"}
              episodes={openEpList}
              episodePageId={page.id}
              canRemoveEpisode={openEps.length > 1}
              onPickEpisode={(pid) => openPage(DRAMA_SPEC_ID, pid)}
              onAddEpisode={() => {
                if (openDrama !== null) addEpisode(openDrama.id);
              }}
              onImportEpisodes={(bodies) => {
                const d = openDrama;
                if (d === null || bodies.length === 0) return;
                /* 导入就是按集铺开：第 1 集写进已有那集，其余每集新排一个再写正文。 */
                const head = episodesOf(d)[0];
                for (let i = 0; i < bodies.length; i += 1) {
                  const cur = i === 0 ? head : addEpisode(d.id);
                  if (cur === null || cur === undefined) break;
                  setScriptText(DRAMA_SPEC_ID, episodePage(d, cur), bodies[i] ?? "");
                }
                if (head !== undefined) openPage(DRAMA_SPEC_ID, episodePage(d, head));
              }}
              onRemoveEpisode={(pid) => {
                if (openDrama !== null) removeEpisode(openDrama.id, pid);
              }}
              ratio={ratio}
              resolution={resolution}
              fps={fps}
              durationSec={durationSec}
              model={videoModel}
              genre={openDrama?.genre ?? ""}
              styleName={openDrama?.style ?? ""}
              onSpecChange={(patch) => {
                if (openDrama !== null) setDramaSpec(openDrama.id, patch);
              }}
              shots={dramaShots}
              episodeShots={episodeShots}
              scriptText={scriptOf(spec.id, page.id, ui)}
              onScriptChange={(text) => setScriptText(spec.id, page.id, text)}
              onShotUpdate={(id, patch) => updateShot(spec.id, page.id, id, patch)}
              onShotAdd={(seed) => addShot(spec.id, page.id, seed)}
              onShotInsert={(id, side) => insertShot(spec.id, page.id, id, side)}
              onShotRemove={(id) => removeShot(spec.id, page.id, id)}
              onShotMove={(id, delta) => moveShot(spec.id, page.id, id, delta)}
              onShotPick={(shotId, jobId) => pickTake(spec.id, page.id, shotId, jobId)}
              onStopShot={stopShot}
              onSplitShots={(text) => v8SplitShots(text)}
              onBatchGenerate={(items, opts) => void v8BatchGenerate(items, opts)}
              onBatchStop={() => {
                v8BatchStop.current = true;
                /* 以前只把一个开关置真：已经交出去的 33 单还在队列里排着，
                   只能等它们一单单跑完。现在按名单逐个退队。 */
                for (const id of batchJobs.current) void cancelStudioGenerate(id);
                batchJobs.current = [];
              }}
              onExportScript={(text) => v8ExportScript(text)}
              onModelChange={(m) => setVideoModel(m)}
              onResolutionChange={(r) => setResolution(r)}
              onGenerate={(prompt, shotId, refs) => {
                const sh = shotId === undefined ? undefined : pageShots.find((s) => s.id === shotId);
                return runDirectGenerate(prompt, { secs: secsOfShot(sh) }, {
                  stay: true,
                  keepDraft: true,
                  ...(shotId === undefined ? {} : { shotId }),
                  ...(refs === undefined || refs.length === 0
                    ? {}
                    : {
                        refs,
                        ...(sh?.firstRel === undefined
                          ? {}
                          : { refMode: "首帧", firstFrame: sh.firstRel }),
                      }),
                  /* 这一镜挂了尾帧就得送：以前只有批量那条路带 lastFrame，
                     单镜出片时挂好的尾帧直接被丢掉，看起来就像首尾帧没用起来。 */
                  ...(sh?.lastRel === undefined ? {} : { lastFrame: sh.lastRel }),
                });
              }}
              onReframeRerun={(shotId, frameRel) => {
                /* 改好的帧当首帧喂回去：提示词还是这一镜原来的那句，动作重新生成。 */
                const shot = dramaShots.find((s) => s.id === shotId);
                void runDirectGenerate(shot?.brief ?? "", undefined, {
                  stay: true,
                  keepDraft: true,
                  shotId,
                  refs: [frameRel],
                  /* 改好的那帧就是新的真首帧：如果只当参考图，重跑会把构图又想象一遍。 */
                  firstFrame: frameRel,
                });
              }}
              onCanvasChange={(patch) => {
                if (patch.ratio !== undefined) setRatio(patch.ratio);
                if (patch.resolution !== undefined) setResolution(patch.resolution);
                if (patch.fps !== undefined) setFps(patch.fps);
              }}
              onBack={() => setV8Entered(false)}
            />
            ) : (
              <StudioV8Home
                projects={dramaProjects}
                gen={v8Gen}
                onGen={patchV8Gen}
                refs={stageRefs}
                onPickRefs={() => void pickStageRefs()}
                onIngestRefs={(files) => void ingestStageFiles(files)}
                onRemoveRef={(rel) => setStageRefs((prev) => prev.filter((r) => r.rel !== rel))}
                onStart={(payload) => {
                  patchV8Gen(payload.gen);
                  /* 创作设置里的画幅 / 清晰度 / 帧率要跟着这次开工落盘：
                     以前只活在首页那份草稿里，生成时根本读不到，选了等于没选。 */
                  setRatio(payload.spec.ratio);
                  setResolution(payload.spec.res);
                  setFps(payload.spec.fps);
                  /* 上传的剧本已经在 `payload.prompt` 里；拆回来才能落正文、认角色、拆分镜。
                     一份文件可能装了好几集，也可能一次传了好几份：全部按集摊平，
                     不能只认第一份，否则「第 2 集」那一份进来就没了。 */
                  const chunks: { title: string; body: string }[] = [];
                  for (const doc of scriptDocs(payload.prompt)) {
                    const title = scriptTitle(doc.text, doc.name, payload.prompt);
                    const eps = scriptEpisodes(doc.text);
                    if (eps.length === 0) {
                      const body = scriptBody(doc.text) || doc.text;
                      if (body.trim() !== "") chunks.push({ title, body });
                      continue;
                    }
                    for (const ep of eps) {
                      if (ep.body.trim() !== "") chunks.push({ title, body: ep.body });
                    }
                  }
                  if (chunks.length === 0 && payload.prompt.trim() !== "") {
                    /* 直接粘进输入框的稿子没有【文件名】包裹，走不了 scriptDocs；
                       这里同样按集切，不然两集的稿子只会得到一集。 */
                    const title = dramaTitle(payload.prompt);
                    const eps = scriptEpisodes(payload.prompt);
                    if (eps.length > 0) {
                      for (const ep of eps) {
                        if (ep.body.trim() !== "") chunks.push({ title, body: ep.body });
                      }
                    }
                    if (chunks.length === 0) {
                      chunks.push({ title, body: scriptBody(payload.prompt) || payload.prompt });
                    }
                  }
                  const drama = createDrama(chunks[0]?.title ?? dramaTitle(payload.prompt));
                  /* 人物表落成项目级的一份：切集之后每集正文里都没了「## 人物」那段，
                     建角色卡、补人设时只能从这份里拿。 */
                  saveCastSheet(drama.id, castSheetOf(payload.prompt));
                  /* 一集一条：`## 第 2 集` 自成一集，不塞进第 1 集当后续镜头。
                     第一集用建剧时自带的那个，后面每集新排一个。 */
                  for (let i = 0; i < chunks.length; i += 1) {
                    const cur = i === 0 ? episodesOf(drama)[0] : addEpisode(drama.id);
                    if (cur === null || cur === undefined) break;
                    setScriptText(DRAMA_SPEC_ID, episodePage(drama, cur), chunks[i]?.body ?? "");
                  }
                  const head = episodesOf(drama)[0];
                  if (head !== undefined) openPage(DRAMA_SPEC_ID, episodePage(drama, head));
                  setV8Entered(true);
                }}
                onOpenStudio={() => {
                  /* 去资产页选 / 去新建：进去的必须是短剧工作室里真实存在的一部。 */
                  if (dramaById(page.id, ui) === null) createDrama("未命名短剧");
                  setV8Entered(true);
                }}
                onOpenProject={(id) => {
                  /* 短剧是同一个工作室下的一页：点卡片先进它的第 1 集。 */
                  const d = dramaById(id, ui);
                  const first = d === null ? undefined : episodesOf(d)[0];
                  if (d !== null && first !== undefined) openPage(DRAMA_SPEC_ID, episodePage(d, first));
                  setV8Entered(true);
                }}
                onNewProject={() => {
                  createDrama("未命名短剧");
                  setV8Entered(true);
                }}
                onRenameProject={(id, name) => renameDrama(id, name)}
                onPinProject={(id, on) => pinDrama(id, on)}
                onRemoveProject={(id) => removeDrama(id)}
                onPackNew={(files) => void newDramaFromPack(files)}
                onPackUpdate={(id) => void updatePackFromDialog(id)}
                onOpenTools={() => setV8Entered(true)}
                onOpenCanvas={() => {
                  openDramaCanvas(spec.id, page.id);
                  setV8Entered(false);
                  setTopView("canvas");
                }}
              />
            )
          ) : (
            <TplView
            tplKey={activeTpl}
            ratio={ratio}
            resolution={resolution}
            durationSec={durationSec}
            model={videoModel}
            projectName={openDrama?.name ?? spec.name}
            scriptText={scriptOf(spec.id, page.id, ui)}
            onScriptChange={(text) => setScriptText(spec.id, page.id, text)}
            shots={dramaShots}
            refPaths={stageRefs.filter((r) => r.kind === "image").map((r) => r.rel)}
            onGenerateShot={(prompt, shotId) =>
              void runDirectGenerate(prompt, undefined, {
                stay: true,
                ...(shotId === undefined ? {} : { shotId }),
              })
            }
            onShotAdd={(seed) => addShot(spec.id, page.id, seed)}
            onShotInsert={(id, side) => insertShot(spec.id, page.id, id, side)}
            onShotRemove={(id) => removeShot(spec.id, page.id, id)}
            onShotMove={(id, delta) => moveShot(spec.id, page.id, id, delta)}
            onShotUpdate={(id, patch) => updateShot(spec.id, page.id, id, patch)}
            onShotPick={(shotId, jobId) => pickTake(spec.id, page.id, shotId, jobId)}
            onResetShots={() => resetShots(spec.id, page.id)}
            onOpenMedia={(rel) => setZoomRef(rel)}
            onBack={() => setTopView("create")}
          />
          )}
        </section>
      ) : (
        <section className="st-view is-create-view" data-view="create">
          <div className="st-stage st-home">
            <div className="st-home-hero">
              <h1>
                {heroCopy.lead}
                <em>{heroCopy.em}</em>？
              </h1>
            </div>

            <div
              className={`st-comp-card is-home ${expanded ? "is-expanded" : ""}${refDragOver ? " is-drop" : ""}`.trim()}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData?.files ?? []);
                if (files.length === 0) return;
                e.preventDefault();
                void ingestStageFiles(files);
              }}
              onDragOver={(e) => {
                if (!Array.from(e.dataTransfer.types).includes("Files")) return;
                e.preventDefault();
                setRefDragOver(true);
              }}
              onDragLeave={() => setRefDragOver(false)}
              onDrop={(e) => {
                const files = Array.from(e.dataTransfer.files);
                setRefDragOver(false);
                if (files.length === 0) return;
                e.preventDefault();
                void ingestStageFiles(files);
              }}
            >
              <div className="st-comp-main">
              <div className="st-comp-top">
                <button
                  type="button"
                  className={`st-ref-slot ${stageRefs.length > 0 ? "has-file" : ""}`}
                  onClick={() => void pickStageRefs()}
                  title={
                    stageRefs.length > 0
                      ? `已选 ${stageRefs.length} 个参考：${stageRefs.map((r) => r.name).join("、")}`
                      : "上传参考图 / 音视频 / 剧本"
                  }
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path d="M8 3.2v9.6M3.2 8h9.6" strokeLinecap="round" />
                  </svg>
                  {stageRefs.length > 0 && <i className="st-ref-dot" />}
                </button>

                {/* 缩略图紧跟参考槽排在同一行：单开一行只会在右边留一大块空 */}
                {stageRefs.length > 0 ? (
                  <div className="st-ref-list">
                    {stageRefs.map((r) => (
                      <span key={r.rel} className="st-ref-item" title={r.rel}>
                        <button
                          type="button"
                          className="st-thumb-open"
                          title={r.name}
                          onPointerEnter={(e) => peekIn(r.rel, e.currentTarget)}
                          onPointerLeave={peekOut}
                          onClick={() => {
                            peekOut();
                            setZoomRef(r.rel);
                          }}
                        >
                          <RefThumb rel={r.rel} />
                        </button>
                        <button
                          type="button"
                          className="st-ref-x"
                          title="移除"
                          onClick={() => setStageRefs((prev) => prev.filter((x) => x.rel !== r.rel))}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                <div className={`st-comp-input ${filled ? "is-filled" : ""}`}>
                  <textarea
                    ref={textareaRef}
                    rows={2}
                    value={draft}
                    aria-label="创作描述"
                    placeholder="描述你的镜头：角色、动作、场景、氛围… ／ 唤起技能，@ 插入主体"
                    onChange={(e) => setDraft(spec.id, page.id, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        sendStage();
                      }
                      if (e.key === "/" && draft === "") {
                        setOpenPop("skill");
                      }
                    }}
                  />
                </div>

                <button
                  type="button"
                  className="st-comp-expand"
                  title={expanded ? "收起输入框" : "展开输入框"}
                  onClick={() => setExpanded((v) => !v)}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M9.5 3.5h3v3M6.5 12.5h-3v-3M12.5 3.5l-4 4M3.5 12.5l4-4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              </div>
              <div className="st-comp-tools">
                <div className="st-comp-chips">
                {(() => {
                  const currentMode = HOME_MODES.find((m) => m.mode === genMode) ?? HOME_MODES[0];
                  return (
                    <div className="st-mode-menu">
                      <button
                        type="button"
                        className={`st-tool-pill st-mode-chip ${openPop === "mode" ? "is-on" : ""}`.trim()}
                        style={{ "--md-c": currentMode.color } as CSSProperties}
                        title="切换创作模式"
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenPop((p) => (p === "mode" ? null : "mode"));
                        }}
                      >
                        <MdGlyph inner={currentMode.icon} />
                        <span>{currentMode.mode}</span>
                        <svg className="st-mode-caret" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                          <path d="M3 4.5l3 3 3-3" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                    </div>
                  );
                })()}
                <button
                  type="button"
                  className={`st-model-chip ${openPop === "model" ? "is-on" : ""}`.trim()}
                  title="当前视频模型"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenPop((p) => (p === "model" ? null : "model"));
                  }}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M8 2.2l1.3 3.5 3.5 1.3-3.5 1.3L8 11.8 6.7 8.3 3.2 7l3.5-1.3Z" strokeLinejoin="round" />
                    <path d="M12.4 11.2l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5Z" strokeLinejoin="round" />
                  </svg>
                  {stageModelLabel}
                </button>

                <button
                  type="button"
                  className="st-tool-pill"
                  title="参考怎么用：图 / 视频 / 音频混合参考时，按哪种方式喂给模型"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenPop((p) => (p === "ref" ? null : "ref"));
                  }}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <rect x="2.4" y="2.4" width="4.2" height="4.2" rx="1.1" />
                    <rect x="9.4" y="2.4" width="4.2" height="4.2" rx="1.1" />
                    <rect x="2.4" y="9.4" width="4.2" height="4.2" rx="1.1" />
                    <path d="M11.5 9.2v5M9 11.7h5" strokeLinecap="round" />
                  </svg>
                  {refModeOf()}
                  <svg className="st-caret-svg" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path d="M3 4.5l3 3 3-3" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>

                <button
                  type="button"
                  className="st-tool-pill st-spec-pill"
                  title="比例 · 清晰度 · 时长 · 数量"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenPop((p) => (p === "settings" ? null : "settings"));
                  }}
                >
                  <b>{ratio}</b>
                  <i />
                  <b>{resolution}</b>
                  <i />
                  <b>{durationSec}s</b>
                  <i />
                  <b>{count}个</b>
                  <svg className="st-caret-svg" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path d="M3 4.5l3 3 3-3" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>

                <button
                  type="button"
                  className="st-tool-pill"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenPop((p) => (p === "skill" ? null : "skill"));
                  }}
                >
                  <span className="st-chip-ic">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M3 13l6.5-6.5M11 2.5l.6 1.9 1.9.6-1.9.6-.6 1.9-.6-1.9-1.9-.6 1.9-.6ZM5 2l.4 1.2L6.6 3.6 5.4 4 5 5.2 4.6 4 3.4 3.6 4.6 3.2Z" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </span>
                  技能
                </button>

                <button
                  type="button"
                  className="st-tool-pill is-icon"
                  title="插入 @主体"
                  onClick={() => applyPromptToStage(`${draft}@主角·阿岚 `)}
                >
                  @
                </button>

                </div>
                <div className="st-comp-acts">
                <button
                  type="button"
                  className={`st-send-btn ${filled ? "is-ready" : ""}`}
                  title="发送 (Enter)"
                  onClick={sendStage}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8">
                    <path d="M8 12.5v-9M4.2 7.2 8 3.5l3.8 3.7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
                </div>
              </div>
              </div>

              {openPop === "skill" && (
                <PopSkill
                  onPickTpl={(tplKey) => {
                    setOpenPop(null);
                    openTpl(tplKey);
                  }}
                />
              )}
              {openPop === "mode" && (
                <PopMode
                  current={genMode}
                  onSelect={(m) => {
                    setGenMode(m);
                    setOpenPop(null);
                  }}
                />
              )}
              {openPop === "ref" && (
                <PopRef
                  current={refModeOf()}
                  onSelect={(m) => {
                    setRefMode(m);
                    setOpenPop(null);
                  }}
                />
              )}
              {openPop === "model" && (
                <PopModel
                  kind={stageKind}
                  current={stageModel}
                  onSelect={(id) => {
                    // 两边的模型各记各的：切回出片时还是上次那个视频模型。
                    if (stageKind === "image") setImageModel(id);
                    else setVideoModel(id);
                    setOpenPop(null);
                  }}
                />
              )}
              {openPop === "settings" && (
                <PopSettings
                  ratio={ratio}
                  resolution={resolution}
                  durationSec={durationSec}
                  count={count}
                  timed={stageKind !== "image"}
                  {...(stageKind === "image" ? { resOptions: CARD_RES_IMAGE } : {})}
                  onRatio={setRatio}
                  onResolution={setResolution}
                  onDuration={setDurationSec}
                  onCount={setGenCount}
                />
              )}
            </div>

            {/* 最近作品按类摆：短剧是整部（不进单集），自由创作再分视频 / 图片。空的类不占地方。 */}
            {dramaProjects.length > 0 || recentVideo.length > 0 || recentImage.length > 0 ? (
              <div className="st-works-stack">
                {dramaProjects.length > 0 ? (
                  <section className="st-works" aria-label="我的短剧">
                    <div className="st-works-head">
                      <span>
                        我的短剧<i className="st-works-n">{dramaProjects.length}</i>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          peekOut();
                          openTpl("story");
                          setV8Entered(false);
                        }}
                      >
                        全部短剧 →
                      </button>
                    </div>
                    <div className="st-works-grid">
                      {dramaProjects.slice(0, 4).map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className="st-work"
                          title={`${p.title} · ${p.sub}`}
                          onPointerEnter={() => {
                            if (p.thumbKind === "video" && p.thumb !== "") liveIn(p.thumb);
                          }}
                          onPointerLeave={liveOut}
                          onClick={() => {
                            liveOut();
                            /* 首页卡片是看片的：有片就直接按集播；一镜都没出片才回分镜页去拍。 */
                            if (p.episodes.some((e) => e.rels.length > 0)) {
                              setDramaPlay(p.id);
                              return;
                            }
                            const d = dramaById(p.id, ui);
                            const first = d === null ? undefined : episodesOf(d)[0];
                            if (d === null || first === undefined) return;
                            openTpl("story");
                            openPage(DRAMA_SPEC_ID, episodePage(d, first));
                            setV8Entered(true);
                          }}
                        >
                          <span className="st-work-thumb">
                            {p.thumb === "" ? (
                              <i className="st-work-ico" />
                            ) : p.thumbKind === "video" ? (
                              liveRel === p.thumb ? (
                                <video className="st-work-live" src={p.thumb} muted autoPlay loop playsInline />
                              ) : (
                                <VideoThumb src={p.thumb} />
                              )
                            ) : (
                              <img src={p.thumb} alt="" loading="lazy" />
                            )}
                            <i className="st-work-badge">{p.eps}</i>
                            <i
                              className="st-work-cover"
                              title="换封面：从本机选一张图"
                              onClick={(e) => {
                                /* 这层也在卡片的 button 里：先拦掉冒泡，否则选图会顺带开播放 */
                                e.preventDefault();
                                e.stopPropagation();
                                void pickStudioUpload("image").then((res) => {
                                  const rel = res.items[0]?.rel;
                                  if (rel !== undefined) setDramaCover(p.id, rel);
                                });
                              }}
                            >
                              换封面
                            </i>
                          </span>
                          <span className="st-work-meta">
                            <span className="st-work-name">{p.title}</span>
                            <i className={`st-work-dot ${p.running ? "is-run" : "is-done"}`} />
                          </span>
                          <span className="st-drama-bar">
                            <u style={{ width: `${Math.min(100, Math.max(2, p.pct))}%` }} />
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                ) : null}
                {[
                  { key: "video", label: "视频创作", items: recentVideo },
                  { key: "image", label: "图片创作", items: recentImage },
                ].map((g) =>
                  g.items.length === 0 ? null : (
                    <section key={g.key} className="st-works" aria-label={g.label}>
                      <div className="st-works-head">
                        <span>
                          {g.label}<i className="st-works-n">{g.items.length}</i>
                        </span>
                        <button type="button" onClick={() => setTopView("assets")}>
                          查看全部 →
                        </button>
                      </div>
                      <div className="st-works-grid">
                        {g.items.map((job) => {
                          const rel = job.relPath ?? "";
                          const kind = rel === "" ? null : mediaKindOfRel(rel);
                          const url = rel === "" ? "" : studioMediaUrl(rel);
                          return (
                            <button
                              key={job.id}
                              type="button"
                              className="st-work"
                              title={job.prompt === "" ? "未命名作品" : job.prompt}
                              onPointerEnter={() => {
                                if (kind === "video" && rel !== "") liveIn(rel);
                              }}
                              onPointerLeave={liveOut}
                              onClick={() => {
                                // 首页的卡片是用来「看成品」的：直接开播放器/大图，不拉回对话
                                liveOut();
                                setZoomRef(rel);
                              }}
                            >
                              <span className="st-work-thumb">
                                {kind === "image" ? (
                                  <img src={url} alt="" loading="lazy" />
                                ) : kind === "video" ? (
                                  liveRel === rel ? (
                                    <video className="st-work-live" src={url} muted autoPlay loop playsInline />
                                  ) : (
                                    <VideoThumb src={url} />
                                  )
                                ) : (
                                  <i className="st-work-ico" />
                                )}
                                <i className="st-work-badge">
                                  {job.kind === "image" ? "图" : `${job.secs}s`}
                                </i>
                              </span>
                              <span className="st-work-meta">
                                <span className="st-work-name">{job.prompt === "" ? "未命名作品" : job.prompt}</span>
                                <i className="st-work-dot is-done" />
                              </span>
                              <span className="st-work-sub">{shortTime(job.createdAt)}</span>
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ),
                )}
              </div>
            ) : null}
          </div>
        </section>
      )}
      {/* 预览浮层挂在组件树里、portal 到 body，不受舞台滚动影响。 */}
      {zoomRef !== null ? <MediaLightbox rel={zoomRef} onClose={() => setZoomRef(null)} /> : null}
      {dramaPlay === null
        ? null
        : (() => {
            const d = dramaProjects.find((p) => p.id === dramaPlay);
            return d === undefined ? null : <EpisodePlayer drama={d} onClose={() => setDramaPlay(null)} />;
          })()}
      {peekRef !== null
        ? createPortal(
            <div className="st-ref-peek" style={{ left: peekRef.x, top: peekRef.y }}>
              <MediaPeek rel={peekRef.rel} />
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
