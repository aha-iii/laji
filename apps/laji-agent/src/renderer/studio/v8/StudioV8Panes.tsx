/**
 * 工作台六屏里的五屏（设定 / 资产 / 剧本 / 生成 / 后期）。
 *
 * DOM 与类名照原型 index.html 3058–3538 行；数据一律取真实值：
 * 没有的资产、额度、评分不编，改成可见的空态，免得界面在骗人。
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { mergeBoard } from "./packApply";
import type { DramaShot, DramaShotState } from "../StudioSubViews";
import { VIDEO_MODELS, modelLabel } from "../studio-models";
import { shotRunPct } from "../StudioSubViews";
import { buildOutline, castSheetOf, checkScript, optimizeScript, scriptBody, splitScript, scriptEpisodes, type ShotSeed } from "./scriptOps";
import { saveCastSheet } from "./castSheetStore";
import { V8SplitPreview } from "./StudioV8SplitPreview";
import { V8ConfirmModal } from "./StudioV8Modals";
import { studioQueueSnapshot, setStudioQueuePaused, cancelStudioGenerate, pickStudioUpload, studioConcat, studioTts, importProjectPack, importStudioFiles, studioChatText } from "../../studio-bridge";
import { usePasteIn } from "./usePasteIn";
import { studioMediaUrl } from "../../../shared/studio-media-path";
import { shotSec } from "../format";
import { plainDesc } from "./plainText";
import { getSnapshot, qualityOf, setQuality, subscribe, type GenerateQuality } from "../store";

/** 资产页的三个页签。服装与声线并进了角色卡，不再单开一页。 */
export type AssetTab = "role" | "scene" | "prop";

/**
 * 角色的换装造型。
 *
 * `eps` 是适用集，写成"1–4"这种人看的区间；空串表示整部通用。
 * 生成时按当前集挑一套，脸不换只换衣服——所以造型必须是同一个人的图，
 * 而不是另一个人。
 */
export type AssetLook = { id: string; rel: string; name: string; eps: string };

/** 一条声线：`rel` 是声样（音频）路径，`secs` 是长度，0 表示还没测出来。 */
export type AssetVoice = { rel: string; name: string; secs: number };

/**
 * 一张资产卡。
 *
 * `rel` 是工作区相对路径（已落盘），没图就是空串；存路径不存 data URL，
 * 否则 localStorage 一下就塞满。
 *
 * `desc` 是人设/设定短述：剧本正文里写的是情节，不是每个人物的固定描述；
 * 资产卡这一份是要拿去拼出片 prompt 的，跟着人物走、每集共用。
 */
export type AssetCard = {
  id: string;
  name: string;
  rel: string;
  desc: string;
  /** 只有角色卡用：多套造型，`rel` 为空的是刚建还没放图的 */
  looks?: AssetLook[];
  /** 只有角色卡用：一条声线，没有就是 undefined */
  voice?: AssetVoice;
  /** 只有场景卡用：这一场的光与调色。同场每镜共用，镜头级写了就以镜头为准。 */
  light?: string;
  /** 只有场景卡用：这一场的环境音。同一场戏环境音一变，观众会以为换了地方。 */
  ambience?: string;
};

/** 三个页签各自的卡；提到工作台层，切步骤或刷新都不丢。 */
export type AssetBoard = Record<AssetTab, AssetCard[]>;

export const EMPTY_ASSET_BOARD: AssetBoard = { role: [], scene: [], prop: [] };

/** 镜头状态 → 中文字。 */
const STATE_TEXT: Record<DramaShotState, string> = {
  done: "已完成",
  ready: "待定版",
  run: "生成中",
  wait: "待生成",
  fail: "失败",
};

type Common = {
  genre: string;
  styleName: string;
  ratio: string;
  resolution: string;
  model: string;
  fps: number;
  shots: readonly DramaShot[];
  /** 每集一份镜头表：生成屏一条手风琴铺开全剧，勾选可跨集 */
  episodeShots: readonly { pageId: string; name: string; shots: readonly DramaShot[] }[];
  scriptText: string;
  onScriptChange: (text: string) => void;
  onGenerate: (prompt: string, shotId?: string, refs?: readonly string[]) => void;
  onSplitShots: (text: string, picked?: readonly ShotSeed[]) => number;
  onShotAdd: (seed?: { brief?: string; line?: string; size?: string; dur?: number }) => void;
  onShotUpdate: (
    id: string,
    patch: { brief?: string; line?: string; size?: string; angle?: string; move?: string; dur?: number },
  ) => void;
  onBatchGenerate: (
    items: readonly { id: string; prompt: string; refs?: readonly string[]; pageId?: string }[],
    opts?: { keyframes?: boolean },
  ) => void;
  onBatchStop: () => void;
  onExportScript: (text: string) => void;
  onModelChange?: (model: string) => void;
  onResolutionChange?: (resolution: string) => void;
  /** 动作完成后的反馈：每个按钮都要有回应 */
  say: (msg: string) => void;
  onGoStep: (step: "setup" | "script" | "assets" | "shots" | "gen" | "post") => void;
  /** 当前集名：脚本/成片里的「第 N 集」都写它，切了集跟着变 */
  episodeName: string;
  episodes: readonly { id: string; name: string; shots: number; done: number }[];
  episodePageId: string;
  onPickEpisode: (pageId: string) => void;
  onAddEpisode: () => void;
  /** 导入剧本：切出几集就落几集，不塞进当前这一集 */
  onImportEpisodes?: (bodies: readonly string[]) => void;
  /** 项目 id：人物表按项目存，导入时抄一份 */
  projectId: string;
  /** 删一集：只剩一集时不给删（外层已用 canRemoveEpisode 把住） */
  onRemoveEpisode: (pageId: string) => void;
  canRemoveEpisode: boolean;
  /** 打开顶部 spec 弹层（题材 / 风格 / 画布）：设定屏的「更换」走同一条入口 */
  onOpenSpec?: (kind: "genre" | "style" | "canvas") => void;
  /** 角色 / 场景 / 道具 / 服装的卡：工作台持有，不放在面板 state 里 */
  assets: AssetBoard;
  onAssets: (updater: (prev: AssetBoard) => AssetBoard) => void;
  /** 全片全局提示词：一句话基调，拼在风格/题材/角色之后 */
  gPrompt: string;
  /** 全片禁忌：额外要避免的，拼在每条提示的末尾；字幕/水印/背景音乐不靠它。 */
  gNegative: string;
  onGlobal: (patch: { prompt?: string; negative?: string }) => void;
};

