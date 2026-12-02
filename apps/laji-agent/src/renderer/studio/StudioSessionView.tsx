/**
 * 创造模式 · 主区（严格对齐 docs/prototypes/studio-creator-mode.html 的 .stage-wrap）。
 *
 * 结构：
 *   - 右上角不再有任何悬浮胶囊/额度/头像（原型里的商业化入口已全部移除）
 *   - 创作舞台 .st-stage（点阵暗色底）：
 *       1. 居中大标题 .st-hero-title（你好，今天想要创作什么？）
 *       2. 居中 386×50 大号胶囊分段 .st-seg-top（生成 / 画布）
 *       3. 920px 输入卡 .st-comp-card（+ 参考槽 / 富文本占位输入框 + / @ 键盘徽章 / 右上展开 / 底部 Agent模式▾ + 创作设置 + 技能 + @ + 模型 + 语音 + 圆形发送↑）
 *       4. 三个弹出浮层：生成类型 / 全部技能 3 列大面板 / 创作设置（画幅 6 格 + 分辨率 + 时长滑块）
 *   - 切换视图：canvas（节点画布）/ explore（探索）/ tools（AI 工具）/ assets（资产和主体）/ tpl（模板独立页）/ chat（真实会话 ChatView）
 */

import type { SessionViewProps } from "@laji/ui/session-view-types";
import type { SendOptions } from "@laji/client-core/shared/messages";
import type { UiMode } from "@laji/client-core/shared/model";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChatView } from "../components/ChatView";
import {
  activePage,
  activeSpec,
  activeTplOf,
  addCanvasNode,
  canvasDocsOf,
  canvasEdgesOf,
  canvasNodesOf,
  clearCanvas,
  loadCanvasDoc,
  openCanvasDocOf,
  removeCanvasDoc,
  renameCanvasDoc,
  carryOn,
  addJob,
  closeJob,
  draftOf,
  jobOf,
  jobsOfPage,
  openJob,
  patchJob,
  durationSecOf,
  genModeOf,
  getSnapshot,
  genCountOf,
  setGenCount,
  openTpl,
  linkCanvasNodes,
  patchCanvasNode,
  ratioOf,
  removeCanvasNode,
  unlinkCanvasNodes,
  resolutionOf,
  setCarry,
  setDraft,
  setDurationSec,
  setGenMode,
  setRatio,
  setResolution,
  setTopView,
  subscribe,
  topViewOf,
  setVideoModel,
  type StudioJob,
  videoModelOf,
  withSettings,
} from "./store";
import { pickStudioUpload, studioGenerate, cancelStudioGenerate } from "../studio-bridge";
import { onDesktopEvent } from "../bridge";
import { studioMediaUrl } from "../../shared/studio-media-path";
import { MediaLightbox, RefThumb } from "./StudioMedia";
import { AssetsView } from "./StudioAssets";
import type { StudioAssetItem, StudioUploadItem } from "../../shared/desktop-messages";
import {
  CanvasView,
  PlainGridView,
  PopSettings,
  PopSkill,
  PopType,
  PopModel,
  TplView,
  VIDEO_MODELS,
} from "./StudioSubViews";

const NO_ATTACH = { attachActiveFile: false, attachSelection: false } as const;