function scriptStats(text: string | undefined) {
  /* 正文没传进来也不能把整屏掀了：剧本接口有任何一天漏传，先当空稿用。 */
  const body = text ?? "";
  const compact = body.replace(/\s+/g, "");
  const lines = body
    .split(/\n+/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const dialog = lines.filter((l) => l.includes("：") || l.includes(":")).length;
  const scenes = (body.match(/场\s*\d+/g) ?? []).length;
  const longest = lines.reduce((max, l) => Math.max(max, l.length), 0);
  return { words: compact.length, lines: lines.length, dialog, scenes, longest };
}

export function formatSec(sec: number): string {
  if (sec <= 0) return "0s";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m === 0 ? `${s}s` : `${m}:${String(s).padStart(2, "0")}`;
}

function download(name: string, body: string): void {
  const blob = new Blob([body], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function srtTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.round((sec - Math.floor(sec)) * 1000);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

/** 按镜头时长累加出字幕表：真产物，能直接挂进剪辑软件。 */
function toSrt(shots: readonly DramaShot[]): string {
  const blocks: string[] = [];
  let t = 0;
  for (const s of shots) {
    const d = shotSec(s.dur);
    if (s.line !== "" && s.line.trim() !== "") {
      blocks.push(`${blocks.length + 1}\n${srtTime(t)} --> ${srtTime(t + d)}\n${s.line}\n`);
    }
    t += d;
  }
  return blocks.join("\n");
}

export function SetupPane(p: Common) {
  const openSpec = (kind: "genre" | "style" | "canvas", label: string) => {
    if (p.onOpenSpec === undefined) {
      p.say(`${label}这一版还不能在这里换`);
      return;
    }
    p.onOpenSpec(kind);
  };

  /** 角色卡合并成一段文本。人物定述归 03 资产屏维护，这里只读不写。 */
  const roleLine = (r: AssetCard) => (r.desc.trim() === "" ? r.name : `${r.name}：${plainDesc(r.desc)}`);
  const [proMode, setProMode] = useState(false);

  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const negativeRef = useRef<HTMLTextAreaElement | null>(null);

  /** 两个文本框随内容长高；同一行取较高的一条，否则并排会一高一矮。 */
  useEffect(() => {
    const els = [promptRef.current, negativeRef.current].filter(
      (el): el is HTMLTextAreaElement => el !== null,
    );
    if (els.length === 0) return;
    let lastW = -1;
    const fit = () => {
      const first = els[0];
      if (first === undefined) return;
      /* 只有宽度变了才重算：设高度也会触发 ResizeObserver，不拦会自己转圈。 */
      if (first.clientWidth === lastW) return;
      lastW = first.clientWidth;
      let tall = 0;
      for (const el of els) {
        el.style.height = "auto";
        /* 下限读 CSS 的 min-height，两边只在样式里定一次；内容再短也不会缩成一条。 */
        const floor = Number.parseFloat(getComputedStyle(el).minHeight) || 0;
        tall = Math.max(tall, el.scrollHeight, floor);
      }
      for (const el of els) el.style.height = `${tall}px`;
    };
    fit();
    const ro = new ResizeObserver(fit);
    for (const el of els) ro.observe(el);
    return () => ro.disconnect();
  }, [p.gPrompt, p.gNegative, proMode]);

  /** 模型下拉：就地展开一层，不再跳去「生成」屏。 */
  const [modelOpen, setModelOpen] = useState(false);
  /* 出片档位是全局偏好（不是这一集的事）：阅读一样从 store 取，改一处、下次生成就跟着变。 */
  const ui = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const quality = qualityOf(ui);
  const [qualityOpen, setQualityOpen] = useState(false);

  /** 首镜实际会拿到的提示词：跟生成链路同一份拼法，不另存一份。 */
  const head = [p.styleName, p.genre, ...p.assets.role.map(roleLine), p.gPrompt.replace(/\s+/g, " ")]
    .map((x) => x.trim())
    .filter((x) => x !== "")
    .join("，");

  /** 一行参数：点一下原地展开，不把人带去别的屏。 */
  const specRow = (label: string, value: string, onClick: () => void, open = false) => (
    <button
      type="button"
      className={`v8-set-row${open ? " is-open" : ""}`}
      onClick={onClick}
      title={`点开换${label}`}
      aria-expanded={open}
    >
      <span className="v8-set-row-k">{label}</span>
      <b>{value}</b>
      <i className="v8-set-arrow" aria-hidden="true">
        {open ? "˅" : "›"}
      </i>
    </button>
  );

  /** 把全片设定导成一份文本，方便贴去别处对齐风格。 */
  const exportSpec = () => {
    download(
      "全片设定.txt",
      [
        `[全片设定] ${head === "" ? "（还没设）" : head}`,
        `[全局提示词] ${p.gPrompt.trim() === "" ? "（空）" : p.gPrompt.trim()}`,
        `[全片禁忌] ${p.gNegative.trim() === "" ? "（空）" : p.gNegative.trim()}`,
        `[画布] ${p.ratio} · ${p.resolution} · ${p.fps}fps`,
        `[集数] ${p.episodes.length} 集`,
        `[模型] ${modelLabel(p.model)}`,
      ].join("\n"),
    );
    p.say("全片设定已导出");
  };

  return (
    <div className="v8-st-pane is-on" data-pane="setup">
      <div className="v8-set">
        <section className="v8-set-main">
          <div className="v8-set-card">
            <header className="v8-set-h">
              <b>全片设定</b>
              <div className="v8-set-tabs">
                <button
                  type="button"
                  className={proMode ? "v8-set-tab" : "v8-set-tab is-on"}
                  onClick={() => setProMode(false)}
                >
                  新手模式
                </button>
                <button
                  type="button"
                  className={proMode ? "v8-set-tab is-on" : "v8-set-tab"}
                  onClick={() => setProMode(true)}
                >
                  高级模式
                </button>
              </div>
            </header>
            <div className="v8-set-body">
              <div className="v8-set-two">
                <div className="v8-set-stack">
                  <div className="v8-set-field">
                    <div className="v8-set-field-t">
                      <label>风格</label>
                    </div>
                    <div className="v8-set-tags">
                      <button
                        type="button"
                        className="v8-set-tag is-on"
                        onClick={() => openSpec("style", "风格")}
                      >
                        {p.styleName === "" ? "风格未选" : p.styleName}
                      </button>
                      <button
                        type="button"
                        className="v8-set-tag is-add"
                        title="换风格"
                        onClick={() => openSpec("style", "风格")}
                      >
                        ＋
                      </button>
                    </div>
                  </div>
                  <div className="v8-set-field">
                    <div className="v8-set-field-t">
                      <label>题材</label>
                    </div>
                    <div className="v8-set-tags">
                      <button
                        type="button"
                        className="v8-set-tag is-on"
                        onClick={() => openSpec("genre", "题材")}
                      >
                        {p.genre === "" ? "题材未选" : p.genre}
                      </button>
                      <button
                        type="button"
                        className="v8-set-tag is-add"
                        title="选题材"
                        onClick={() => openSpec("genre", "题材")}
                      >
                        ＋
                      </button>
                    </div>
                  </div>
                </div>
                <div className="v8-set-field">
                  <div className="v8-set-field-t">
                    <label>画布与规格</label>
                  </div>
                  <button type="button" className="v8-set-box" onClick={() => openSpec("canvas", "画布")}>
                    <span className="v8-set-spec">
                      <b>{p.ratio}</b>
                      <i>画幅</i>
                    </span>
                    <span className="v8-set-spec">
                      <b>{p.resolution}</b>
                      <i>分辨率</i>
                    </span>
                    <span className="v8-set-spec">
                      <b>{p.fps}</b>
                      <i>帧率</i>
                    </span>
                  </button>
                </div>
              </div>

              <div className="v8-set-two">
                <div className="v8-set-field">
                  <div className="v8-set-field-t">
                    <label>全局提示词</label>
                  </div>
                  <textarea
                    ref={promptRef}
                    value={p.gPrompt}
                    placeholder="潮湿的南方小城，长镜头为主，夜晚多霓虹反光"
                    spellCheck={false}
                    onChange={(e) => p.onGlobal({ prompt: e.target.value })}
                  />
                </div>
                <div className="v8-set-field">
                  <div className="v8-set-field-t">
                    <label>全片禁忌</label>
                  </div>
                  <textarea
                    ref={negativeRef}
                    value={p.gNegative}
                    placeholder="字幕、水印、背景音乐已默认带上；这里只补额外的，身份与连续性要求请写进全局提示词"
                    spellCheck={false}
                    onChange={(e) => p.onGlobal({ negative: e.target.value })}
                  />
                </div>
              </div>

              {proMode && (
                <div className="v8-set-order">
                  <span>拼接顺序</span>
                  <span className="cx">全片设定</span>
                  <span className="ar">→</span>
                  <span className="cx">本镜描述</span>
                  <span className="ar">→</span>
                  <span className="cx">补充要求</span>
                </div>
              )}
            </div>
          </div>

        </section>

        <aside className="v8-set-side">
          <div className="v8-set-card">
            <header className="v8-set-h">
              <b>基础设置</b>
            </header>
            <div className="v8-set-rows">
              {specRow("画幅", p.ratio, () => openSpec("canvas", "画幅"))}
              {specRow("分辨率", p.resolution, () => openSpec("canvas", "分辨率"))}
              {specRow(
                "出片档位",
                quality === "final" ? "定稿" : "草稿",
                () => setQualityOpen((v) => !v),
                qualityOpen,
              )}
              {qualityOpen ? (
                <div className="v8-set-pick" role="listbox" aria-label="选择出片档位">
                  {(
                    [
                      ["draft", "草稿"],
                      ["final", "定稿"],
                    ] as [GenerateQuality, string][]
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      role="option"
                      aria-selected={key === quality}
                      className={`v8-set-pick-o${key === quality ? " is-on" : ""}`}
                      onClick={() => {
                        setQualityOpen(false);
                        if (key === quality) return;
                        setQuality(key);
                        p.say(`出片档位换成${label}，下次生成生效`);
                      }}
                    >
                      <b>{label}</b>
                    </button>
                  ))}
                </div>
              ) : null}
              {specRow("模型", modelLabel(p.model), () => setModelOpen((v) => !v), modelOpen)}
              {modelOpen ? (
                <div className="v8-set-pick" role="listbox" aria-label="选择模型">
                  {VIDEO_MODELS.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      role="option"
                      aria-selected={m.id === p.model}
                      className={`v8-set-pick-o${m.id === p.model ? " is-on" : ""}`}
                      onClick={() => {
                        setModelOpen(false);
                        if (m.id === p.model) return;
                        if (p.onModelChange === undefined) {
                          p.say("这一屏改不了模型，去「生成」屏的设置里换");
                          return;
                        }
                        p.onModelChange(m.id);
                        p.say(`模型换成 ${m.label}`);
                      }}
                    >
                      <b>{m.label}</b>
                      <i>{m.id === p.model ? "使用中" : m.sub}</i>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </aside>

        <div className="v8-set-foot">
          <div className="v8-set-fgrow" />
          <button type="button" className="v8-set-btn" onClick={exportSpec}>
            导出设定
          </button>
          <button type="button" className="v8-set-btn is-pri" onClick={() => p.onGoStep("script")}>
            去写第 1 集 →
          </button>
        </div>
      </div>
    </div>
  );
}

type ScriptLine = { kind: "h1" | "h2" | "p"; text: string; who?: string };

/** 按原型正文层级拆段：第 X 集 → h1，场次行 → h2，其余正文 p。 */
export function parseScript(text: string | undefined): ScriptLine[] {
  const out: ScriptLine[] = [];
  /* 没有正文的剧（刚建出来、或接口这一天漏传）按空稿走，别让整屏跟着塌。 */
  for (const raw of (text ?? "").split(/\n/)) {
    /* 剧本常带 markdown 标题：`## 第 1 集`、`### 场 1　　写字楼 · 大堂　内景`。
       不剥掉井号，这两类行都会落成普通段落，`###` 就这么原样显示在正文里。 */
    const line = raw.trim().replace(/^#{1,6}\s*/, "");
    if (line === "") continue;
    if (/^第\s*\S{1,6}\s*[集章]/.test(line)) {
      out.push({ kind: "h1", text: line });
      continue;
    }
    /* 场次行常把地点、时间、内外景一句写完，别卡太短的字符数。 */
    if (/^场\s*\d|^第\s*\d+\s*场|^(内|外)景|^【/.test(line) && line.length <= 40) {
      out.push({ kind: "h2", text: line });
      continue;
    }
    /* 行内加粗是 markdown 的写法，不是剧本内容：`**丁晚**（起身）：知道了`
       直接进正文会满屏星号，说话人也认不出来。 */
    const body = line.replace(/\*\*|__|`/g, "");
    const cue = /^([^\s：:，,。（）()]{1,6})\s*[（(]([^)）]*)[）)]\s*[：:]?\s*(.+)$/.exec(body);
    if (cue?.[1] !== undefined && cue[3] !== undefined) {
      out.push({
        kind: "p",
        text: cue[2] === undefined || cue[2] === "" ? cue[3] : `（${cue[2]}）${cue[3]}`,
        who: cue[1],
      });
      continue;
    }
    const m = /^([^\s：:，,。]{1,6})[：:]\s*(.+)$/.exec(body);
    if (m?.[1] !== undefined && m[2] !== undefined) {
      out.push({ kind: "p", text: m[2], who: m[1] });
      continue;
    }
    out.push({ kind: "p", text: body });
  }
  return out;
}

export function ScriptPane(p: Common) {
  const stat = scriptStats(p.scriptText);
  const dialogRate = stat.lines === 0 ? 0 : Math.round((stat.dialog / stat.lines) * 100);
  const avgLen = stat.lines === 0 ? 0 : Math.round(stat.words / stat.lines);
  const lines = parseScript(p.scriptText);
  const [editing, setEditing] = useState(false);
  const [docTab, setDocTab] = useState<"outline" | "script">("script");
  const [checked, setChecked] = useState(false);
  /** 智能优化正在等模型返回：按钮不能连点，也不能让用户以为卡死了。 */
  const [aiBusy, setAiBusy] = useState(false);
  /** 优化失败的原因。toast 只活 2.6 秒，错过就以为按钮坏了，所以另留一行在屏上。 */
  const [aiError, setAiError] = useState<string | null>(null);
  const [preview, setPreview] = useState<readonly ShotSeed[] | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [dragOn, setDragOn] = useState(false);
  /**
   * 删字、删集这种不可撤销的动作原来用 window.confirm，
   * 弹出来是系统白框 + Cancel/OK，跟玻璃主题完全不搭。
   * 这里改成自己的一层弹框，文案也跟界面用同一个词。
   */
  const [ask, setAsk] = useState<{
    title: string;
    /** 正文写后果：不同动作要说的后果不一样，别一律「不可撤销」。 */
    body?: string;
    go: () => void;
  } | null>(null);
  /* 弹框中间一律一句话：标题说清要做什么，正文只说后果。 */
  const CONFIRM_BODY = "这个动作不可撤销，确定继续吗？";
  const outline = buildOutline(p.scriptText);
  const issues = checked ? checkScript(p.scriptText) : [];

  const split = () => {
    const seeds = splitScript(p.scriptText);
    if (seeds.length === 0) {
      p.say("正文里没有可拆的句子，先写一两句台词");
      return;
    }
    setPreview(seeds);
  };

  const optimize = () => {
    const out = optimizeScript(p.scriptText);
    if (out.changed === 0) {
      p.say("没找到要改的地方：长段和冒号都已经规范");
      return;
    }
    p.onScriptChange(out.text);
    p.say(`已改 ${out.changed} 处：长段拆行、冒号统一、长台词断开`);
  };

  /*
   * 智能优化动的是分镜表，不是正文：要变的是卡上那四格（景别/机位/运镜/时长）。
   * 台词和画面照原样发给模型当参照，回来只认这四个字段，正文一个字都不碰。
   */
  const SHOT_SIZES = ["远景", "全景", "中景", "近景", "特写"];
  const SHOT_ANGLES = ["平视", "俯拍", "仰拍", "过肩", "侧背"];
  const SHOT_MOVES = ["固定", "推", "拉", "横移", "摇", "跟"];
  /** 下拉里没有的词模型最爱写：折到最近的一档，别把界面塞进认不出的值。 */
  const FIELD_ALIAS: Record<string, string> = {
    跟拍: "跟",
    跟随: "跟",
    手持: "跟",
    推近: "推",
    推进: "推",
    拉远: "拉",
    拉开: "拉",
    摇镜: "摇",
    平移: "横移",
    移动: "横移",
    仰视: "仰拍",
    俯视: "俯拍",
    特: "特写",
    近: "近景",
    中: "中景",
    全: "全景",
    远: "远景",
  };
  const pickOne = (raw: unknown, list: readonly string[]): string | undefined => {
    const v = typeof raw === "string" ? raw.trim() : "";
    if (v === "") return undefined;
    if (list.includes(v)) return v;
    const mapped = FIELD_ALIAS[v];
    if (mapped !== undefined) return mapped;
    return list.find((x) => v.includes(x));
  };
  /** 时长只收 2–10 秒的整数：模型给 0 或 30 秒都不该原样落进分镜表。 */
  /** 模型给的秒数一律落到 5：H3 只出 124 帧（≈5.17 秒），5–8 秒都是同一条，写 8 只会让模型以为有 8 秒可用。 */
  const durOf = (raw: unknown): number | undefined => {
    const n = Math.round(Number(String(raw ?? "").replace(/[^0-9.]/g, "")));
    if (!Number.isFinite(n) || n < 1) return undefined;
    return 5;
  };

  const SMART_SYSTEM = [
    "你是短剧的分镜指导。给你的是一集已经拆好的分镜表（每镜有镜号、场次、出场角色、台词、现有画面）。你的活：把每一镜的动作写到能拍，并把镜头语言定下来。",
    "硬规矩：",
    "1. 镜号不许增删，不改顺序，同一镜号只回一条。",
    "2. 台词照原样，不改、不加、不并。",
    "3. 每镜只写一个动作，写进 action：一个动词短语，带起点和终点——这一镜结束时状态要和开头不一样。",
    "   不要在 action 里写环境、光、声音：那三项已经在这一场的场景卡里定死了，同一场每镜共用，你写了也不会用，只会让镜头之间各说各的。",
    "4. detail 可写可不写：需要盯住某个表演细节时就写一项（眼、下颌、手、呼吸、站姿），否则省略这个键。",
    "5. 只写看得见、听得见的东西：不写心理活动、不写比喻、不写「气氛紧张」这种结论词。",
    "6. size 只能取：远景、全景、中景、近景、特写。",
    "7. angle 只能取：平视、俯拍、仰拍、过肩、侧背。",
    "8. move 只能取：固定、推、拉、横移、摇、跟。",
    "9. dur 按台词长度给：中文日常语速约 4.5 字/秒，再加 0.7 秒收势，四舍五入到 0.5 秒；没台词的镜写 5。最短 2 秒、最长 5 秒（模型只出 124 帧≈5.17 秒）。台词念不完就提醒用户拆镜，不要靠给更长解决。",
    "10. 景别要有节奏：交代环境用全景或远景，情绪转折给特写，对话用近景或过肩；",
    "    相邻两镜不要连着用同一种景别配同一种运镜，整集不能全是中景固定。",
    "11. 声音不归你管：这一镜的人声另有配音轨单独合成，action 里不要写开心、喊、念出、旁白这类要发声的内容，也不要把台词原文写进去；只写人在说话时的神态、口型和动作。",
    "12. 不要写思考过程、不要分析，直接输出 JSON 数组，不要解释、不要代码块：",
    '[{"no":1,"action":"光柱里的浮尘自上而下漂移，地砖反光随云影慢慢明暗推移","size":"远景","angle":"仰拍","move":"摇","dur":6}]',
  ].join("\n");

  /** brief 是真要落盘给模型的，去空白后截到 200 字，挡住模型偶发的大段输出。 */
  const briefOf = (v: unknown): string | undefined => {
    if (typeof v !== "string") return undefined;
    const t = v.replace(/\s+/g, " ").trim();
    return t === "" ? undefined : t.slice(0, 200);
  };

  type PlanRow = {
    no: number;
    brief?: string;
    action?: string;
    detail?: string;
    size?: string;
    angle?: string;
    move?: string;
    dur?: number;
  };

  /** 模型回来的东西先剥代码块、再剥解说，只吃中间的 JSON 数组。 */
  const parsePlan = (raw: string): PlanRow[] => {
    const text = raw.replace(/^\s*```[a-zA-Z]*\s*\n?/, "").replace(/\n?```\s*$/, "").trim();
    const at = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (at < 0 || end <= at) return [];
    let data: unknown;
    try {
      data = JSON.parse(text.slice(at, end + 1));
    } catch {
      return [];
    }
    if (!Array.isArray(data)) return [];
    const rows: PlanRow[] = [];
    data.forEach((item, i) => {
      if (typeof item !== "object" || item === null) return;
      const rec = item as Record<string, unknown>;
      const no = Number(rec.no ?? rec.shot ?? rec.index ?? i + 1);
      if (!Number.isFinite(no)) return;
      rows.push({
        no,
        brief: briefOf(rec.brief ?? rec["画面"]),
        action: briefOf(rec.action ?? rec["动作"]),
        detail: briefOf(rec.detail ?? rec["细节"] ?? rec["表演"]),
        size: pickOne(rec.size ?? rec["景别"], SHOT_SIZES),
        angle: pickOne(rec.angle ?? rec["机位"], SHOT_ANGLES),
        move: pickOne(rec.move ?? rec["运镜"], SHOT_MOVES),
        dur: durOf(rec.dur ?? rec["时长"]),
      });
    });
    return rows;
  };

  /** 一次最多问这么多镜：整集几十镜一次问完，模型容易漏镜号。 */
  const SMART_MAX_SHOTS = 48;

  const smartOptimize = () => {
    if (aiBusy) return;
    if (p.scriptText.trim() === "") {
      setAiError("正文还是空的：先写或导一集剧本，再点智能优化");
      p.say("正文还是空的，先写或导一集剧本");
      return;
    }
    /* 还没拆镜：先按正文拆，再把镜头语言一次排好，别让用户点了没下文。 */
    const seeds = p.shots.length === 0 ? splitScript(p.scriptText) : [];
    if (p.shots.length === 0 && seeds.length === 0) {
      setAiError("正文里没有能拆成镜头的句子，先加一两句台词或动作");
      p.say("正文里没有能拆成镜头的句子");
      return;
    }
    const empty = p.shots.length === 0;
    setAiError(null);
    setAsk({
      title: empty ? `还没拆镜：按正文拆 ${seeds.length} 镜并让模型排镜头语言？` : `让模型重排这 ${p.shots.length} 镜的镜头语言？`,
      body: "每镜重写一个动作并重排景别、机位、运镜、时长；场景、光、环境音沿用场景卡，镜头数量和台词不动，剧本正文一个字也不改。",
      go: () => {
        setAiBusy(true);
        setAiError(null);
        const all = empty
          ? seeds.map((s, i) => ({
              no: i + 1,
              brief: s.brief,
              line: s.line ?? "",
              dur: `${s.dur}s`,
              size: s.size,
              angle: s.angle,
              move: s.move,
              scene: s.scene,
              who: s.who,
              action: s.action,
            }))
          : p.shots.map((s) => ({
              no: s.no,
              brief: s.brief,
              line: s.line,
              dur: s.dur,
              size: s.size,
              angle: s.angle,
              move: s.move,
              scene: s.scene,
              who: s.who,
              action: s.action,
            }));
        const kept = all.slice(0, SMART_MAX_SHOTS);
        /* 场次和人物要告诉模型：它只负责写动作，场景、光、环境音都已经在场景卡里定好，不用它碰。 */
        const table = kept
          .map((s) => {
            const shot = `${s.no}. 场：${(s.scene ?? "").slice(0, 20) || "-"} ｜人物：${s.who ?? "无"}｜画面：${(s.brief || "（空）").slice(0, 60)}${s.line ? ` ｜台词：${s.line.slice(0, 40)}` : ""}`;
            return `${shot} ｜现在：${s.size ?? "-"} / ${s.angle ?? "-"} / ${s.move ?? "-"} / ${s.dur || "-"}`;
          })
          .join("\n");
        /* brief 降为给人看的一行摘要：真正的七段在字段里，生成时 withGlobal 按①→⑦重拼。
           场景/光/声不入摘要——它们在场景卡上，是唯一真相。 */
        const composeBrief = (action?: string, detail?: string): string | undefined => {
          const parts = [action, detail]
            .map((x) => (x ?? "").replace(/[。\s]+$/u, ""))
            .filter((x) => x !== "");
          return parts.length === 0 ? undefined : parts.join("。");
        };
        p.say(empty ? "模型在拆镜并排镜头语言…" : "模型在重排景别、机位、运镜、时长…");
        void studioChatText([
          { role: "system", content: SMART_SYSTEM },
          { role: "user", content: `本集：${p.episodeName}，第 1 到 ${kept.length} 镜\n${table}` },
        ])
          .then((res) => {
            if (!res.ok) {
              const why = res.error ?? "模型没返回，分镜没动";
              setAiError(why);
              p.say(why);
              return;
            }
            const plan = parsePlan(res.text);
            if (plan.length === 0) {
              setAiError("模型没按 JSON 回镜头表，分镜没动：再点一次试试");
              p.say("模型没按格式返回，分镜没动");
              return;
            }
            const byNo = new Map(plan.map((r) => [r.no, r]));
            if (empty) {
              const out = seeds.map((s, i) => {
                const r = byNo.get(i + 1);
                if (r === undefined) return s;
                return {
                  ...s,
                  ...(r.action === undefined ? {} : { action: r.action }),
                  ...(r.detail === undefined ? {} : { detail: r.detail }),
                  brief: r.brief ?? composeBrief(r.action, r.detail) ?? s.brief,
                  size: r.size ?? s.size,
                  angle: r.angle ?? s.angle,
                  move: r.move ?? s.move,
                  dur: r.dur ?? s.dur,
                };
              });
              const n = p.onSplitShots(p.scriptText, out);
              setAiError(null);
              p.say(`已拆出 ${n} 镜，每镜带动作与景别、机位、运镜，去分镜屏看`);
              return;
            }
            let hit = 0;
            for (const s of p.shots.slice(0, SMART_MAX_SHOTS)) {
              const r = byNo.get(s.no);
              if (r === undefined) continue;
              const patch: {
                brief?: string;
                action?: string;
                detail?: string;
                size?: string;
                angle?: string;
                move?: string;
                dur?: number;
              } = {};
              /* branch 里同时给 action 和 brief，store 的清空规则不会把剩下的字段清掉。 */
              const brief = r.brief ?? composeBrief(r.action, r.detail);
              if (brief !== undefined) patch.brief = brief;
              if (r.action !== undefined) patch.action = r.action;
              if (r.detail !== undefined) patch.detail = r.detail;
              if (r.size !== undefined) patch.size = r.size;
              if (r.angle !== undefined) patch.angle = r.angle;
              if (r.move !== undefined) patch.move = r.move;
              if (r.dur !== undefined) patch.dur = r.dur;
              if (Object.keys(patch).length === 0) continue;
              p.onShotUpdate(s.id, patch);
              hit += 1;
            }
            if (hit === 0) {
              setAiError("模型回的镜号对不上这一集，分镜没动：再点一次试试");
              p.say("模型回的镜号对不上，分镜没动");
              return;
            }
            setAiError(null);
            p.say(`已重写 ${hit} 镜的动作并重排镜头语言，去分镜屏看`);
          })
          .catch((e: unknown) => {
            const why = e instanceof Error ? e.message : String(e);
            setAiError(why);
            p.say(why);
          })
          .finally(() => setAiBusy(false));
      },
    });
  };

  const firstEpisodeOnly = () => {
    const at = p.scriptText.search(/\n\s*第\s*2\s*集/);
    if (at < 0) {
      p.say("现在就只有一集，不用收");
      return;
    }
    setAsk({
      title: "只留第 1 集？",
      go: () => {
        p.onScriptChange(p.scriptText.slice(0, at).trim());
        p.say("已只留第 1 集，后面的内容删了");
      },
    });
  };

  const newEpisode = () => {
    p.onAddEpisode();
    p.say("已再排一集，正文和分镜各管各的");
  };

  /** 导入剧本：只认纯文本。Word/PDF 是压缩包，硬读出来是乱码，先直说。 */
  const importText = (raw: string, name: string) => {
    const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
    if (text === "") {
      p.say(`${name} 里没字，没东西可导`);
      return;
    }
    /* 人物表随导入抄一份：切集后每集正文都没有「## 人物」那段了，
       但建角色卡要拿它填人设。 */
    saveCastSheet(p.projectId, castSheetOf(text));
    /* 多集文件按集铺开：`## 第 2 集` 自成一集，既不塞进第 1 集当后续镜头，也不被丢掉。 */
    const eps = scriptEpisodes(text);
    const bodies = eps.length > 0 ? eps.map((e) => e.body) : [scriptBody(text) || text];
    const commit = () => {
      if (p.onImportEpisodes !== undefined && bodies.length > 1) {
        p.onImportEpisodes(bodies);
        const words = bodies.reduce((n, b) => n + scriptStats(b).words, 0);
        p.say(`已导入《${name}》：${bodies.length} 集，按集排好了，共 ${words} 字`);
        return;
      }
      const body = bodies[0] ?? text;
      p.onScriptChange(body);
      p.say(`已导入《${name}》：${scriptStats(body).words} 字`);
    };
    if (p.scriptText.trim() !== "") {
      setAsk({
        title: "取代这一集的正文？",
        go: commit,
      });
      return;
    }
    commit();
  };

  const takeFiles = (files: readonly File[]) => {
    const f = files[0];
    if (f === undefined) return;
    if (/\.(docx?|pdf|fdx)$/i.test(f.name)) {
      p.say("Word / PDF / Final Draft 进来是乱码，先在文档里另存为 .txt 或 .md 再导");
      return;
    }
    void f.text().then((t) => importText(t, f.name));
  };

  /* 直接 Cmd+V：整份剧本粘进来，比先存成 .md 再从拖放区选一遍快。 */
  usePasteIn({
    active: true,
    onFiles: (files) => takeFiles(files),
    onText: (text) => importText(text, "粘贴来的剧本"),
  });

  return (
    <div className="v8-st-pane is-on" data-pane="script">
      <div className="v8-sc-wrap">
        <aside className="v8-sc-side">
          <div className="v8-st-side-head">
            <span>分集</span>
            <button type="button" className="v8-ghost-add" title="新建一集" onClick={newEpisode}>
              ＋
            </button>
          </div>
          {p.episodes.map((ep) => (
            <div
              key={ep.id}
              role="button"
              tabIndex={0}
              className={`v8-ep v8-sc-ep${ep.id === p.episodePageId ? " is-on" : ""}`}
              onClick={() => p.onPickEpisode(ep.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter") p.onPickEpisode(ep.id);
              }}
            >
              <b>{ep.name}</b>
              <span>{ep.shots} 镜</span>
              <i>{ep.shots === 0 ? "还没拆分镜" : `${ep.done} 已出片`}</i>
              {p.canRemoveEpisode ? (
                <button
                  type="button"
                  className="v8-sc-epx"
                  title={`删掉${ep.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setAsk({
                      title: `删掉${ep.name}？`,
                      go: () => p.onRemoveEpisode(ep.id),
                    });
                  }}
                >
                  ×
                </button>
              ) : null}
            </div>
          ))}
          <button type="button" className="v8-ep v8-ep-add" onClick={newEpisode}>
            ＋ 新建一集
          </button>
          <div className="v8-sc-meta">
            <div>
              <label>总时长</label>
              <b>{formatSec(p.shots.reduce((s, x) => s + shotSec(x.dur), 0))}</b>
            </div>
            <div>
              <label>镜头数</label>
              <b>{p.shots.length} 镜</b>
            </div>
          </div>
        </aside>

        <section className="v8-sc-doc">
          <div className="v8-sc-bar">
            <div className="v8-sc-tabs">
              <button
                type="button"
                className={`v8-seg-mini${docTab === "outline" ? " is-on" : ""}`}
                onClick={() => setDocTab("outline")}
              >
                分集大纲
              </button>
              <button
                type="button"
                className={`v8-seg-mini${docTab === "script" ? " is-on" : ""}`}
                onClick={() => setDocTab("script")}
              >
                剧本正文
              </button>
            </div>
            <div className="v8-sc-bar-r">
              <button
                type="button"
                className="v8-ghost-btn"
                title="导入 .txt / .md 剧本，整篇替换当前集正文"
                onClick={() => fileRef.current?.click()}
              >
                导入剧本
              </button>
              <button
                type="button"
                className="v8-ghost-btn"
                onClick={() => {
                  p.onExportScript(p.scriptText);
                  p.say("剧本已导出为 .md，在下载目录里");
                }}
              >
                导出
              </button>
              <button
                type="button"
                className="v8-ghost-btn"
                title="只留第 1 集，删掉第 2 集起的内容"
                onClick={firstEpisodeOnly}
              >
                只留第 1 集
              </button>
              <button type="button" className="v8-primary-btn" onClick={split}>
                预览拆分镜
              </button>
            </div>
          </div>
          <input
            ref={fileRef}
            type="file"
            accept=".txt,.md,.markdown,text/plain"
            hidden
            onChange={(e) => {
              takeFiles(Array.from(e.target.files ?? []));
              /* 清掉 value，同一个文件再导一次也能触发 onChange */
              e.target.value = "";
            }}
          />
          <div
            className={`v8-sc-paper${dragOn ? " is-drag" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOn(true);
            }}
            onDragLeave={() => setDragOn(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOn(false);
              takeFiles(Array.from(e.dataTransfer.files));
            }}
          >
            <div className="v8-sc-inner">
              {docTab === "outline" ? (
                <div className="v8-sc-outline">
                  {outline.length === 0 ? (
                    <p className="v8-sc-p v8-dim">正文本还是空的，写一场就会出现在这里。</p>
                  ) : (
                    outline.map((row, i) => (
                      <div className="v8-sc-olrow" key={`o${i}`}>
                        <b>{row.scene}</b>
                        <span>{row.summary === "" ? "（空场）" : row.summary}</span>
                        <em>
                          {row.shots} 镜 · {row.chars} 字
                        </em>
                      </div>
                    ))
                  )}
                  <button type="button" className="v8-ghost-btn" onClick={() => setDocTab("script")}>
                    回到正文
                  </button>
                </div>
              ) : editing ? (
                <textarea
                  className="v8-sc-paper-edit"
                  value={p.scriptText}
                  onChange={(e) => p.onScriptChange(e.target.value)}
                  onBlur={() => setEditing(false)}
                  autoFocus
                  placeholder={"第一场　夜　内　林小满家\n\n林小满把账本拍在桌上，声音发颤。\n林小满：你翻过我的东西？\n\n（自己写也行，一行一句对白。）"}
                  spellCheck={false}
                />
              ) : (
                <div
                  className="v8-sc-read"
                  role="textbox"
                  aria-readonly="false"
                  tabIndex={0}
                  onClick={() => {
                    if (lines.length > 0) setEditing(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") setEditing(true);
                  }}
                >
                  {lines.length === 0 ? (
                    <div className="v8-sc-empty">
                      <p className="v8-sc-p v8-dim">还没有正文</p>
                      <div className="v8-sc-empty-act">
                        <button
                          type="button"
                          className="v8-ghost-btn"
                          onClick={() => fileRef.current?.click()}
                        >
                          导入剧本
                        </button>
                        <button
                          type="button"
                          className="v8-ghost-btn"
                          onClick={() => setEditing(true)}
                        >
                          手写第一场
                        </button>
                      </div>
                    </div>
                  ) : (
                    lines.map((line, i) =>
                      line.kind === "h1" ? (
                        <div className="v8-sc-h1" key={`l${i}`}>
                          {line.text}
                        </div>
                      ) : line.kind === "h2" ? (
                        <div className="v8-sc-h2" key={`l${i}`}>
                          {line.text}
                        </div>
                      ) : (
                        <p className="v8-sc-p" key={`l${i}`}>
                          {line.who === undefined ? null : <b>{line.who}</b>}
                          {line.text}
                        </p>
                      ),
                    )
                  )}
                </div>
              )}
            </div>
          </div>
        </section>

        <aside className="v8-sc-doc-side">
          <div className="v8-sd-head">
            <b>剧本体检</b>
            <span className="v8-ins-badge">{p.shots.length > 0 ? "可直接拆分镜" : "还没拆分镜"}</span>
          </div>
          <div className="v8-sd-score">
            <b>{stat.words}</b>
            <span>字</span>
          </div>
          <div className="v8-sd-bar">
            <label>
              段落<i>{stat.lines}</i>
            </label>
            <div>
              <em style={{ width: `${Math.min(100, stat.lines)}%` }} />
            </div>
          </div>
          <div className="v8-sd-bar">
            <label>
              台词占比<i>{dialogRate}</i>
            </label>
            <div>
              <em style={{ width: `${dialogRate}%` }} />
            </div>
          </div>
          <div className="v8-sd-bar">
            <label>
              场次<i>{stat.scenes}</i>
            </label>
            <div>
              <em style={{ width: `${Math.min(100, stat.scenes * 20)}%` }} />
            </div>
          </div>
          <div className="v8-sd-bar">
            <label>
              平均句长<i>{avgLen}</i>
            </label>
            <div>
              <em className={stat.longest > 40 ? "warn" : undefined} style={{ width: `${Math.min(100, avgLen * 2)}%` }} />
            </div>
          </div>
          <div className="v8-sd-tips">
            {aiError === null ? null : (
              <div className="v8-sd-tip is-warn">
                <b>智能优化没成</b>
                <span>{aiError}</span>
                <button type="button" onClick={() => setAiError(null)}>
                  知道了
                </button>
              </div>
            )}
            {checked
              ? issues.map((it, i) => (
                  <div className={`v8-sd-tip${it.level === "warn" ? " is-warn" : ""}`} key={`c${i}`}>
                    <b>{it.title}</b>
                    <span>{it.hint}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(true);
                        setDocTab("script");
                        p.say(it.at === undefined ? "直接改正文就行" : `在第 ${(it.at ?? 0) + 1} 行，已切到编辑`);
                      }}
                    >
                      改
                    </button>
                  </div>
                ))
              : null}
            {stat.longest > 40 ? (
              <div className="v8-sd-tip is-warn">
                <b>最长一段 {stat.longest} 字</b>
                <span>单段超过 40 字，拆两镜更好剪</span>
                <button
                  type="button"
                  onClick={() => {
                    setDocTab("script");
                    setEditing(true);
                    p.say(`最长那段有 ${stat.longest} 字，已切到编辑`);
                  }}
                >
                  查
                </button>
              </div>
            ) : null}
            {stat.dialog === 0 ? (
              <div className="v8-sd-tip">
                <b>还没有台词</b>
                <span>加一句对白，分镜才有可切的正反打</span>
                <button
                  type="button"
                  onClick={() => {
                    p.onScriptChange(`${p.scriptText.replace(/\s+$/, "")}\n\n主角：这一句我想了很久。`);
                    setDocTab("script");
                    p.say("已插入一句示例台词，改成你要说的");
                  }}
                >
                  插入
                </button>
              </div>
            ) : null}
            {stat.scenes < 2 ? (
              <div className="v8-sd-tip">
                <b>只有 {stat.scenes} 个场</b>
                <span>多点场景切换，节奏更稳</span>
                <button
                  type="button"
                  onClick={() => {
                    p.onScriptChange(`${p.scriptText.replace(/\s+$/, "")}\n\n场 2 · 外景 · 夜\n`);
                    setDocTab("script");
                    p.say("已加第二场的场次行");
                  }}
                >
                  建议
                </button>
              </div>
            ) : null}
          </div>
          <div className="v8-sd-actions">
            <button type="button" className="v8-ghost-btn" onClick={() => setChecked(true)}>
              {checked ? "重新体检" : "台词体检"}
            </button>
            <button type="button" className="v8-ghost-btn" onClick={optimize}>
              一键优化
            </button>
            <button type="button" className="v8-primary-btn" disabled={aiBusy} onClick={smartOptimize}>
              {aiBusy ? "优化中…" : "智能优化"}
            </button>
          </div>
        </aside>
      </div>
      {ask === null ? null : (
        <V8ConfirmModal
          title={ask.title}
          body={ask.body ?? CONFIRM_BODY}
          danger
          onCancel={() => setAsk(null)}
          onOk={() => {
            ask.go();
            setAsk(null);
          }}
        />
      )}
      {preview === null ? null : (
        <V8SplitPreview
          seeds={preview}
          onClose={() => setPreview(null)}
          onApply={(picked) => {
            setPreview(null);
            const n = p.onSplitShots(p.scriptText, picked);
            p.say(`已拆出 ${n} 镜，去分镜屏看`);
            p.onGoStep("shots");
          }}
        />
      )}
    </div>
  );
}

export function AssetsPane(p: Common) {
  const [tab, setTab] = useState<AssetTab>("role");
  const [busy, setBusy] = useState(false);
  /** 正在改人设的那张卡：点人设才展开输入框，平时是两行摘要，卡片不会被输入框撞乱 */
  const [editing, setEditing] = useState<string | null>(null);
  const TABS: readonly { key: AssetTab; label: string; descHint: string; makeHint: string }[] = [
    { key: "role", label: "角色", descHint: "人设：年龄、长相、气质、口头禪", makeHint: "名字 · 人设 · 一张图" },
    { key: "scene", label: "场景", descHint: "场景：地点、时间、天气、光", makeHint: "地点 · 时间 · 一张参考图" },
    { key: "prop", label: "道具", descHint: "道具：材质、尺寸、用途", makeHint: "名字 · 材质 · 一张图" },
  ];
  const cur = TABS.find((t) => t.key === tab) ?? { key: tab, label: "角色", descHint: "", makeHint: "" };
  const list = p.assets[tab] ?? [];

  const write = (next: AssetCard[]) => {
    p.onAssets((prev) => ({ ...prev, [tab]: next }));
  };

  /** 建卡：不给图就是一张空卡，给了几张就连人带图一起建。 */
  const addCards = (picked: readonly { rel: string; name: string }[] = []) => {
    const base = list.length;
    const stamp = Date.now();
    const made: AssetCard[] =
      picked.length === 0
        ? [{ id: `a${stamp}`, name: `${cur.label} ${base + 1}`, rel: "", desc: "" }]
        : picked.map((it, k) => ({
            id: `a${stamp}${k}`,
            // 文件名去掉扩展名当默认卡名：比「角色 3」好认，想改直接在卡上改。
            name: it.name.replace(/\.[^.]+$/, "") || `${cur.label} ${base + k + 1}`,
            rel: it.rel,
            desc: "",
          }));
    write([...list, ...made]);
    p.say(
      made.length === 1 && made[0]!.rel === ""
        ? `已建「${made[0]!.name}」，点缩略图放一张定妆图`
        : `已建 ${made.length} 张${cur.label}卡`,
    );
  };

  /** 选本地文件：选中的会复制进工作区 `素材/`，卡里存相对路径。 */
  const pickImages = async (targetId?: string) => {
    setBusy(true);
    const res = await pickStudioUpload("image");
    setBusy(false);
    if (res.canceled) return;
    if (res.items.length === 0) {
      const err = res.failed[0]?.error;
      p.say(err === undefined ? "没读到图片" : `没读成：${err}`);
      return;
    }
    if (targetId === undefined) {
      addCards(res.items.map((it) => ({ rel: it.rel, name: it.name })));
      return;
    }
    write(list.map((c) => (c.id === targetId ? { ...c, rel: res.items[0]!.rel } : c)));
    p.say(`「${res.items[0]!.name}」已放上这张${cur.label}卡`);
  };

  /** 粘贴进来的图（截图、网页里复制的）：没有磁盘路径，字节直接交给主进程落进素材/。 */
  const pasteImages = async (files: readonly File[]) => {
    setBusy(true);
    const res = await importStudioFiles(files, "image");
    setBusy(false);
    if (res.items.length === 0) {
      const err = res.failed[0]?.error;
      p.say(err === undefined ? "没读到图片" : `没读成：${err}`);
      return;
    }
    addCards(res.items.map((it) => ({ rel: it.rel, name: it.name })));
  };

  /* 截图工具里复制一张图，直接 Cmd+V 就建卡：不用先另存再选一次。 */
  usePasteIn({
    active: true,
    onFiles: (files) => void pasteImages(files),
  });

  /**
   * 智能导入：一个项目包（zip 或文件夹），装的是整部剧的物料。
   *
   *   封面.png
   *   剧本/第 1 集.md  剧本/第 2 集.md
   *   角色/丁晩/{定妆.jpg 造型-职场.png 人设.md}
   *   场景/会议室/参考.jpg
   *   道具/婚戒/参考.png
   *   设定/风格.md  设定/禁忌.md  设定/人物.md
   *
   * 拿到什么铺什么，各屏已有的内容不硬盖：导入是来补齐的，不是来顶掉的。
   * 同名卡片更新那一张，不另建——重复导入不该长出一排空卡。
   */
  const importPack = async () => {
    setBusy(true);
    const res = await importProjectPack();
    setBusy(false);
    if (res.canceled) return;
    if (res.error !== undefined) {
      p.say(`导入失败：${res.error}`);
      return;
    }
    const cards = res.roles.length + res.scenes.length + res.props.length;
    if (
      cards === 0 &&
      res.script.length === 0 &&
      res.style === "" &&
      res.styleLabel === "" &&
      res.genre === "" &&
      res.negative === "" &&
      res.castSheet === null
    ) {
      p.say(res.warnings[0] ?? "包里没认出东西：按 角色 / 场景 / 道具 / 剧本 / 设定 分目录再试");
      return;
    }

    const folded = mergeBoard(p.assets, res, Date.now().toString(36));
    const { made, merged } = folded;
    p.onAssets(() => folded.board);

    /* 设定屏：空着才写。已经写过的全片基调，包里那份只当参考。 */
    if (res.style !== "" && p.gPrompt.trim() === "") p.onGlobal({ prompt: res.style });
    if (res.negative !== "" && p.gNegative.trim() === "") p.onGlobal({ negative: res.negative });
    if (res.castSheet !== null) saveCastSheet(p.projectId, castSheetOf(res.castSheet));

    /* 剧本：集数多于一份时，第一集落当前页，其余开新集，不塞进同一集里。 */
    let scriptNote = "";
    if (res.script.length > 0) {
      if (p.scriptText.trim() !== "") {
        scriptNote = `包里有 ${res.script.length} 集，这一集已经有稿子，没动它`;
      } else {
        const head = res.script[0]!;
        const rest = res.script.slice(1);
        p.onScriptChange(head.text);
        if (rest.length > 0) p.onImportEpisodes?.(rest.map((s) => s.text));
        scriptNote = rest.length > 0 ? `剧本 ${res.script.length} 集已落入` : `剧本《${head.name}》已落进这一集`;
      }
    }

    const bits: string[] = [];
    if (made > 0) bits.push(`新建 ${made} 张卡`);
    if (merged > 0) bits.push(`更新 ${merged} 张`);
    if (scriptNote !== "") bits.push(scriptNote);
    if (res.cover !== null) bits.push("封面存进 素材/封面/");
    if (res.warnings.length > 0) bits.push(`${res.warnings.length} 项没进来`);
    p.say(`智能导入：${bits.join("，") || "没有变化"}`);
  };

  const removeCard = (id: string) => {
    const card = list.find((c) => c.id === id);
    write(list.filter((c) => c.id !== id));
    p.say(card === undefined ? "已删" : `已删「${card.name}」`);
  };

  /**
   * 只改一张卡：不靠当前页签定位。
   *
   * 换图 / 选声线要先弹文件对话框，回来时用户可能已经切了页；
   * 按 id 在三页里找，写回自己那一页，不会把结果写到别的页头上。
   */
  const patchCard = (id: string, patch: (c: AssetCard) => AssetCard) => {
    p.onAssets((prev) => {
      const where = (["role", "scene", "prop"] as const).find((k) => prev[k].some((c) => c.id === id));
      if (where === undefined) return prev;
      const next = prev[where].map((c) => (c.id === id ? patch(c) : c));
      if (next.every((c, i) => c === prev[where][i])) return prev;
      return { ...prev, [where]: next };
    });
  };

  const roleCard = (id: string) => list.find((c) => c.id === id);

  /** 造型：同一角色换一身衣服。一次选几张就是加几套，适用集先留空（整部通用）。 */
  const addLooks = async (cardId: string) => {
    setBusy(true);
    const res = await pickStudioUpload("image");
    setBusy(false);
    if (res.canceled) return;
    if (res.items.length === 0) {
      p.say(res.failed[0]?.error ?? "没读到图片");
      return;
    }
    const stamp = Date.now().toString(36);
    const made: AssetLook[] = res.items.slice(0, 6).map((it, k) => ({
      id: `l${stamp}${k}`,
      rel: it.rel,
      name: it.name.replace(/\.[^.]+$/, ""),
      eps: "",
    }));
    patchCard(cardId, (c) => ({ ...c, looks: [...(c.looks ?? []), ...made] }));
    p.say(`给「${roleCard(cardId)?.name ?? "角色"}」加了 ${made.length} 套造型`);
  };

  /** 换掉某套造型的图：衣服换了但人还是这个人，所以名字与适用集不动。 */
  const swapLook = async (cardId: string, lookId: string) => {
    setBusy(true);
    const res = await pickStudioUpload("image");
    setBusy(false);
    if (res.canceled) return;
    const it = res.items[0];
    if (it === undefined) {
      p.say(res.failed[0]?.error ?? "没读到图片");
      return;
    }
    patchCard(cardId, (c) => ({
      ...c,
      looks: (c.looks ?? []).map((l) =>
        l.id === lookId ? { ...l, rel: it.rel, name: it.name.replace(/\.[^.]+$/, "") } : l,
      ),
    }));
  };

  const removeLook = (cardId: string, lookId: string) => {
    patchCard(cardId, (c) => ({ ...c, looks: (c.looks ?? []).filter((l) => l.id !== lookId) }));
  };

  const setLookEps = (cardId: string, lookId: string, eps: string) => {
    patchCard(cardId, (c) => ({
      ...c,
      looks: (c.looks ?? []).map((l) => (l.id === lookId ? { ...l, eps } : l)),
    }));
  };

  /** 声线：一个角色一条，出片时按角色取；换就是把这条替掉。 */
  const pickVoice = async (cardId: string) => {
    setBusy(true);
    const res = await pickStudioUpload("audio");
    setBusy(false);
    if (res.canceled) return;
    const it = res.items[0];
    if (it === undefined) {
      p.say(res.failed[0]?.error ?? "没读到音频");
      return;
    }
    const name = it.name.replace(/\.[^.]+$/, "");
    patchCard(cardId, (c) => ({ ...c, voice: { rel: it.rel, name, secs: 0 } }));
    p.say(`声线换成「${name}」，点▶试听`);
  };

  /** 时长要等音频元数据才知：只在值变了才写，不然一首一条会把渲染拖住。 */
  const setVoiceSecs = (cardId: string, secs: number) => {
    patchCard(cardId, (c) =>
      c.voice === undefined || c.voice.secs === secs ? c : { ...c, voice: { ...c.voice, secs } },
    );
  };

  /** 正在改适用集的那套造型：点角标就地变输入框，不弹层。 */
  const [epsEdit, setEpsEdit] = useState<{ card: string; look: string } | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const voiceEls = useRef<Record<string, HTMLAudioElement | null>>({});

  /**
   * 造型大图查看器。
   *
   * 小图只有 36×46，够点不够看——这套衣服到底是哪种、和别的几套差在哪，得整张看。
   * 所以不做悬停浮层（一浮就盖住卡片上的人设），改成点开全屏看图：
   * 左右切同一个人的别的套、就地改适用集、换图、删掉。
   */
  const [lookView, setLookView] = useState<{ card: string; look: string } | null>(null);
  const viewCard = lookView === null ? undefined : list.find((c) => c.id === lookView.card);
  const viewLooks = viewCard?.looks ?? [];
  const viewAt = lookView === null ? -1 : viewLooks.findIndex((l) => l.id === lookView.look);
  const viewLook = viewAt < 0 ? undefined : viewLooks[viewAt];
  const stepLook = (dir: 1 | -1) => {
    if (viewCard === undefined || viewAt < 0 || viewLooks.length < 2) return;
    const next = (viewAt + dir + viewLooks.length) % viewLooks.length;
    setLookView({ card: viewCard.id, look: viewLooks[next].id });
  };
  // 看图时键盘也有用：Esc 关掉，←→ 换下一套
  useEffect(() => {
    if (lookView === null) return;
    const looks = list.find((c) => c.id === lookView.card)?.looks ?? [];
    const at = looks.findIndex((l) => l.id === lookView.look);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLookView(null);
        return;
      }
      if (at < 0 || looks.length < 2) return;
      if (e.key === "ArrowRight") setLookView({ card: lookView.card, look: looks[(at + 1) % looks.length].id });
      if (e.key === "ArrowLeft") setLookView({ card: lookView.card, look: looks[(at - 1 + looks.length) % looks.length].id });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lookView, list]);

  /** 试听：同时只放一条，切到别条会把上一条停掉。 */
  const toggleVoice = (cardId: string) => {
    const el = voiceEls.current[cardId];
    if (el === null || el === undefined) return;
    if (!el.paused) {
      el.pause();
      setPlaying(null);
      return;
    }
    for (const [k, other] of Object.entries(voiceEls.current)) {
      if (k !== cardId) other?.pause();
    }
    void el
      .play()
      .then(() => setPlaying(cardId))
      .catch(() => p.say("这条声线打不开，看看素材是不是被移走了"));
  };

  return (
    <div className="v8-st-pane is-on" data-pane="assets">
      <div className="v8-as-wrap">
        <div className="v8-as-head">
          <div className="v8-as-tabs">
            {TABS.map((t) => (
              <button
                type="button"
                key={t.key}
                className={`v8-seg-mini${tab === t.key ? " is-on" : ""}`}
                onClick={() => setTab(t.key)}
              >
                {t.label} {p.assets[t.key]?.length ?? 0}
              </button>
            ))}
          </div>
          <div className="v8-as-head-r">
            <button
              type="button"
              className="v8-primary-btn"
              title="选一个 zip 或文件夹：剧本、封面、角色、场景、道具、全局设定一次导进来"
              disabled={busy}
              onClick={() => void importPack()}
            >
              智能导入
            </button>
          </div>
        </div>

        <div className="v8-as-grid">
          {list.map((card) => (
            <article className={`v8-ch-card${editing === card.id ? " is-edit" : ""}`} key={card.id}>
              <button
                type="button"
                className={`v8-ch-th${card.rel === "" ? " is-empty" : ""}`}
                title={card.rel === "" ? `给「${card.name}」放一张定妆图` : "换一张图"}
                onClick={() => void pickImages(card.id)}
                style={card.rel === "" ? undefined : { backgroundImage: `url(${studioMediaUrl(card.rel)})` }}
              >
                {card.rel === "" ? (
                  <span className="v8-ch-th-add">＋ 放一张图</span>
                ) : (
                  <span className="v8-ch-th-swap">换一张</span>
                )}
              </button>
              <div className="v8-ch-meta">
                <input
                  className="v8-ch-name"
                  value={card.name}
                  placeholder="名字"
                  onChange={(e) => {
                    const v = e.currentTarget.value;
                    write(list.map((c) => (c.id === card.id ? { ...c, name: v } : c)));
                  }}
                />
                {editing === card.id ? (
                  <textarea
                    className="v8-ch-desc"
                    value={card.desc}
                    autoFocus
                    rows={3}
                    placeholder={cur.descHint}
                    onBlur={() => setEditing(null)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setEditing(null);
                    }}
                    onChange={(e) => {
                      const v = e.currentTarget.value;
                      write(list.map((c) => (c.id === card.id ? { ...c, desc: v } : c)));
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className={`v8-ch-desc-view${card.desc.trim() === "" ? " is-empty" : ""}`}
                    title="点一下写人设"
                    onClick={() => setEditing(card.id)}
                  >
                    {card.desc.trim() === "" ? `＋ ${cur.descHint}` : plainDesc(card.desc)}
                  </button>
                )}
              </div>
              {tab === "scene" ? (
                <div className="v8-ch-scene">
                  <input
                    className="v8-as-field"
                    value={card.light ?? ""}
                    placeholder="光与调色：晨光从东侧高窗斜切，冷调中性"
                    title="这一场的光。同场每一镜共用，镜头里单独写了就以镜头为准"
                    onChange={(e) => {
                      const v = e.currentTarget.value;
                      write(list.map((c) => (c.id === card.id ? { ...c, light: v } : c)));
                    }}
                  />
                  <input
                    className="v8-as-field"
                    value={card.ambience ?? ""}
                    placeholder="环境音：大堂底噪，远处电梯提示音"
                    title="这一场的环境音。同场每一镜共用，镜头里单独写了就以镜头为准"
                    onChange={(e) => {
                      const v = e.currentTarget.value;
                      write(list.map((c) => (c.id === card.id ? { ...c, ambience: v } : c)));
                    }}
                  />
                </div>
              ) : null}
              {tab === "role" ? (
                <div className="v8-ch-role">
                  <div className="v8-ch-looks">
                    <span className="v8-ch-row-lb">造型</span>
                    {(card.looks ?? []).map((l) => (
                      <span
                        key={l.id}
                        className="v8-ch-look"
                        role="button"
                        tabIndex={0}
                        title={`${l.name === "" ? "这套造型" : l.name}${l.eps.trim() === "" ? " · 整部通用" : ` · 第 ${l.eps} 集`}（点一下看大图）`}
                        style={l.rel === "" ? undefined : { backgroundImage: `url(${studioMediaUrl(l.rel)})` }}
                        onClick={() => setLookView({ card: card.id, look: l.id })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") setLookView({ card: card.id, look: l.id });
                        }}
                      >
                        {l.rel === "" ? <span className="v8-ch-look-add">＋</span> : null}
                        {epsEdit !== null && epsEdit.card === card.id && epsEdit.look === l.id ? (
                          <input
                            className="v8-ch-look-eps-in"
                            value={l.eps}
                            autoFocus
                            placeholder="1–4"
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setLookEps(card.id, l.id, e.currentTarget.value)}
                            onBlur={() => setEpsEdit(null)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === "Escape") setEpsEdit(null);
                            }}
                          />
                        ) : (
                          <em
                            className="v8-ch-look-eps"
                            title="点一下写适用集，例如 1–4 或 3；留空＝整部通用"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEpsEdit({ card: card.id, look: l.id });
                            }}
                          >
                            {l.eps.trim() === "" ? "全" : l.eps}
                          </em>
                        )}
                        <span
                          className="v8-ch-look-x"
                          title="删掉这套造型"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeLook(card.id, l.id);
                          }}
                        >
                          ×
                        </span>
                      </span>
                    ))}
                    <button
                      type="button"
                      className="v8-ch-look is-add"
                      title={`给「${card.name}」加一套造型`}
                      disabled={busy}
                      onClick={() => void addLooks(card.id)}
                    >
                      ＋
                    </button>
                  </div>
                  {card.voice === undefined ? (
                    <button
                      type="button"
                      className="v8-ch-voice is-empty"
                      disabled={busy}
                      title="选一条声线（音频文件）"
                      onClick={() => void pickVoice(card.id)}
                    >
                      <span className="v8-ch-voice-play is-off">▶</span>
                      <span className="v8-ch-voice-t">选一条声线</span>
                      <em className="v8-ch-voice-sw">选</em>
                    </button>
                  ) : (
                    <div className="v8-ch-voice">
                      <button
                        type="button"
                        className="v8-ch-voice-play"
                        title={playing === card.id ? "暂停" : "试听这条声线"}
                        onClick={() => toggleVoice(card.id)}
                      >
                        {playing === card.id ? "❚❚" : "▶"}
                      </button>
                      <span className="v8-ch-voice-t">
                        <b>{card.voice.name}</b>
                        {card.voice.secs > 0 ? <s>{formatSec(card.voice.secs)}</s> : null}
                      </span>
                      <button
                        type="button"
                        className="v8-ch-voice-sw"
                        disabled={busy}
                        onClick={() => void pickVoice(card.id)}
                      >
                        换
                      </button>
                      <audio
                        ref={(el) => {
                          voiceEls.current[card.id] = el;
                        }}
                        src={studioMediaUrl(card.voice.rel)}
                        preload="metadata"
                        onLoadedMetadata={(e) => {
                          const secs = Math.round(e.currentTarget.duration);
                          if (Number.isFinite(secs) && secs > 0) setVoiceSecs(card.id, secs);
                        }}
                        onEnded={() => setPlaying((now) => (now === card.id ? null : now))}
                      />
                    </div>
                  )}
                </div>
              ) : null}
              <button type="button" className="v8-ch-del" title={`删掉「${card.name}」`} onClick={() => removeCard(card.id)}>
                ×
              </button>
            </article>
          ))}
          <article
            className="v8-ch-card v8-ch-empty"
            role="button"
            tabIndex={0}
            onClick={() => addCards()}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") addCards();
            }}
          >
            <span className="v8-ch-empty-ic">＋</span>
            <b>新建{cur.label}</b>
            <i>{cur.makeHint}</i>
          </article>
        </div>
        {viewLook === undefined || viewCard === undefined ? null : (
          <div className="v8-lookview" role="dialog" aria-label="造型大图" onClick={() => setLookView(null)}>
            <div className="v8-lookview-box" onClick={(e) => e.stopPropagation()}>
              <div className="v8-lookview-head">
                <b>{viewCard.name === "" ? "角色" : viewCard.name}</b>
                <span>{viewLook.name === "" ? "这套造型" : viewLook.name}</span>
                <em>{`${viewAt + 1} / ${viewLooks.length}`}</em>
                <button type="button" className="v8-lookview-x" title="关闭（Esc）" onClick={() => setLookView(null)}>
                  ×
                </button>
              </div>
              <div className="v8-lookview-stage">
                {viewLooks.length > 1 ? (
                  <button type="button" className="v8-lookview-nav is-l" title="上一套（←）" onClick={() => stepLook(-1)}>
                    ‹
                  </button>
                ) : null}
                <img src={studioMediaUrl(viewLook.rel)} alt={viewLook.name} />
                {viewLooks.length > 1 ? (
                  <button type="button" className="v8-lookview-nav is-r" title="下一套（→）" onClick={() => stepLook(1)}>
                    ›
                  </button>
                ) : null}
              </div>
              <div className="v8-lookview-foot">
                <label className="v8-lookview-eps">
                  适用集
                  <input
                    value={viewLook.eps}
                    placeholder="留空＝整部通用，如 1–4"
                    onChange={(e) => setLookEps(viewCard.id, viewLook.id, e.currentTarget.value)}
                  />
                </label>
                <button
                  type="button"
                  className="v8-ghost-btn"
                  disabled={busy}
                  onClick={() => void swapLook(viewCard.id, viewLook.id)}
                >
                  换这张图
                </button>
                <button
                  type="button"
                  className="v8-ghost-btn is-danger"
                  onClick={() => {
                    removeLook(viewCard.id, viewLook.id);
                    setLookView(null);
                  }}
                >
                  删掉这套
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function GenPane(p: Common) {
  /** 镜在跑的时候才起心跳：绿幕上的百分比靠它走 */
  /** 全剧每集一份镜头表：勾选可跨集，一单派出去按集落回各自的页。 */
  const lanes =
    p.episodeShots.length === 0
      ? [{ pageId: p.episodePageId, name: p.episodeName, shots: p.shots }]
      : p.episodeShots;
  const rows = lanes.flatMap((lane) =>
    lane.shots.map((s) => ({ key: `${lane.pageId}|${s.id}`, pageId: lane.pageId, epName: lane.name, s })),
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const runningCount = rows.filter((r) => r.s.state === "run").length;
  useEffect(() => {
    if (runningCount === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 700);
    return () => window.clearInterval(id);
  }, [runningCount]);
  const done = rows.filter((r) => r.s.state === "done").length;
  const running = rows.filter((r) => r.s.state === "run").length;
  const pending = rows.length - done - running;
  const [lockOn, setLockOn] = useState(true);
  /* 镜间接力：上一镜末帧抽出来当下一镜起幅。默认开——不接就变成各拍各的。 */
  const [relayOn, setRelayOn] = useState(true);
  // 「存为模板」存在 localStorage 里，这里真把它读回来套上——不读就等于只存不用。
  useEffect(() => {
    type SavedPreset = { model?: unknown; resolution?: unknown; lockOn?: unknown; relayOn?: unknown };
    let saved: SavedPreset | null = null;
    try {
      const raw = localStorage.getItem("v8.gen.preset");
      saved = raw === null ? null : (JSON.parse(raw) as SavedPreset);
    } catch {
      saved = null;
    }
    if (saved === null) return;
    if (typeof saved.lockOn === "boolean") setLockOn(saved.lockOn);
    if (typeof saved.relayOn === "boolean") setRelayOn(saved.relayOn);
    if (typeof saved.model === "string" && saved.model !== p.model) p.onModelChange?.(saved.model);
    if (typeof saved.resolution === "string" && saved.resolution !== p.resolution) {
      p.onResolutionChange?.(saved.resolution);
    }
    // 只在进来时套一次，之后不抢人手改的值。
  }, []);
  // 队列心跳：前面还排着几个、约多久轮到。本地出片动辄几分钟，不给个数就是个不动的圈。
  const [queue, setQueue] = useState<{ ahead: number; etaMs: number | null; paused: boolean }>({
    ahead: 0,
    etaMs: null,
    paused: false,
  });
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      const snap = await studioQueueSnapshot();
      if (!alive) return;
      setQueue({
        ahead: snap.queued.length + (snap.running === undefined ? 0 : 1),
        etaMs: snap.etaMs,
        paused: snap.paused,
      });
    };
    void tick();
    const timer = setInterval(() => void tick(), 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);
  const [picked, setPicked] = useState<readonly string[] | null>(null);
  const [onlyPending, setOnlyPending] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 展开着哪几集：默认只开当前集，跨集勾选不影响别的集开合 */
  const [openEps, setOpenEps] = useState<readonly string[]>(() => [p.episodePageId]);
  /* 在分集列上切了集，就用这集展开接上，不用手动再点一次三角 */
  useEffect(() => {
    setOpenEps((cur) => (cur.includes(p.episodePageId) ? cur : [...cur, p.episodePageId]));
  }, [p.episodePageId]);
  const idleKeys = rows.filter((r) => r.s.state !== "done" && r.s.state !== "run").map((r) => r.key);
  const chosenKeys = picked ?? idleKeys;
  const toggle = (key: string) =>
    setPicked((cur) => {
      const base = cur ?? idleKeys;
      return base.includes(key) ? base.filter((v) => v !== key) : [...base, key];
    });
  /** 整集勾：这一集里未出片的镜头一起上；再点一次就撤掉整集。 */
  const toggleEp = (pageId: string) => {
    const keys = rows.filter((r) => r.pageId === pageId && r.s.state !== "done" && r.s.state !== "run").map((r) => r.key);
    setPicked((cur) => {
      const base = cur ?? idleKeys;
      const allOn = keys.length > 0 && keys.every((k) => base.includes(k));
      return allOn ? base.filter((k) => !keys.includes(k)) : [...new Set([...base, ...keys])];
    });
  };
  const chosenRows = rows.filter(
    (r) => chosenKeys.includes(r.key) && r.s.state !== "done" && r.s.state !== "run",
  );
  // 有首帧就亮首帧：这一镜已经有定点画面了，比拿上一镜的成片当参考准得多。
  const reference =
    chosenRows.find((r) => r.s.firstRel !== undefined)?.s.firstRel ??
    rows.find((r) => r.s.firstRel !== undefined)?.s.firstRel ??
    rows.find((r) => r.s.relPath !== undefined)?.s.relPath;
  const runRow = rows.find((r) => r.s.state === "run");
  const doneShots = rows.filter((r) => r.s.state === "done").slice(0, 4);
  const selected = chosenRows.length;
  const selectedSec = chosenRows.reduce((sum, r) => sum + shotSec(r.s.dur), 0);
  const selectedEps = new Set(chosenRows.map((r) => r.pageId)).size;

  const startBatch = () => {
    if (chosenRows.length === 0) {
      p.say("先勾几镜；全选会自动避开已出片的");
      return;
    }
    setBusy(true);
    /* 按集内顺序交出去，不按勾选先后：一集里连着的镜排在一起，先出的戏才接得上。 */
    p.onBatchGenerate(
      chosenRows.map((r) => ({
        id: r.s.id,
        pageId: r.pageId,
        prompt: r.s.line === "" ? r.s.brief : `${r.s.brief}｜台词：${r.s.line}`,
      })),
      { keyframes: lockOn, relay: relayOn },
    );
    p.say(
      lockOn
        ? `已入队 ${chosenRows.length} 镜：先出每镜首帧，再按首帧出片${relayOn ? "，同场相邻镜接上一镜末帧" : ""}`
        : `已入队 ${chosenRows.length} 镜，按顺序一镜一镜跑${relayOn ? "，同场相邻镜接上一镜末帧" : ""}`,
    );
    window.setTimeout(() => setBusy(false), 1200);
  };

  /** 按住 / 放开队列：只影响下一单开不开，正在跑的那镜不打断。 */
  const toggleQueuePause = () => {
    const next = queue.paused ? "resume" : "pause";
    setQueue((q) => ({ ...q, paused: next === "pause" }));
    void setStudioQueuePaused(next).then((paused) => {
      setQueue((q) => ({ ...q, paused }));
      p.say(paused ? "已暂停：正在跑的这一镜跑完就停，后面的不会开" : "已继续，下一镜接着开");
    });
  };

  return (
    <div className="v8-st-pane is-on" data-pane="gen">
      <div className="v8-gn-wrap">
        <aside className="v8-gn-set">
          <div className="v8-gn-title">生成设置</div>
          <div className="v8-gn-row is-model">
            <label>模型</label>
            <span className="v8-gn-seg">
              {VIDEO_MODELS.map((m) => (
                <button
                  type="button"
                  key={m.id}
                  className={p.model === m.id ? "is-on" : ""}
                  onClick={() => p.onModelChange?.(m.id)}
                  title={m.sub}
                >
                  {m.label}
                </button>
              ))}
            </span>
          </div>
          <div className="v8-gn-row is-model">
            <label>分辨率</label>
            <span className="v8-gn-seg is-3">
              {[
                { key: "480p", label: "480P", sub: "样片" },
                { key: "720p", label: "720P", sub: "预览" },
                { key: "1080p", label: "1080P", sub: "成片" },
              ].map((r) => (
                <button
                  type="button"
                  key={r.key}
                  className={p.resolution === r.key ? "is-on" : ""}
                  onClick={() => {
                    p.onResolutionChange?.(r.key);
                    p.say(
                      r.key === "1080p"
                        ? "已切到 1080P：体积大、更容易中途没跑完，建议先出 480P"
                        : `已切到 ${r.label}，下一镜按这个尺寸出`,
                    );
                  }}
                >
                  <b>{r.label}</b>
                  <i>{r.sub}</i>
                </button>
              ))}
            </span>
          </div>
          <div className="v8-gn-row">
            <label>比例</label>
            <b>{p.ratio}</b>
          </div>
          <div className="v8-gn-row">
            <label>帧率</label>
            <b>{p.fps}fps</b>
          </div>
          <div className="v8-gn-row">
            <label>角色一致性</label>
            <span
              className={`v8-switch v8-ins-switch${lockOn ? "" : " is-off"}`}
              role="switch"
              aria-checked={lockOn}
              tabIndex={0}
              title="开启后先给每镜出首帧，再按首帧出片；人物不漂，但多花一轮出图时间"
              onClick={() => setLockOn((v) => !v)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") setLockOn((v) => !v);
              }}
            >
              <i />
            </span>
          </div>
          <div className="v8-gn-row">
            <label>镜间接力</label>
            <span
              className={`v8-switch v8-ins-switch${relayOn ? "" : " is-off"}`}
              role="switch"
              aria-checked={relayOn}
              tabIndex={0}
              title="同场相邻镜抽上一镜末帧，当下一镜的起幅；跨场硬切不接。关掉就是每镜独立"
              onClick={() => setRelayOn((v) => !v)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") setRelayOn((v) => !v);
              }}
            >
              <i />
            </span>
          </div>
          <div className="v8-gn-stats">
            <span>
              <b>
                {done}
                <i>/{rows.length}</i>
              </b>
              <em>已出片</em>
            </span>
            <span>
              <b>{pending}</b>
              <em>
                排队中
                {queue.ahead > 0 ? ` · 前面 ${queue.ahead} 个` : ""}
              </em>
            </span>
          </div>
          <div className="v8-gn-ref">
            <label>参考首帧</label>
            <span
              className="v8-gn-ref-th"
              style={
                reference === undefined ? undefined : { backgroundImage: `url(${studioMediaUrl(reference)})` }
              }
            />
          </div>
        </aside>

        <section className="v8-gn-list">
          <div className="v8-gn-list-head">
            <div>
              <b>待生成 {pending} 个镜头</b>
              <span>
                {lanes.length > 1
                  ? `全剧 ${lanes.length} 集 · 共 ${rows.length} 镜 · 勾了 ${selectedEps} 集`
                  : `${p.episodeName} · 共 ${p.shots.length} 镜`}
              </span>
            </div>
            <div className="v8-gn-list-tools">
              <button
                type="button"
                className={`v8-seg-mini${idleKeys.length > 0 && selected === idleKeys.length ? " is-on" : ""}`}
                /* 勾满了再点就是反选：按钮写什么就干什么，不能只会全选。 */
                onClick={() => setPicked(idleKeys.length > 0 && selected === idleKeys.length ? [] : null)}
              >
                {idleKeys.length > 0 && selected === idleKeys.length ? "取消全选" : "全选"}
              </button>
              <button
                type="button"
                className={`v8-seg-mini${onlyPending ? " is-on" : ""}`}
                onClick={() => setOnlyPending((v) => !v)}
              >
                只看未出片
              </button>
            </div>
          </div>
          <div className="v8-gn-rows">
            {rows.length === 0 ? (
              <div className="v8-gn-item is-disabled">
                <span className="v8-gn-check" />
                <span className="v8-gn-th" />
                <span className="v8-gn-t">
                  <b>还没有分镜</b>
                  <i>先去分镜步拆镜，再回来批量生成</i>
                </span>
                <span className="v8-gn-s wait">待生成</span>
              </div>
            ) : (
              lanes.map((lane) => {
                const epRows = lane.shots.map((s) => ({ key: `${lane.pageId}|${s.id}`, s }));
                const epIdle = epRows.filter((r) => r.s.state !== "done" && r.s.state !== "run");
                const shown = onlyPending
                  ? epRows.filter((r) => r.s.state !== "done" && r.s.state !== "run")
                  : epRows;
                const epOn =
                  epIdle.length > 0 && epIdle.every((r) => chosenKeys.includes(r.key));
                const epDone = epRows.filter((r) => r.s.state === "done").length;
                const open = openEps.includes(lane.pageId);
                const isCur = lane.pageId === p.episodePageId;
                const enqueueEp = () => {
                  if (epIdle.length === 0) return;
                  p.onBatchGenerate(
                    epIdle.map((r) => ({
                      id: r.s.id,
                      pageId: lane.pageId,
                      prompt: r.s.line === "" ? r.s.brief : `${r.s.brief}｜台词：${r.s.line}`,
                    })),
                    { keyframes: lockOn, relay: relayOn },
                  );
                  p.say(`已把${lane.name} ${epIdle.length} 镜入队`);
                };
                return (
                  <div
                    key={lane.pageId}
                    className={`v8-gn-ep${open ? " is-open" : ""}${isCur ? " is-cur" : ""}`}
                  >
                    <div
                      className="v8-gn-ep-h"
                      role="button"
                      tabIndex={0}
                      onClick={() =>
                        setOpenEps((cur) =>
                          cur.includes(lane.pageId)
                            ? cur.filter((v) => v !== lane.pageId)
                            : [...cur, lane.pageId],
                        )
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setOpenEps((cur) =>
                            cur.includes(lane.pageId)
                              ? cur.filter((v) => v !== lane.pageId)
                              : [...cur, lane.pageId],
                          );
                        }
                      }}
                    >
                      <span
                        className={`v8-gn-check${epOn ? " is-on" : ""}${epIdle.length === 0 ? " is-off" : ""}`}
                        role="checkbox"
                        aria-checked={epOn}
                        aria-label={`勾选${lane.name}全部待出镜头`}
                        tabIndex={0}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleEp(lane.pageId);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            e.stopPropagation();
                            toggleEp(lane.pageId);
                          }
                        }}
                      >
                        {epOn ? "✓" : ""}
                      </span>
                      <span className="v8-gn-ep-t">
                        <b>
                          {lane.name}
                          {isCur ? <em className="v8-gn-ep-cur">当前</em> : null}
                        </b>
                        <i>
                          {epDone}/{epRows.length} 已出片
                          {epIdle.length === 0 ? " · 全部完成" : ` · ${epIdle.length} 待出`}
                        </i>
                      </span>
                      <span className={`v8-gn-ep-caret${open ? " is-open" : ""}`} aria-hidden="true">
                        {open ? "▾" : "▸"}
                      </span>
                      <button
                        type="button"
                        className="v8-gn-ep-go"
                        disabled={epIdle.length === 0}
                        title={epIdle.length === 0 ? "这一集都出完了" : `只把${lane.name}的 ${epIdle.length} 镜入队`}
                        onClick={(e) => {
                          e.stopPropagation();
                          enqueueEp();
                        }}
                      >
                        ▶
                      </button>
                    </div>
                    {open && shown.length === 0 ? (
                      <div className="v8-gn-ep-empty">
                        {epRows.length === 0 ? "还没有分镜，先去分镜步拆镜" : "这一集都出完片了"}
                      </div>
                    ) : null}
                    {open && shown.length > 0 ? (
                      <div className="v8-gn-ep-body">
                        {shown.map((r) => {
                          const s = r.s;
                          const i = lane.shots.indexOf(s);
                          const on = chosenKeys.includes(r.key);
                          const pct = shotRunPct(s, nowMs);
                          return (
                            <div
                              key={r.key}
                              className={`v8-gn-item${s.state === "run" ? " is-disabled" : ""}${on ? " is-on" : ""}`}
                              role="button"
                              tabIndex={0}
                              onClick={() => {
                                if (s.state === "run") return;
                                toggle(r.key);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") toggle(r.key);
                              }}
                            >
                              <span className={`v8-gn-check${on ? " is-on" : ""}`}>{on ? "✓" : ""}</span>
                              <span
                                className={`v8-gn-th${s.state === "run" ? " is-run" : ""}`}
                                style={
                                  s.relPath === undefined
                                    ? undefined
                                    : { backgroundImage: `url(${studioMediaUrl(s.relPath)})` }
                                }
                              >
                                {pct === null ? null : <em className="v8-gn-th-pct">{pct}%</em>}
                              </span>
                              <span className="v8-gn-t">
                                <b>
                                  镜 {String(i + 1).padStart(2, "0")} · {s.title}
                                </b>
                                <i>
                                  {s.state === "fail" && s.error !== undefined
                                    ? s.error
                                    : `${s.angle ?? "中景"} · ${s.move ?? "固定"} · ${shotSec(s.dur)}s`}
                                </i>
                              </span>
                              <span
                                className={`v8-gn-s ${s.state === "run" ? "run" : s.state === "fail" ? "fail" : "wait"}`}
                                title={s.state === "fail" && s.error !== undefined ? s.error : undefined}
                              >
                                {STATE_TEXT[s.state]}
                                {pct === null ? "" : ` ${pct}%`}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </section>

        <aside className="v8-gn-queue">
          <div className="v8-gn-title">
            队列{running === 0 ? null : ` · ${running} 在跑`}
            {queue.paused && queue.ahead > 0 ? <em className="v8-gn-paused">已暂停</em> : null}
          </div>
          {runRow === undefined ? (
            <div className="v8-gn-idle">
              <span className="v8-gn-idle-ic">
                <i />
                <i />
                <i />
              </span>
              <b>队列空着</b>
              <em>左边勾选镜头，点右下「开始生成」入队</em>
            </div>
          ) : (
            <div className="v8-gn-cur">
              <div className="v8-gn-cur-t">
                <b>{runRow.s.title}</b>
                <span>
                  {runRow.s.runQueued === true ? "排队中" : "生成中"}
                  {shotRunPct(runRow.s, nowMs) === null ? "" : ` ${shotRunPct(runRow.s, nowMs)}%`}
                </span>
              </div>
              <span className="v8-gn-prog soft">
                <i style={{ width: `${shotRunPct(runRow.s, nowMs) ?? 8}%` }} />
              </span>
              <div className="v8-gn-cur-f">
                <span>
                  {runRow.epName} · {p.resolution.toUpperCase()} · {modelLabel(p.model)}
                </span>
                <span>{shotSec(runRow.s.dur)}s</span>
              </div>
              {runRow.s.runJobId === undefined ? null : (
                <button
                  type="button"
                  className="v8-gn-stop"
                  onClick={() => {
                    const jobId = runRow.s.runJobId;
                    if (jobId === undefined) return;
                    void cancelStudioGenerate(jobId);
                    p.say(runRow.s.runQueued === true ? "已取消这一镜的排队" : "已停止这一镜");
                  }}
                >
                  {runRow.s.runQueued === true ? "取消排队" : "停止"}
                </button>
              )}
            </div>
          )}
          {doneShots.length === 0 ? null : (
            <div className="v8-gn-hist">
              {doneShots.map((r) => (
                <div className="v8-gn-h" key={r.key}>
                  <span>
                    {r.epName} · 镜 {String(lanes.find((l) => l.pageId === r.pageId)?.shots.indexOf(r.s) ?? 0).padStart(2, "0")}
                  </span>
                  <b>已完成</b>
                  <i>{shotSec(r.s.dur)}s</i>
                </div>
              ))}
            </div>
          )}
        </aside>
      </div>

      <div className="v8-gn-bar">
        <div>
          <b>已选 {selected} 个镜头</b>
          <span>
            {selectedEps > 1 ? `跨 ${selectedEps} 集 · ` : ""}
            预计 {formatSec(selectedSec)}
          </span>
        </div>
        <div>
          <button
            type="button"
            className="v8-ghost-btn"
            onClick={() => {
              const preset = {
                ratio: p.ratio,
                resolution: p.resolution,
                fps: p.fps,
                lockOn,
                relayOn,
                model: p.model,
              };
              try {
                localStorage.setItem("v8.gen.preset", JSON.stringify(preset));
                p.say("当前设置已存成模板，下次进来一键套用");
              } catch {
                p.say("本地存储不可用，这版设置只在本次会话有效");
              }
            }}
          >
            存为模板
          </button>
          {queue.ahead > 0 ? (
            <>
              <button type="button" className="v8-ghost-btn" onClick={toggleQueuePause}>
                {queue.paused ? "继续" : "全部暂停"}
              </button>
              <button
                type="button"
                className="v8-primary-btn is-danger"
                onClick={() => {
                  p.onBatchStop();
                  setBusy(false);
                  p.say("已全部停止：正在跑的那一镜也一起取消");
                }}
              >
                全部停止
              </button>
            </>
          ) : (
            <button type="button" className="v8-primary-btn" disabled={busy} onClick={startBatch}>
              开始批量生成
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function PostPane(p: Common) {
  const totalSec = p.shots.reduce((sum, s) => sum + shotSec(s.dur), 0);
  const subs = p.shots.filter((s) => (s.line ?? "").length > 0);
  /** 拼成片：正在拼 / 拼好了放哪 / 为什么拼不起来，三态就在这一处说清 */
  const [join, setJoin] = useState<{ busy: boolean; rel?: string; note?: string; error?: string }>({
    busy: false,
  });

  const missing = p.shots.filter((s) => s.state !== "done").length;
  const canExport = p.shots.length > 0 && !join.busy;

  /**
   * 成片 = 这一集的镜头按分镜顺序硬接。没出片的跳过，拼完把路径报回来。
   *
   * 先配音再拼画面：台词和镜头解耦，这句要几秒就几秒，不再被「一镜 5 秒」逼着赶。
   * 声线一律取角色卡上那条录音；没有录音的角色、或镜头本来没人说话，就留空——
   * 那一位就是纯环境音，不拿机器音冒充。
   */
  const runConcat = async () => {
    const ordered = [...p.shots].sort((a, b) => a.no - b.no);
    const parts = ordered.map((s) => s.relPath ?? "");
    if (parts.every((x) => x === "")) {
      p.say("还没有出片的镜头，没东西可拼");
      return;
    }
    setJoin({ busy: true });

    /** 角色卡里按名字找卡；旁白/画外音也得先建一张卡才能出声。 */
    const roleOf = (name: string) =>
      (p.assets.role ?? []).find((r) => r.name.trim() !== "" && r.name.trim() === name.trim());
    /** 这一镜谁在说：`who` 优先，其次是台词前缀「张三：」。 */
    const speakerOf = (s: DramaShot): string => {
      const who = (s.who ?? "").trim();
      if (who !== "") return who;
      const head = (s.line ?? "").match(/^\s*([^：:\n]{1,6})[：:]/u);
      if (head !== null) return head[1]!.trim();
      const hit = (p.assets.role ?? []).find(
        (r) => r.name.trim() !== "" && (s.line ?? "").includes(r.name.trim()),
      );
      return hit?.name.trim() ?? "";
    };

    const dubs: string[] = [];
    let dubbed = 0;
    let noVoice = 0;
    const epTag = (p.episodeName || p.episodePageId).replace(/[^\w\u4e00-\u9fa5-]+/gu, "-");
    for (const s of ordered) {
      const text = (s.line ?? "").trim();
      if (text === "") {
        dubs.push("");
        continue;
      }
      const voiceRel = (roleOf(speakerOf(s))?.voice?.rel ?? "").trim();
      if (voiceRel === "") {
        dubs.push("");
        noVoice += 1;
        continue;
      }
      p.say(`第 ${s.no} 镜配音：${text.slice(0, 14)}${text.length > 14 ? "…" : ""}`);
      const made = await studioTts({
        text,
        voiceRel,
        name: `${epTag}-${String(s.no).padStart(2, "0")}`,
        unloadModel: false,
      });
      if (made.ok) {
        dubs.push(made.relPath ?? "");
        dubbed += 1;
      } else {
        dubs.push("");
        p.say(`第 ${s.no} 镜配音没成：${made.error ?? "未知原因"}`);
      }
    }

    const out = await studioConcat({
      parts,
      dubs,
      resolution: p.resolution,
      aspectRatio: p.ratio,
    });
    if (!out.ok) {
      const err = out.error ?? "拼不起来";
      setJoin({ busy: false, error: err });
      p.say(err);
      return;
    }
    const skipped = out.skipped?.length ?? 0;
    setJoin({ busy: false, rel: out.relPath, note: out.note });
    p.say(
      `${out.note ?? "成片已拼好"}：${out.relPath ?? ""}` +
        `${skipped > 0 ? `（${skipped} 镜没出片，已跳过）` : ""}` +
        `${dubbed > 0 ? `，${dubbed} 镜对白已混入` : ""}` +
        `${noVoice > 0 ? `，${noVoice} 镜没配音（那几镜的角色还没选声线）` : ""}`,
    );
  };

  const runSrt = () => {
    const srt = toSrt(p.shots);
    download(`字幕-${Date.now()}.srt`, srt);
    p.say(srt === "" ? "没有台词，字幕文件是空的" : "字幕已导出，可直接挂进剪辑软件");
  };

  const runList = () => {
    const rows = p.shots.map(
      (s, i) =>
        `${String(i + 1).padStart(2, "0")}\t${shotSec(s.dur)}s\t${s.relPath ?? "（未出片）"}\t${s.line === "" ? "" : s.line}`,
    );
    download(`镜头清单-${Date.now()}.txt`, [`镜号\t时长\t文件\t台词`, ...rows].join("\n"));
    p.say(`已导出镜头清单：${p.shots.length} 行`);
  };

  return (
    <div className="v8-st-pane is-on" data-pane="post">
      <div className="v8-po-wrap">
        <div className="v8-po-top">
          <div className={`v8-po-player${join.rel === undefined ? " is-empty" : " is-video"}`}>
            {/* 拼好了就直接看真成片；没拼时不要装一个会走的计时器，点播放以为在看片。 */}
            {join.rel === undefined ? (
              <div className="v8-po-empty">
                <b>
                  {p.shots.length === 0
                    ? "还没有镜头"
                    : `${p.shots.length} 镜 · ${formatSec(totalSec)}`}
                </b>
                <span>
                  {missing === 0 ? "全部出片，可以拼成片" : `还有 ${missing} 镜没出片，拼的时候跳过`}
                </span>
                <button
                  type="button"
                  className="v8-primary-btn"
                  disabled={!canExport}
                  onClick={() => void runConcat()}
                >
                  {join.busy ? "正在拼…" : "导出成片"}
                </button>
                {join.error === undefined ? null : <em className="v8-po-err">{join.error}</em>}
              </div>
            ) : (
              <>
                <video className="v8-po-video" src={studioMediaUrl(join.rel)} controls playsInline />
                <div className="v8-po-tc" title={join.rel}>
                  {join.note ?? "成片"} · {formatSec(totalSec)}
                </div>
              </>
            )}
            <div className="v8-po-ctl">
              <span>
                {p.ratio} · {p.resolution} · {p.fps}fps
              </span>
            </div>
          </div>

          <aside className="v8-po-export">
            <div className="v8-po-export-h">
              <b>导出</b>
              <span>
                {p.ratio} · {formatSec(totalSec)}
              </span>
            </div>
            <div className="v8-po-list">
              <button
                type="button"
                className="v8-po-item is-main"
                disabled={!canExport}
                onClick={() => void runConcat()}
              >
                <span className="v8-po-item-k">{join.busy ? "正在拼…" : "成片"}</span>
                <span className="v8-po-item-v">
                  {join.rel === undefined ? `mp4 · ${p.ratio}` : "已拼好 · 重新拼"}
                </span>
              </button>
              <button type="button" className="v8-po-item" disabled={subs.length === 0} onClick={runSrt}>
                <span className="v8-po-item-k">字幕</span>
                <span className="v8-po-item-v">.srt · {subs.length} 条</span>
              </button>
              <button type="button" className="v8-po-item" disabled={p.shots.length === 0} onClick={runList}>
                <span className="v8-po-item-k">镜头清单</span>
                <span className="v8-po-item-v">.txt · {p.shots.length} 行</span>
              </button>
            </div>
            {join.rel === undefined ? null : (
              <div className="v8-po-joined-t" title={join.rel}>
                <b>{join.note ?? "成片已拼好"}</b>
                <i>{join.rel}</i>
              </div>
            )}
            {join.error === undefined ? null : <span className="v8-po-joined-e">{join.error}</span>}
          </aside>
        </div>

        <div className="v8-po-tracks">
          <div className="v8-po-ruler">
            {[0, 0.25, 0.5, 0.75, 1].map((t) => (
              <span key={t}>{formatSec(totalSec * t)}</span>
            ))}
          </div>

          <div className="v8-po-track">
            <div className="v8-po-head">
              <b>V1</b>
            </div>
            <div className="v8-po-lane">
              {p.shots.map((s, i) => (
                <div
                  key={s.id}
                  className={`v8-po-clip${s.relPath === undefined ? " gap" : ""}`}
                  style={{
                    flex: Math.max(1, shotSec(s.dur)),
                    backgroundImage: s.relPath === undefined ? undefined : `url(${studioMediaUrl(s.relPath)})`,
                  }}
                  title={`镜 ${i + 1} · ${formatSec(shotSec(s.dur))}`}
                >
                  <span>{String(i + 1).padStart(2, "0")}</span>
                </div>
              ))}
              {p.shots.length === 0 ? <div className="v8-po-clip gap" style={{ flex: 6 }}><span>空</span></div> : null}
            </div>
          </div>

          <div className="v8-po-track">
            <div className="v8-po-head">
              <b>S1</b>
            </div>
            <div className="v8-po-lane">
              {subs.length === 0 ? (
                <div className="v8-po-sub" style={{ flex: 8 }}>
                  还没有台词
                </div>
              ) : (
                subs.map((s) => (
                  <div key={s.id} className="v8-po-sub" style={{ flex: Math.max(2, shotSec(s.dur)) }}>
                    {s.line}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
        <div className="v8-po-foot">精剪、配音、音效在剪映里做</div>
      </div>
    </div>
  );
}