type GenState =
  | { status: "idle" }
  | {
      status: "running";
      jobId: string;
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

function aspectOf(value: string): "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4" | undefined {
  const ok = ["16:9", "9:16", "1:1", "21:9", "4:3", "3:4"] as const;
  return ok.find((v) => v === value);
}

/** 毫秒 → `1:05`。卡片上的计时用这个，比“已用 65 秒”好认。 */
function clockText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * 估一个「大概要等多久」。
 *
 * 基准来自实测：832×480 / 25 帧 / LTX ≈ 27s，按帧数和像素数线性放大，
 * MiniMax 再乘 2。只是为了让进度条有个分母，到 96% 就停住等真实结果。
 */
function estimateMs(secs: number, res: string, model: string): number {
  const pixels = res.toLowerCase().startsWith("1080") ? 2.2 : res.toLowerCase().startsWith("480") ? 0.45 : 1;
  const slow = model.toLowerCase().includes("minimax") ? 2 : 1;
  const frames = Math.max(9, Math.round((Math.max(1, secs) * 24) / 8) * 8 + 1) / 121;
  return Math.max(8_000, Math.round(300_000 * pixels * slow * frames));
}

/** `16:9` → `[16, 9]`。解析不出来就按横向 16:9 兜底，别让幕布塌成 0 高。 */
function ratioParts(value: string): [number, number] {
  const parts = value.split(":");
  const w = Number.parseFloat(parts[0] ?? "");
  const h = Number.parseFloat(parts[1] ?? "");
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? [w, h] : [16, 9];
}

/* ── 对话页底部的输入卡（即梦那条 composer） ─────────────────────── */

/** 卡片上能选的比例：只列 `aspectOf` 认得、真能交给主进程的那几个。 */
const CARD_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
/** 分辨率口径与创作页一致（大写 P），主进程侧再转小写。 */
const CARD_RES = ["480P", "720P", "1080P"] as const;
/** 时长刻度：真实范围由创作页的滑块卡住，这里只给几档常用值。 */
const CARD_SECS = [5, 10, 15, 20, 25, 30] as const;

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
  onRatio: (v: string) => void;
  onRes: (v: string) => void;
  onSecs: (v: number) => void;
}) {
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
          {CARD_RES.map((v) => (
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
  busy: boolean;
  /** 幕布顶上那块「详细信息」开着没：右侧灰圆按钮读它，也直接控它。 */
  detailOpen: boolean;
  onToggleDetail: () => void;
  onSend: (p: { prompt: string; model: string; ratio: string; res: string; secs: number }) => void;
  /** 这张卡自带的参考素材：图片才真发给模型，视频/音频只在这条里预览。 */
  refs: StudioUploadItem[];
  onPickRefs: () => void;
  onRemoveRef: (rel: string) => void;
}) {
  const [prompt, setPrompt] = useState(props.initialPrompt);
  const [model, setModel] = useState(props.initialModel);
  const [ratio, setRatio] = useState(props.initialRatio);
  const [res, setRes] = useState(props.initialRes);
  const [secs, setSecs] = useState(props.initialSecs);
  const [pop, setPop] = useState<"model" | "params" | "skill" | null>(null);
  const [grown, setGrown] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);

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

  return (
    <div className="st-composer">
      {/* 首排：最左参考位，右边是提示词。参考位空着就是虚线 +，有货就排缩略图。 */}
      <div className="st-composer-row">
        {props.refs.length === 0 ? (
          <button
            type="button"
            className="st-composer-ref"
            title="添加参考图或视频"
            aria-label="添加参考图或视频"
            onClick={props.onPickRefs}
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
            onClick={props.onPickRefs}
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
                  r.kind === "image"
                    ? r.name
                    : `本地模型只用图片参考，视频仅预览：${r.name}`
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
          placeholder="说说想要什么画面，改完参数点 ↑ 再生成一条"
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
          {/* 这段工作台只出视频，没有类型可选，就不摆一个点不动的 ⌄ */}
          <span className="st-composer-pill" title="这个工作台直接出视频，走 provider 出片">
            <span className="st-composer-spark" aria-hidden="true">
              {SPARK}
            </span>
            视频生成
          </span>

          <div className="st-composer-slot">
            <ComposerChip
              glyph={SPARK}
              label={model === "" ? "默认模型" : model}
              open={pop === "model"}
              onClick={() => setPop((p) => (p === "model" ? null : "model"))}
            />
            {pop === "model" ? (
              <div className="st-composer-pop" onClick={(e) => e.stopPropagation()}>
                <div className="st-composer-pop-head">视频模型</div>
                {VIDEO_MODELS.map((m) => (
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
                    <small>{m.sub}</small>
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
              <span className="st-composer-seg">{secs}s</span>
              <svg className="st-composer-caret" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4.2 6.6 8 10.2l3.8-3.6" />
              </svg>
            </button>
            {pop === "params" ? (
              <ComposerParamsPop
                ratio={ratio}
                res={res}
                secs={secs}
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
          {/* 灰圆：和幕布顶上那个「详细信息」是同一块，一起开一起关 */}
          <button
            type="button"
            className={`st-send-btn st-composer-detail ${props.detailOpen ? "is-on" : ""}`}
            title={props.detailOpen ? "收起详细信息" : "详细信息"}
            aria-label="详细信息"
            aria-pressed={props.detailOpen}
            onClick={(e) => {
              e.stopPropagation();
              props.onToggleDetail();
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.8 4.6h10.4M2.8 8h10.4M2.8 11.4h6.4" />
            </svg>
          </button>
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
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 12.6V4M4.4 7.6 8 4l3.6 3.6" />
              </svg>
            )}
          </button>
        </div>
      </div>
    </div>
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
  const count = genCountOf(ui);
  const videoModel = videoModelOf(ui);
  const videoModelItem = VIDEO_MODELS.find((m) => m.id === videoModel) ?? VIDEO_MODELS[0];
  const canvasNodes = canvasNodesOf(ui);

  const [openPop, setOpenPop] = useState<"type" | "skill" | "settings" | "model" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [gen, setGen] = useState<GenState>({ status: "idle" });
  /** 幕布顶上「详细信息」展开没展开：只影响这一屏，不进 store。 */
  const [showDetail, setShowDetail] = useState(false);
  /** 本轮产物 = 这一页的生成记录：存在 store 里，刷新和重启都不会丢。 */
  const made = jobsOfPage(spec.id, page.id, ui).filter(
    (j): j is StudioJob & { relPath: string } => j.status === "done" && j.relPath !== undefined,
  );
  /** 主进程每秒推的进度心跳：卡片靠它显阶段和已用时长。带上 jobId，别的单的尾巴改不乱这一单。 */
  const [beat, setBeat] = useState<{ jobId: string; stage: string; elapsedMs: number } | null>(null);
  /** 打开的是哪一条对话：侧栏点进来、或者刚点生成。 */
  const openedJob = jobOf(ui.openJobId ?? "", ui);
  /** 记录自己说在跑。光凭它不算活着，还得有这一单的心跳（见 jobAlive）。 */
  const jobRunning = openedJob?.status === "running";

  const draft = draftOf(spec.id, page.id, ui);
  const carry = carryOn(spec.id, page.id, ui);
  const filled = draft.trim().length > 0;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /** 上一单的提示词：「再生成一版」不用用户重新打一遍。 */
  const lastPrompt = useRef("");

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
      if (ev.type !== "studio:progress") return;
      setBeat({ jobId: ev.jobId, stage: ev.stage, elapsedMs: ev.elapsedMs });
    });
  }, []);

  // 换了对话就把上一单的本地状态作废：残留的 gen 和别单的心跳会把新对话误判成「还在跑」。
  useEffect(() => {
    setGen((g) => (g.status === "running" && g.jobId !== ui.openJobId ? { status: "idle" } : g));
    setBeat((b) => (b !== null && b.jobId !== ui.openJobId ? null : b));
    setShowDetail(false);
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
      void runDirectGenerate(prompt);
      return;
    }
    sendWithSettings(prompt, props.chat.mode, props.chat.modelId, NO_ATTACH);
    setDraft(spec.id, page.id, "");
    setTopView("chat");
  };

  /** 舞台级参考素材：和画布节点一样落进工作区 `素材/`，生成时当参考图带上。 */
  const [stageRefs, setStageRefs] = useState<StudioUploadItem[]>([]);
  /** 正在放大看的舞台素材。 */
  const [zoomRef, setZoomRef] = useState<string | null>(null);

  const pickStageRefs = async () => {
    const res = await pickStudioUpload("all");
    if (res.items.length === 0) return;
    setStageRefs((prev) => {
      const seen = new Set(prev.map((x) => x.rel));
      return [...prev, ...res.items.filter((x) => !seen.has(x.rel))];
    });
  };

  /** 输入卡自己带的参考：只在这条对话里用，选中就贴在卡里。 */
  const [composerRefs, setComposerRefs] = useState<StudioUploadItem[]>([]);

  const pickComposerRefs = async () => {
    const res = await pickStudioUpload("all");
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
   * 出片：参数默认取创作页的设定，传了 `over` 就用传进来的
   * （对话页的输入卡改了模型/画幅/分辨率/时长，改的是那一单，不是把创作页设定偷走）。
   */
  const runDirectGenerate = async (
    prompt: string,
    over?: { model?: string; ratio?: string; res?: string; secs?: number },
  ) => {
    if (gen.status === "running") return;
    const useModel = over?.model ?? videoModel;
    const useRatio = over?.ratio ?? ratio;
    const useRes = over?.res ?? resolution;
    const useSecs = over?.secs ?? durationSec;
    lastPrompt.current = prompt;
    const jobId = `stage-${Date.now().toString(36)}`;
    const imageRefs = [
      ...new Set(
        [...stageRefs, ...composerRefs].filter((r) => r.kind === "image").map((r) => r.rel),
      ),
    ];
    setBeat({ jobId, stage: "排队", elapsedMs: 0 });
    setGen({
      status: "running",
      jobId,
      model: useModel,
      ratio: useRatio,
      secs: useSecs,
      res: useRes,
      refs: imageRefs.length,
      startedAt: Date.now(),
    });
    // 先落一条记录再开跑：侧栏马上就有一条对话，中途关窗口也是「中断」而不是凭空消失。
    addJob({
      id: jobId,
      specId: spec.id,
      pageId: page.id,
      prompt,
      model: useModel,
      ratio: useRatio,
      res: useRes,
      secs: useSecs,
      createdAt: Date.now(),
      status: "running",
    });
    // 点生成就进这一条对话：用户在对话里看它建视频，而不是还停在输入页。
    openJob(jobId);
    const out = await studioGenerate({
      prompt,
      model: useModel,
      duration: useSecs,
      aspectRatio: aspectOf(useRatio),
      resolution: useRes.toLowerCase().startsWith("1080")
        ? "1080p"
        : useRes.toLowerCase().startsWith("480")
          ? "480p"
          : "720p",
      jobId,
      ...(imageRefs.length > 0 ? { refs: imageRefs, refMode: "全能参考" } : {}),
    });
    setBeat(null);
    if (out.canceled === true) {
      setGen({ status: "failed", canceled: true, error: "已停止" });
      patchJob(jobId, {
        status: "canceled",
        error: "已停止",
        ...(out.elapsedMs === undefined ? {} : { elapsedMs: out.elapsedMs }),
      });
      return;
    }
    if (!out.ok || out.relPath === undefined) {
      const error = out.error ?? "生成失败，已可转交 Agent 会话处理";
      setGen({ status: "failed", error });
      patchJob(jobId, {
        status: "failed",
        error,
        ...(out.elapsedMs === undefined ? {} : { elapsedMs: out.elapsedMs }),
      });
      return;
    }
    const relPath = out.relPath;
    const bytes = out.bytes;
    setGen({
      status: "done",
      relPath,
      ...(bytes === undefined ? {} : { bytes }),
      ...(out.elapsedMs === undefined ? {} : { elapsedMs: out.elapsedMs }),
    });
    patchJob(jobId, {
      status: "done",
      relPath,
      ...(bytes === undefined ? {} : { bytes }),
      ...(out.elapsedMs === undefined ? {} : { elapsedMs: out.elapsedMs }),
    });
    setDraft(spec.id, page.id, "");
  };

  /** 卡片上的「停止」：只是断请求，已经落盘的产物不动。 */
  const stopGenerate = async (jobId: string) => {
    await cancelStudioGenerate(jobId);
    // 本组件没有这一单的 gen（记录在跑）时没人帮我们改记录，自己落一个实话。
    if (gen.status !== "running" || gen.jobId !== jobId) patchJob(jobId, { status: "canceled", error: "已停止" });
  };

  /** 进度条的宽度：按预估时长线性走，封顶 96% 等真实结果。 */
  const runPercent =
    gen.status === "running"
      ? Math.min(96, Math.round(((Date.now() - gen.startedAt) / estimateMs(gen.secs, gen.res, gen.model)) * 100))
      : 0;

  const sendTextToChat = (text: string) => {
    sendWithSettings(text, props.chat.mode, props.chat.modelId, NO_ATTACH);
    setTopView("chat");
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
    patchCanvasNode(id, { status: "running", error: undefined });
    const out = await studioGenerate({
      prompt,
      model: p?.model ?? "Seedance 2.0",
      duration: p?.dur ?? durationSec,
      aspectRatio: aspectOf(p?.ratio ?? ratio),
      resolution: (p?.res ?? resolution).toLowerCase().startsWith("1080")
        ? "1080p"
        : (p?.res ?? resolution).toLowerCase().startsWith("480")
          ? "480p"
          : "720p",
      ...(p !== undefined && p.refPaths.length > 0 ? { refs: p.refPaths, refMode: p.ref } : {}),
    });
    if (!out.ok || out.relPath === undefined) {
      patchCanvasNode(id, { status: "failed", error: out.error ?? "生成失败" });
      return;
    }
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

  const heroTitle =
    spec.id === "design-studio"
      ? "你好，今天想要设计什么视觉？"
      : spec.id === "writing-studio"
        ? "你好，今天想要创作什么内容？"
        : "你好，今天想要创作什么？";

  /** 本页刚点的那一单：gen 对得上才算「我在跑」。 */
  const localRun =
    openedJob !== undefined && gen.status === "running" && gen.jobId === openedJob.id ? gen : undefined;
  /** 心跳说的正是这一单才作数。 */
  const liveBeat = beat !== null && beat.jobId === openedJob?.id ? beat : null;
  /**
   * 这条对话还在跑吗。要么本页的 gen 对得上，要么记录说 running 且这一单还有心跳。
   * 只凭记录说 running 不算数：应用重启后记录会一直挂着 running，卡片就永远停在「排队」。
   * createdAt 更不能当证据 —— 它就是「已等 0:00」的来源。
   */
  const jobAlive = localRun !== undefined || (jobRunning && liveBeat !== null);
  /** 记录说 running 却没有任何活着的证据 = 已失联。 */
  const lostJob = openedJob !== undefined && jobRunning && !jobAlive;
  const runStartAt = localRun?.startedAt ?? openedJob?.createdAt ?? 0;
  // 记录说在跑却已失联：把状态落成「中断」，别让侧栏一直挂着一条假 running。
  // 留 2s 宽限：刚点生成时心跳可能还在路上，别把真在跑的单误标成中断。
  useEffect(() => {
    if (!lostJob || openedJob === undefined) return;
    const id = openedJob.id;
    const t = setTimeout(() => patchJob(id, { status: "interrupted" }), 2000);
    return () => clearTimeout(t);
  }, [lostJob, openedJob?.id]);
  const runSecs = localRun?.secs ?? openedJob?.secs ?? 5;
  const runRes = localRun?.res ?? openedJob?.res ?? "";
  const runModel = localRun?.model ?? openedJob?.model ?? "";
  /** 计时以本地时钟为准：心跳没到、或主进程压根没推，秒数也不能卡在 0:00。 */
  const liveElapsed = jobAlive ? Math.max(liveBeat?.elapsedMs ?? 0, Date.now() - runStartAt) : 0;
  /** 阶段：心跳报过真实阶段就用它，没报过就按「刚开始 = 排队」说，绝不编百分比。 */
  const liveStage =
    liveBeat !== null && liveBeat.elapsedMs > 0 ? liveBeat.stage : liveElapsed < 1500 ? "排队" : "渲染中";
  /** 进度条：按预估时长线性走，96% 封顶等真实结果（接口不吐步数）。 */
  const livePct = jobAlive
    ? Math.min(96, Math.round((liveElapsed / Math.max(1, estimateMs(runSecs, runRes, runModel))) * 100))
    : 0;
  const runEtaSec = Math.round(estimateMs(runSecs, runRes, runModel) / 1000);
  /** 幕布画幅：记录里的比例，解析不出来按 16:9。 */
  const [arW, arH] = ratioParts(openedJob?.ratio ?? "16:9");
  const runRefs = localRun?.refs ?? 0;
  /** 这一屏现在该显什么：还在跑 / 有成品 / 没成品。失联的 running 归到「没成品」。 */
  const doneRelPath = openedJob !== undefined && openedJob.status === "done" ? openedJob.relPath : undefined;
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
  const failBrief =
    failText.length > 80 ? `${failText.slice(0, 80).trimEnd()}…` : failText;
  /** 状态行：排队只报已等多久，渲染中才带上预估；百分比同理，96% 封顶等真结果。 */
  const stageText = liveStage.endsWith("中") ? liveStage : `${liveStage}中`;
  const statusLine =
    curtainState === "running"
      ? `${stageText} · 已等 ${Math.round(liveElapsed / 1000)}s${liveStage === "排队" ? "" : ` · 预计约 ${runEtaSec}s`}`
      : curtainState === "done"
        ? `完成${openedJob?.elapsedMs === undefined ? "" : ` · 用时 ${Math.round(openedJob.elapsedMs / 1000)}s`}`
        : `失败 · ${failBrief}`;
  /** 对话里的「再生成一版」：提示词填回创作页，直接回输入台。 */
  const replay = (prompt: string) => {
    setDraft(spec.id, page.id, prompt);
    closeJob();
  };

  return (
    <div className={`st-stage-wrap ${topView === "chat" ? "is-chat" : ""}`}>
      {topView === "chat" ? (
        openedJob !== undefined ? (
          <section className="st-view is-chat-view" data-job-chat={openedJob.id}>
            <div className="st-chat-view">
              <div className="st-chat-head">
                <button type="button" className="st-back-btn" onClick={() => closeJob()}>
                  ‹ 回创作台
                </button>
              </div>
              <div className="st-chat-body">
                <div className="st-curtain">
                  {/* 1) 顶部一行 meta：提示词 + 竖线分隔的参数 + 详细信息 */}
                  <div className="st-curtain-meta">
                    <span className="st-curtain-prompt" title={openedJob.prompt}>
                      {openedJob.prompt || "（没有写提示词）"}
                    </span>
                    <span className="st-curtain-params">
                      {[openedJob.model, `${openedJob.secs}s`, openedJob.ratio, openedJob.res]
                        .filter((x) => x !== "")
                        .map((x) => (
                          <span key={x}>{x}</span>
                        ))}
                    </span>
                    <button
                      type="button"
                      className="st-curtain-more"
                      aria-expanded={showDetail}
                      onClick={() => setShowDetail((v) => !v)}
                    >
                      详细信息 ⓘ
                    </button>
                  </div>
                  {showDetail ? (
                    <dl className="st-curtain-detail">
                      <dt>任务号</dt>
                      <dd>
                        <b>{openedJob.id}</b>
                      </dd>
                      <dt>提交时间</dt>
                      <dd>
                        <b>{new Date(openedJob.createdAt).toLocaleString("zh-CN", { hour12: false })}</b>
                      </dd>
                      <dt>参考图</dt>
                      <dd>
                        <b>{runRefs > 0 ? `${runRefs} 张` : "无"}</b>
                      </dd>
                      <dt>提示词全文</dt>
                      <dd>
                        <b>{openedJob.prompt || "（没有写）"}</b>
                      </dd>
                      <dt>进度说明</dt>
                      <dd>
                        <b>接口不返回真实步数，百分比按预估时长推进，96% 封顶等真结果。</b>
                      </dd>
                    </dl>
                  ) : null}

                  {/* 2/3/6/7) 幕布：按画幅占位，最高 60vh，纯 CSS 渐变光斑 */}
                  <div
                    className="st-curtain-canvas"
                    data-state={curtainState}
                    style={{
                      width: `min(100%, calc(60vh * ${arW / arH}))`,
                      aspectRatio: `${arW} / ${arH}`,
                    }}
                  >
                    <div className="st-curtain-glow" aria-hidden="true" />
                    {curtainState === "running" ? <span className="st-curtain-pct">{livePct}%</span> : null}
                    {curtainState === "done" && doneRelPath !== undefined ? (
                      <video className="st-curtain-video" src={studioMediaUrl(doneRelPath)} controls playsInline />
                    ) : null}
                    {curtainState === "failed" ? (
                      <div className="st-curtain-mask">
                        <p title={failText}>{failText}</p>
                        <button type="button" className="st-chip" onClick={() => replay(openedJob.prompt)}>
                          再生成一版
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {/* 4/5/6) 状态行：真实阶段在左，低调文字按钮在右 */}
                  <div className="st-curtain-foot" data-state={curtainState}>
                    <span className="st-curtain-status" title={curtainState === "failed" ? failText : undefined}>
                      {statusLine}
                    </span>
                    <div className="st-curtain-actions">
                      {curtainState === "running" ? (
                        <button
                          type="button"
                          className="st-curtain-link"
                          onClick={() => void stopGenerate(openedJob.id)}
                        >
                          停止
                        </button>
                      ) : curtainState === "done" && doneRelPath !== undefined ? (
                        <>
                          <button type="button" className="st-curtain-link" onClick={() => setZoomRef(doneRelPath)}>
                            看大图
                          </button>
                          <button type="button" className="st-curtain-link" onClick={() => replay(openedJob.prompt)}>
                            再生成一版
                          </button>
                        </>
                      ) : (
                        <button type="button" className="st-curtain-link" onClick={() => replay(openedJob.prompt)}>
                          再生成一版
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 8) 最底下这张卡：改提示词与参数再生成一条（成品下面也能继续改） */}
                  <ComposerCard
                    key={openedJob.id}
                    initialPrompt={openedJob.prompt}
                    initialModel={openedJob.model === "" ? videoModel : openedJob.model}
                    initialRatio={aspectOf(openedJob.ratio) ?? ratio}
                    initialRes={openedJob.res === "" ? resolution : openedJob.res}
                    initialSecs={openedJob.secs > 0 ? openedJob.secs : durationSec}
                    busy={curtainState === "running"}
                    detailOpen={showDetail}
                    onToggleDetail={() => setShowDetail((v) => !v)}
                    onSend={(p) => void runDirectGenerate(p.prompt, p)}
                    refs={composerRefs}
                    onPickRefs={() => void pickComposerRefs()}
                    onRemoveRef={removeComposerRef}
                  />
                </div>
              </div>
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
              <ChatView {...props} onSend={sendWithSettings} />
            </div>
          </div>
        </section>
        )
      ) : topView === "canvas" ? (
        <section className="st-view">
          <CanvasView
            onBackToCreate={() => setTopView("create")}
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
      ) : topView === "explore" || topView === "tools" ? (
        <section className="st-view">
          <PlainGridView kind={topView} onUsePrompt={(text) => applyPromptToStage(text)} />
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
          />
        </section>
      ) : topView === "tpl" ? (
        <section className="st-view">
          <TplView
            tplKey={activeTpl}
            ratio={ratio}
            durationSec={durationSec}
            onBack={() => setTopView("create")}
            onSendShot={(prompt) => sendTextToChat(prompt)}
          />
        </section>
      ) : (
        <section className="st-view is-create-view" data-view="create">
          <div className="st-stage">
            <h1 className="st-hero-title">{heroTitle}</h1>

            <nav className="st-seg-top" aria-label="生成与画布切换">
              <button type="button" className="is-on">
                生成
              </button>
              <button type="button" onClick={() => setTopView("canvas")}>
                画布
              </button>
            </nav>

            <div className={`st-comp-card ${expanded ? "is-expanded" : ""}`}>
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

                <div className={`st-comp-input ${filled ? "is-filled" : ""}`}>
                  <textarea
                    ref={textareaRef}
                    rows={expanded ? 5 : 2}
                    value={draft}
                    aria-label="创作描述"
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
                  <div className="st-ph" aria-hidden="true">
                    输入想法、剧本或上传参考，支持 <kbd>/</kbd> 使用技能，<kbd>@</kbd> 添加主体，和 Agent 一起创作
                  </div>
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
              {stageRefs.length > 0 ? (
                <div className="st-ref-list">
                  {stageRefs.map((r) => (
                    <span key={r.rel} className="st-ref-item" title={r.rel}>
                      <button type="button" className="st-thumb-open" title="点击预览" onClick={() => setZoomRef(r.rel)}>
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
              <div className="st-comp-tools">
                <button
                  type="button"
                  className="st-tool-pill is-accent"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenPop((p) => (p === "type" ? null : "type"));
                  }}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <circle cx="8" cy="8" r="2" />
                    <path d="M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2M4.1 4.1l1.4 1.4M10.5 10.5l1.4 1.4M11.9 4.1l-1.4 1.4M5.5 10.5l-1.4 1.4" strokeLinecap="round" />
                  </svg>
                  {genMode}
                  <svg className="st-caret-svg" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path d="M3 4.5l3 3 3-3" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>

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
                  {videoModelItem.label}
                </button>

                <span className="st-tool-pill is-plain" title="全能参考：图 / 视频 / 音频混合作为参考">
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <rect x="2.4" y="2.4" width="4.2" height="4.2" rx="1.1" />
                    <rect x="9.4" y="2.4" width="4.2" height="4.2" rx="1.1" />
                    <rect x="2.4" y="9.4" width="4.2" height="4.2" rx="1.1" />
                    <path d="M11.5 9.2v5M9 11.7h5" strokeLinecap="round" />
                  </svg>
                  全能参考
                </span>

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
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M3 13l6.5-6.5M11 2.5l.6 1.9 1.9.6-1.9.6-.6 1.9-.6-1.9-1.9-.6 1.9-.6ZM5 2l.4 1.2L6.6 3.6 5.4 4 5 5.2 4.6 4 3.4 3.6 4.6 3.2Z" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  技能
                </button>

                <button
                  type="button"
                  className="st-tool-pill"
                  title="插入 @主体"
                  onClick={() => applyPromptToStage(`${draft}@主角·阿岚 `)}
                >
                  @
                </button>

                <button
                  type="button"
                  className="st-tool-pill st-tool-push"
                  title="语音输入"
                  onClick={() => textareaRef.current?.focus()}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <rect x="5.8" y="2.2" width="4.4" height="7.6" rx="2.2" />
                    <path d="M3.5 7.8a4.5 4.5 0 0 0 9 0M8 12.3v2" strokeLinecap="round" />
                  </svg>
                </button>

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

              {openPop === "type" && (
                <PopType
                  current={genMode}
                  onSelect={(m) => {
                    setGenMode(m);
                    setOpenPop(null);
                  }}
                />
              )}
              {openPop === "skill" && (
                <PopSkill
                  onPickTpl={(tplKey) => {
                    setOpenPop(null);
                    openTpl(tplKey);
                  }}
                />
              )}
              {openPop === "model" && (
                <PopModel
                  current={videoModel}
                  onSelect={(id) => {
                    setVideoModel(id);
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
                  onRatio={setRatio}
                  onResolution={setResolution}
                  onDuration={setDurationSec}
                  onCount={setGenCount}
                />
              )}
            </div>

            {gen.status !== "idle" && (
              <div className={`st-job st-job--${gen.status}`}>
                <div className="st-job-body">
                  <span className={`st-job-dot ${gen.status === "running" ? "is-on" : ""}`} aria-hidden="true" />
                  <div className="st-job-main">
                    <div className="st-job-line">
                      <b>
                        {gen.status === "running"
                          ? `${(beat !== null && beat.jobId === gen.jobId ? beat.stage : undefined) ?? "渲染中"} · 已等 ${clockText(Date.now() - gen.startedAt)}`
                          : gen.status === "done"
                            ? "生成完成"
                            : gen.canceled
                              ? "已停止"
                              : "生成失败"}
                      </b>
                      <span className="st-job-tags">
                        {gen.status === "running"
                          ? `${videoModelItem.label} · ${gen.ratio} · ${gen.secs}s · ${gen.res}${gen.refs > 0 ? ` · ${gen.refs} 张参考` : ""}`
                          : gen.status === "done"
                            ? `${Math.round((gen.elapsedMs ?? 0) / 1000)}s · ${Math.max(1, Math.round((gen.bytes ?? 0) / 1024))}KB`
                            : gen.error}
                      </span>
                    </div>
                    {gen.status === "running" ? (
                      <>
                        <div className="st-job-bar">
                          <i style={{ width: `${runPercent}%` }} />
                        </div>
                        <div className="st-job-hint">
                          预计 {clockText(estimateMs(gen.secs, gen.res, gen.model))} 左右。本地模型独占显存，这期间再点生成会排队。
                        </div>
                      </>
                    ) : null}
                  </div>
                  {gen.status === "running" ? (
                    <button type="button" className="st-job-act" onClick={() => void stopGenerate(gen.jobId)}>
                      停止
                    </button>
                  ) : null}
                  {gen.status === "done" ? (
                    <>
                      <button type="button" className="st-job-act" onClick={() => setZoomRef(gen.relPath)}>
                        看大图
                      </button>
                      <button
                        type="button"
                        className="st-job-act"
                        onClick={() => {
                          void runDirectGenerate(lastPrompt.current);
                        }}
                      >
                        再生成一版
                      </button>
                    </>
                  ) : null}
                  {gen.status === "failed" && gen.canceled !== true ? (
                    <button type="button" className="st-job-act" onClick={() => sendTextToChat(draft || "继续生成刚才的视频方案")}>
                      转交 Agent 会话
                    </button>
                  ) : null}
                </div>
                {gen.status === "done" ? (
                  <video className="st-job-video" src={studioMediaUrl(gen.relPath)} controls autoPlay loop playsInline />
                ) : null}
              </div>
            )}

          </div>
        </section>
      )}
      {/* 预览浮层挂在组件树里、portal 到 body，不受舞台滚动影响。 */}
      {zoomRef !== null ? <MediaLightbox rel={zoomRef} onClose={() => setZoomRef(null)} /> : null}
    </div>
  );
}
